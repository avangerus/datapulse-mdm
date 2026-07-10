package io.datapulse.application.service;

import io.datapulse.governance.api.JsonPatch;
import io.datapulse.kernel.CommandContext;
import io.datapulse.persistence.api.ChangeReadPort;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.WorkerReadPort;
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

    public ChangeRequestService(CommandGateway gateway, ChangeReadPort changes, MasterDataReadPort masterData, WorkerReadPort worker) {
        this.gateway = gateway;
        this.changes = changes;
        this.masterData = masterData;
        this.worker = worker;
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
        var provenance = rebuildProvenance(base, finalPayload, context.actorId());
        var payload = new HashMap<String, Object>();
        payload.put("changeRequestId", changeRequestId);
        payload.put("finalPayload", finalPayload);
        payload.put("provenance", provenance);
        payload.put("qualityScore", base.qualityScore());
        payload.put("lifecycleState", "published");
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context, "publish-change-request", "change-request", changeRequestId,
                "change-request.published.v1", idempotencyKey, request.baseVersion(), reason, payload));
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

    private static List<Map<String, Object>> rebuildProvenance(MasterDataReadPort.GoldenRecordView base, Map<String, Object> finalPayload, String actor) {
        var changedPaths = new HashSet<String>();
        for (var entry : finalPayload.entrySet()) {
            var previous = base.payload().get(entry.getKey());
            if (previous == null || !previous.equals(entry.getValue())) {
                changedPaths.add("/" + entry.getKey());
            }
        }
        var provenance = new ArrayList<Map<String, Object>>();
        var coveredPaths = new HashSet<String>();
        for (var attribute : base.provenance()) {
            coveredPaths.add(attribute.attributePath());
            var attributeName = attribute.attributePath().substring(1);
            if (!finalPayload.containsKey(attributeName)) {
                continue;
            }
            var changed = changedPaths.contains(attribute.attributePath());
            var entry = new HashMap<String, Object>();
            entry.put("attributePath", attribute.attributePath());
            entry.put("selectedValue", finalPayload.get(attributeName));
            entry.put("sourceRecordVersionId", attribute.sourceRecordVersionId().toString());
            entry.put("selectionRuleId", changed ? "manual-override" : attribute.selectionRuleId());
            entry.put("confidence", changed ? 1 : attribute.confidence());
            entry.put("manualOverride", changed || attribute.manualOverride());
            provenance.add(entry);
        }
        var anchor = base.provenance().isEmpty() ? null : base.provenance().getFirst().sourceRecordVersionId();
        for (var path : changedPaths) {
            if (!coveredPaths.contains(path) && anchor != null) {
                var entry = new HashMap<String, Object>();
                entry.put("attributePath", path);
                entry.put("selectedValue", finalPayload.get(path.substring(1)));
                entry.put("sourceRecordVersionId", anchor.toString());
                entry.put("selectionRuleId", "manual-override");
                entry.put("confidence", 1);
                entry.put("manualOverride", true);
                provenance.add(entry);
            }
        }
        return provenance;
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
