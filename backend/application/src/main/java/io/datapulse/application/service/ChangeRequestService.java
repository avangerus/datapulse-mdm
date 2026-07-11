package io.datapulse.application.service;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.governance.api.JsonPatch;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.NonEmptyList;
import io.datapulse.masterdata.api.GoldenAttribute;
import io.datapulse.masterdata.api.GoldenRecordDraft;
import io.datapulse.masterdata.api.QualityEngine;
import io.datapulse.masterdata.api.QualityScorer;
import io.datapulse.persistence.api.ChangeReadPort;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.WorkerReadPort;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class ChangeRequestService {

    private final CommandGateway gateway;
    private final ChangeReadPort changes;
    private final MasterDataReadPort masterData;
    private final WorkerReadPort worker;
    private final ModelService models;

    public ChangeRequestService(CommandGateway gateway, ChangeReadPort changes, MasterDataReadPort masterData, WorkerReadPort worker, ModelService models) {
        this.gateway = gateway;
        this.changes = changes;
        this.masterData = masterData;
        this.worker = worker;
        this.models = models;
    }

    public UUID create(CommandContext context, UUID idempotencyKey, UUID masterEntityId, long baseVersion, List<Map<String, Object>> patch, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("masterEntityId", masterEntityId);
        payload.put("baseVersion", baseVersion);
        payload.put("patch", patch);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context, "create-change-request", "change-request", masterEntityId,
                "change-request.created.v1", idempotencyKey, baseVersion, reason, payload));
    }

    public UUID transition(CommandContext context, UUID idempotencyKey, UUID changeRequestId, String action, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("changeRequestId", changeRequestId);
        payload.put("action", action);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context, "transition-change-request", "change-request", changeRequestId,
                "change-request." + resultingStatus(action) + ".v1", idempotencyKey, 0, reason, payload));
    }

    public UUID publish(CommandContext context, UUID idempotencyKey, UUID changeRequestId, String reason) {
        var request = changes.changeRequest(context.tenantId(), changeRequestId)
                .orElseThrow(() -> new IllegalArgumentException("Change request does not exist: " + changeRequestId));
        var entityType = entityTypeOf(context, request.masterEntityId());
        var base = masterData.goldenVersion(context.tenantId(), entityType, request.masterEntityId(), request.baseVersion())
                .orElseThrow(() -> new IllegalArgumentException("Base golden version is not available: " + request.baseVersion()));
        var finalPayload = JsonPatch.apply(base.payload(), request.changes());

        var model = models.publishedModel(context.tenantId(), entityType)
                .orElseThrow(() -> new IllegalArgumentException("No published model for entity type: " + entityType));
        var members = worker.activeMembers(context.tenantId(), request.masterEntityId());
        var memberTypes = new HashSet<String>();
        for (var member : members) {
            worker.latestSourceVersion(context.tenantId(), member.sourceRecordId())
                    .map(WorkerReadPort.SourceVersionRow::canonicalEntityType)
                    .ifPresent(memberTypes::add);
        }
        var clusterFacts = new QualityEngine.ClusterFacts(
                members.stream().map(WorkerReadPort.MemberRow::normalizedPayload).toList(),
                memberTypes.size() <= 1
        );
        var issues = QualityEngine.evaluate(model, finalPayload, clusterFacts);
        if (QualityEngine.hasBlockingIssues(model, issues)) {
            var summary = issues.stream()
                    .map(issue -> issue.ruleId() + (issue.attributePath() == null ? "" : " " + issue.attributePath()))
                    .toList();
            throw new QualityBlockedException("Публикация заявки заблокирована правилами качества: " + String.join("; ", summary));
        }

        var rebuilt = rebuildProvenance(base, finalPayload, context.occurredAt());
        var qualityScore = QualityScorer.score(model, new GoldenRecordDraft(
                new EntityId(request.masterEntityId()),
                base.schemaVersion(),
                finalPayload,
                NonEmptyList.copyOf(rebuilt.attributes())
        ));

        var payload = new HashMap<String, Object>();
        payload.put("changeRequestId", changeRequestId);
        payload.put("finalPayload", finalPayload);
        payload.put("provenance", rebuilt.entries());
        payload.put("qualityScore", qualityScore);
        payload.put("lifecycleState", "published");
        payload.put("issues", issuesJson(issues));
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context, "publish-change-request-with-issues", "change-request", changeRequestId,
                "change-request.published.v1", idempotencyKey, request.baseVersion(), reason, payload));
    }

    private static List<Map<String, Object>> issuesJson(List<QualityEngine.Issue> issues) {
        var issuesJson = new ArrayList<Map<String, Object>>(issues.size());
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
            issuesJson.add(entry);
        }
        return issuesJson;
    }

    private String entityTypeOf(CommandContext context, UUID masterEntityId) {
        var members = worker.activeMembers(context.tenantId(), masterEntityId);
        if (members.isEmpty()) {
            throw new IllegalArgumentException("Master entity has no active members: " + masterEntityId);
        }
        return worker.latestSourceVersion(context.tenantId(), members.getFirst().sourceRecordId())
                .map(WorkerReadPort.SourceVersionRow::canonicalEntityType)
                .orElseThrow(() -> new IllegalArgumentException("Cannot resolve entity type of " + masterEntityId));
    }

    private record RebuiltProvenance(List<Map<String, Object>> entries, List<GoldenAttribute> attributes) {
    }

    private static RebuiltProvenance rebuildProvenance(MasterDataReadPort.GoldenRecordView base, Map<String, Object> finalPayload, Instant selectedAt) {
        var changedPaths = new HashSet<String>();
        for (var entry : finalPayload.entrySet()) {
            var previous = base.payload().get(entry.getKey());
            if (previous == null || !previous.equals(entry.getValue())) {
                changedPaths.add("/" + entry.getKey());
            }
        }
        var entries = new ArrayList<Map<String, Object>>();
        var attributes = new ArrayList<GoldenAttribute>();
        var coveredPaths = new HashSet<String>();
        var anchor = base.provenance().isEmpty() ? null : base.provenance().getFirst().sourceRecordVersionId();
        for (var attribute : base.provenance()) {
            coveredPaths.add(attribute.attributePath());
            var attributeName = attribute.attributePath().substring(1);
            if (!finalPayload.containsKey(attributeName)) {
                continue;
            }
            var changed = changedPaths.contains(attribute.attributePath());
            // A change-request patch is authored by the requester (recorded as a
            // kind='requester' golden-version author by mdm_api.publish_change_request), NOT by
            // a steward manual_override lock. Marking it manualOverride here would demand a real
            // mdm_data.manual_override row to satisfy V0016's override_id FK/CHECK. Any genuine
            // override on the base version is preserved DB-side (override-author copy-forward in
            // publish_change_request) and re-marked on the next survivorship recalculation.
            appendEntry(entries, attributes, attribute.attributePath(), finalPayload.get(attributeName),
                    attribute.sourceRecordVersionId(),
                    changed ? "change-request" : attribute.selectionRuleId(),
                    changed ? BigDecimal.ONE : attribute.confidence(),
                    false,
                    null,
                    selectedAt);
        }
        for (var path : changedPaths) {
            if (!coveredPaths.contains(path) && anchor != null) {
                appendEntry(entries, attributes, path, finalPayload.get(path.substring(1)), anchor,
                        "change-request", BigDecimal.ONE, false, null, selectedAt);
            }
        }
        return new RebuiltProvenance(entries, attributes);
    }

    private static void appendEntry(
            List<Map<String, Object>> entries,
            List<GoldenAttribute> attributes,
            String path,
            Object value,
            UUID sourceRecordVersionId,
            String ruleId,
            BigDecimal confidence,
            boolean manualOverride,
            UUID overrideId,
            Instant selectedAt
    ) {
        var entry = new HashMap<String, Object>();
        entry.put("attributePath", path);
        entry.put("selectedValue", value);
        entry.put("sourceRecordVersionId", sourceRecordVersionId.toString());
        entry.put("selectionRuleId", ruleId);
        entry.put("confidence", confidence);
        entry.put("manualOverride", manualOverride);
        if (overrideId != null) {
            entry.put("overrideId", overrideId.toString());
        }
        entries.add(entry);
        if (value != null) {
            attributes.add(new GoldenAttribute(path, value, sourceRecordVersionId, ruleId, "1", confidence, manualOverride, overrideId, selectedAt));
        }
    }

    private static String resultingStatus(String action) {
        return switch (action) {
            case "submit" -> "submitted";
            case "approve" -> "approved";
            case "reject" -> "rejected";
            default -> throw new IllegalArgumentException("Unsupported change request action: " + action);
        };
    }
}
