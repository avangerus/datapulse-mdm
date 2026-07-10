package io.datapulse.application.worker;

import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.ModelService;
import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.TenantId;
import io.datapulse.masterdata.api.GoldenAttribute;
import io.datapulse.masterdata.api.ManualOverride;
import io.datapulse.masterdata.api.MemberFact;
import io.datapulse.masterdata.api.QualityEngine;
import io.datapulse.masterdata.api.QualityScorer;
import io.datapulse.masterdata.api.SurvivorshipEngine;
import io.datapulse.persistence.api.OverrideReadPort;
import io.datapulse.persistence.api.WorkerReadPort;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class GoldenHandler {

    private final WorkerReadPort worker;
    private final OverrideReadPort overrides;
    private final ModelService models;
    private final CommandGateway gateway;
    private final List<String> sourcePriority;

    public GoldenHandler(
            WorkerReadPort worker,
            OverrideReadPort overrides,
            ModelService models,
            CommandGateway gateway,
            @Value("${datapulse.pipeline.source-priority}") List<String> sourcePriority
    ) {
        this.worker = worker;
        this.overrides = overrides;
        this.models = models;
        this.gateway = gateway;
        this.sourcePriority = List.copyOf(sourcePriority);
    }

    public void handle(EventEnvelope event) {
        var tenantId = event.tenantId();
        var masterEntityId = resolveMasterEntity(event);
        if (masterEntityId == null) {
            return;
        }
        var members = worker.activeMembers(tenantId, masterEntityId);
        if (members.isEmpty()) {
            return;
        }
        var memberTypes = new HashSet<String>();
        for (var member : members) {
            worker.latestSourceVersion(tenantId, member.sourceRecordId())
                    .map(WorkerReadPort.SourceVersionRow::canonicalEntityType)
                    .ifPresent(memberTypes::add);
        }
        var entityType = memberTypes.stream().findFirst().orElse(null);
        if (entityType == null) {
            return;
        }
        var model = models.publishedModel(tenantId, entityType).orElse(null);
        if (model == null) {
            return;
        }
        var facts = members.stream()
                .map(member -> new MemberFact(
                        member.sourceRecordVersionId(),
                        member.sourceSystem(),
                        rankOf(member.sourceSystem()),
                        member.receivedAt(),
                        false,
                        member.originalPayload()))
                .toList();
        var activeOverrides = overrides.activeOverrides(tenantId, masterEntityId).stream()
                .map(view -> new ManualOverride(view.attributePath(), view.value(), view.lockedBy(), view.reason(), view.lockedAt()))
                .toList();
        var now = Instant.now();
        var draft = SurvivorshipEngine.assemble(model, new EntityId(masterEntityId), model.version(), facts, activeOverrides, now);
        var quality = QualityScorer.score(model, draft);
        var baseVersion = worker.latestGoldenVersion(tenantId, masterEntityId).orElse(0L);

        var calculatePayload = new HashMap<String, Object>();
        calculatePayload.put("masterEntityId", masterEntityId);
        calculatePayload.put("schemaVersion", model.version());
        calculatePayload.put("payload", draft.payload());
        calculatePayload.put("qualityScore", quality);
        calculatePayload.put("lifecycleState", model.lifecycle().initialState());
        calculatePayload.put("provenance", provenanceJson(draft.provenance().values()));
        calculatePayload.put("reason", "survivorship recalculation");
        gateway.execute(new CommandGateway.Command(
                WorkerCommandContexts.contextFor(event, ConsumerNames.GOLDEN),
                "calculate-golden-record",
                "master-entity",
                masterEntityId,
                "golden-record.calculated.v1",
                WorkerCommandContexts.deterministicKey(event, "calculate-golden-record"),
                baseVersion,
                "survivorship recalculation",
                calculatePayload
        ));

        var clusterFacts = new QualityEngine.ClusterFacts(
                members.stream().map(WorkerReadPort.MemberRow::normalizedPayload).toList(),
                memberTypes.size() <= 1
        );
        var issues = QualityEngine.evaluate(model, draft.payload(), clusterFacts);
        var issuesPayload = new HashMap<String, Object>();
        issuesPayload.put("masterEntityId", masterEntityId);
        issuesPayload.put("issues", issuesJson(issues));
        issuesPayload.put("reason", "quality evaluation after recalculation");
        gateway.execute(new CommandGateway.Command(
                WorkerCommandContexts.contextFor(event, ConsumerNames.GOLDEN),
                "reconcile-validation-issues",
                "master-entity",
                masterEntityId,
                "quality-issue.recorded.v1",
                WorkerCommandContexts.deterministicKey(event, "reconcile-validation-issues"),
                0,
                "quality evaluation after recalculation",
                issuesPayload
        ));
    }

    private UUID resolveMasterEntity(EventEnvelope event) {
        var tenantId = event.tenantId();
        return switch (event.eventType()) {
            case "entity.membership-added.v1", "entity.membership-removed.v1", "manual-override.set.v1", "manual-override.released.v1" ->
                    event.aggregateId().value();
            case "source-record.received.v1" -> masterOfVersion(tenantId, event);
            default -> null;
        };
    }

    private UUID masterOfVersion(TenantId tenantId, EventEnvelope event) {
        var versionValue = event.payload().get("sourceRecordVersionId");
        if (versionValue == null) {
            return null;
        }
        return worker.sourceVersionById(tenantId, UUID.fromString(String.valueOf(versionValue)))
                .flatMap(row -> worker.masterOf(tenantId, row.sourceRecordId()))
                .orElse(null);
    }

    private int rankOf(String sourceSystem) {
        var index = sourcePriority.indexOf(sourceSystem);
        return index >= 0 ? index : sourcePriority.size();
    }

    private static List<Map<String, Object>> issuesJson(List<QualityEngine.Issue> issues) {
        var entries = new ArrayList<Map<String, Object>>(issues.size());
        for (var issue : issues) {
            var entry = new HashMap<String, Object>();
            entry.put("ruleId", issue.ruleId());
            if (issue.attributePath() != null) {
                entry.put("attributePath", issue.attributePath());
            }
            entry.put("severity", issue.severity());
            entry.put("message", issue.message());
            if (issue.actualValue() != null) {
                entry.put("actualValue", issue.actualValue());
            }
            entries.add(entry);
        }
        return entries;
    }

    private static List<Map<String, Object>> provenanceJson(List<GoldenAttribute> attributes) {
        var entries = new ArrayList<Map<String, Object>>(attributes.size());
        for (var attribute : attributes) {
            var entry = new HashMap<String, Object>();
            entry.put("attributePath", attribute.attributePath());
            entry.put("selectedValue", attribute.selectedValue());
            entry.put("sourceRecordVersionId", attribute.sourceRecordVersionId().toString());
            entry.put("selectionRuleId", attribute.selectionRuleId());
            if (attribute.functionVersion() != null) {
                entry.put("functionVersion", attribute.functionVersion());
            }
            entry.put("confidence", attribute.confidence());
            entry.put("manualOverride", attribute.manualOverride());
            entries.add(entry);
        }
        return entries;
    }
}
