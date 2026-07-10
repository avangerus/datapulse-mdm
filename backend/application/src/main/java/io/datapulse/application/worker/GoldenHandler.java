package io.datapulse.application.worker;

import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.ModelService;
import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.kernel.EntityId;
import io.datapulse.masterdata.api.GoldenAttribute;
import io.datapulse.masterdata.api.MemberFact;
import io.datapulse.masterdata.api.QualityScorer;
import io.datapulse.masterdata.api.SurvivorshipEngine;
import io.datapulse.persistence.api.WorkerReadPort;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class GoldenHandler {

    private final WorkerReadPort worker;
    private final ModelService models;
    private final CommandGateway gateway;
    private final List<String> sourcePriority;

    public GoldenHandler(
            WorkerReadPort worker,
            ModelService models,
            CommandGateway gateway,
            @Value("${datapulse.pipeline.source-priority}") List<String> sourcePriority
    ) {
        this.worker = worker;
        this.models = models;
        this.gateway = gateway;
        this.sourcePriority = List.copyOf(sourcePriority);
    }

    public void handle(EventEnvelope event) {
        if ("change-request.published.v1".equals(event.eventType())) {
            return;
        }
        var tenantId = event.tenantId();
        var masterEntityId = event.aggregateId().value();
        var members = worker.activeMembers(tenantId, masterEntityId);
        if (members.isEmpty()) {
            return;
        }
        var entityType = worker.latestSourceVersion(tenantId, members.getFirst().sourceRecordId())
                .map(WorkerReadPort.SourceVersionRow::canonicalEntityType)
                .orElse(null);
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
                        member.normalizedPayload()))
                .toList();
        var draft = SurvivorshipEngine.assemble(model, new EntityId(masterEntityId), model.version(), facts, List.of(), Instant.now());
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

        var publishPayload = new HashMap<String, Object>();
        publishPayload.put("masterEntityId", masterEntityId);
        publishPayload.put("baseVersion", baseVersion + 1);
        publishPayload.put("lifecycleState", "published");
        publishPayload.put("reason", "automatic publication of recalculated golden record");
        gateway.execute(new CommandGateway.Command(
                WorkerCommandContexts.contextFor(event, ConsumerNames.GOLDEN),
                "publish-golden-record",
                "master-entity",
                masterEntityId,
                "golden-record.published.v1",
                WorkerCommandContexts.deterministicKey(event, "publish-golden-record"),
                baseVersion + 1,
                "automatic publication of recalculated golden record",
                publishPayload
        ));
    }

    private int rankOf(String sourceSystem) {
        var index = sourcePriority.indexOf(sourceSystem);
        return index >= 0 ? index : sourcePriority.size();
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
