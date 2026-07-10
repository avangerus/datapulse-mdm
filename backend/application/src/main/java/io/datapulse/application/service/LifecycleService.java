package io.datapulse.application.service;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.governance.api.LifecycleStateMachine;
import io.datapulse.governance.api.TransitionCommand;
import io.datapulse.governance.api.TransitionRejectedException;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.ExpectedVersion;
import io.datapulse.persistence.api.ApprovalReadPort;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.QualityReadPort;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class LifecycleService {

    private final MasterDataReadPort masterData;
    private final QualityReadPort quality;
    private final ApprovalReadPort approvals;
    private final ModelService models;
    private final CommandGateway gateway;

    public LifecycleService(
            MasterDataReadPort masterData,
            QualityReadPort quality,
            ApprovalReadPort approvals,
            ModelService models,
            CommandGateway gateway
    ) {
        this.masterData = masterData;
        this.quality = quality;
        this.approvals = approvals;
        this.models = models;
        this.gateway = gateway;
    }

    public UUID approve(CommandContext context, Set<String> actorRoles, UUID idempotencyKey, String entityType, UUID entityId, String event, long baseVersion, String reason) {
        var model = models.publishedModel(context.tenantId(), entityType)
                .orElseThrow(() -> new IllegalArgumentException("No published model for entity type: " + entityType));
        var transition = findTransition(model, event);
        var golden = masterData.latestGolden(context.tenantId(), entityType, entityId)
                .orElseThrow(() -> new TransitionRejectedException("Golden record does not exist for " + entityId));
        if (golden.version() != baseVersion) {
            throw new TransitionRejectedException(
                    "Base version " + baseVersion + " is stale; the latest golden version is " + golden.version());
        }
        var currentState = golden.lifecycleState() == null ? model.lifecycle().initialState() : golden.lifecycleState();
        if (!transition.from().equals(currentState)) {
            throw new TransitionRejectedException(
                    "Event '" + event + "' is not permitted from lifecycle state '" + currentState + "'");
        }
        var policy = model.approvalPolicy(transition.approvalPolicy());
        var role = policy.requiredRoles().isEmpty()
                ? actorRoles.stream().findFirst().orElse("data_steward")
                : policy.requiredRoles().stream().filter(actorRoles::contains).findFirst()
                        .orElseThrow(() -> new TransitionRejectedException(
                                "Approval policy '" + transition.approvalPolicy() + "' requires one of the roles: "
                                        + String.join(", ", policy.requiredRoles())));
        var payload = new HashMap<String, Object>();
        payload.put("masterEntityId", entityId);
        payload.put("event", event);
        payload.put("baseVersion", baseVersion);
        payload.put("approverRole", role);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context, "record-lifecycle-approval", "master-entity", entityId,
                "lifecycle-approval.recorded.v1", idempotencyKey, baseVersion, reason, payload));
    }

    public UUID transition(CommandContext context, UUID idempotencyKey, String entityType, UUID entityId, String event, long baseVersion, String reason) {
        // The database is the single authority for lifecycle transitions. transition_lifecycle
        // validates the current version and state, the exact declared transition, the quality
        // guards, the approval quorum and separation of duties (author and executor excluded,
        // roles verified against the protected actor_role_binding, unknown initiator blocked),
        // then performs the state change atomically. The application no longer computes the
        // decision nor calls the base golden functions.
        var payload = new HashMap<String, Object>();
        payload.put("masterEntityId", entityId);
        payload.put("event", event);
        payload.put("baseVersion", baseVersion);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context, "transition-lifecycle", "master-entity", entityId,
                "golden-record.transitioned.v1", idempotencyKey, baseVersion, reason, payload));
    }

    private static EntityModel.TransitionDef findTransition(EntityModel model, String event) {
        return model.lifecycle().transitions().stream()
                .filter(candidate -> candidate.event().equals(event))
                .findFirst()
                .orElseThrow(() -> new TransitionRejectedException("No transition is declared for event '" + event + "'"));
    }

    private static List<Map<String, Object>> provenanceJson(List<MasterDataReadPort.ProvenanceView> provenance) {
        return provenance.stream()
                .map(view -> {
                    var entry = new HashMap<String, Object>();
                    entry.put("attributePath", view.attributePath());
                    entry.put("selectedValue", view.selectedValue());
                    entry.put("sourceRecordVersionId", view.sourceRecordVersionId().toString());
                    entry.put("selectionRuleId", view.selectionRuleId());
                    entry.put("confidence", view.confidence());
                    entry.put("manualOverride", view.manualOverride());
                    return (Map<String, Object>) entry;
                })
                .toList();
    }
}
