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

    private static final String CALCULATION_ACTION = "golden-record.calculated";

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
        var golden = masterData.latestGolden(context.tenantId(), entityType, entityId)
                .orElseThrow(() -> new IllegalArgumentException("Golden record does not exist for " + entityId));
        if (golden.version() != baseVersion) {
            throw new TransitionRejectedException(
                    "Base version " + baseVersion + " is stale; the latest golden version is " + golden.version());
        }
        var model = models.publishedModel(context.tenantId(), entityType)
                .orElseThrow(() -> new IllegalArgumentException("No published model for entity type: " + entityType));
        var transition = findTransition(model, event);
        var currentState = golden.lifecycleState() == null ? model.lifecycle().initialState() : golden.lifecycleState();
        var requestedBy = lastCalculationActor(context, entityId);

        var stored = approvals.approvals(context.tenantId(), entityId, event, baseVersion);
        var policy = model.approvalPolicy(transition.approvalPolicy());
        // Separation of duties: the actor executing the transition may not count
        // as their own approver, and the data author may not approve their own
        // change. A single actor therefore cannot both approve and transition.
        var qualifying = stored.stream()
                .filter(approval -> !approval.approvedBy().equals(context.actorId()))
                .filter(approval -> !approval.approvedBy().equals(requestedBy))
                .filter(approval -> policy.requiredRoles().isEmpty() || policy.requiredRoles().contains(approval.approverRole()))
                .toList();
        if (qualifying.size() < policy.minApprovals()) {
            throw new TransitionRejectedException(
                    "Approval policy '" + transition.approvalPolicy() + "' requires " + policy.minApprovals()
                            + " approval(s)" + (policy.requiredRoles().isEmpty() ? "" : " with roles " + String.join(", ", policy.requiredRoles()))
                            + "; recorded qualifying approvals: " + qualifying.size());
        }

        var satisfiedGuards = new HashSet<String>();
        if (reason != null && !reason.isBlank()) {
            satisfiedGuards.add("reasonRequired");
        }
        var lastEvaluation = quality.lastQualityEvaluationAt(context.tenantId(), entityId);
        if (lastEvaluation.isPresent() && !lastEvaluation.get().isBefore(golden.calculatedAt())) {
            satisfiedGuards.add("validationPassed");
        }
        if (!quality.hasBlockingIssues(context.tenantId(), entityId)) {
            satisfiedGuards.add("qualityPassed");
            satisfiedGuards.add("noCriticalIssues");
        }
        if (!qualifying.isEmpty() && !context.actorId().equals(requestedBy)) {
            satisfiedGuards.add("separationOfDuties");
        }

        var command = new TransitionCommand(
                model.entityType(),
                currentState,
                event,
                requestedBy,
                context,
                new ExpectedVersion(baseVersion),
                satisfiedGuards,
                stored.stream()
                        .map(approval -> new TransitionCommand.Approval(approval.approvedBy(), approval.approverRole()))
                        .toList()
        );
        var authorized = LifecycleStateMachine.authorize(model.lifecycle(), command);

        if ("published".equals(authorized.toState())) {
            var payload = new HashMap<String, Object>();
            payload.put("masterEntityId", entityId);
            payload.put("baseVersion", baseVersion);
            payload.put("lifecycleState", authorized.toState());
            payload.put("reason", reason);
            return gateway.execute(new CommandGateway.Command(
                    context, "publish-golden-record", "master-entity", entityId,
                    "golden-record.published.v1", idempotencyKey, baseVersion, reason, payload));
        }
        var payload = new HashMap<String, Object>();
        payload.put("masterEntityId", entityId);
        payload.put("schemaVersion", golden.schemaVersion());
        payload.put("payload", golden.payload());
        payload.put("qualityScore", golden.qualityScore());
        payload.put("lifecycleState", authorized.toState());
        payload.put("provenance", provenanceJson(golden.provenance()));
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context, "calculate-golden-record", "master-entity", entityId,
                "golden-record.calculated.v1", idempotencyKey, baseVersion, reason, payload));
    }

    private static EntityModel.TransitionDef findTransition(EntityModel model, String event) {
        return model.lifecycle().transitions().stream()
                .filter(candidate -> candidate.event().equals(event))
                .findFirst()
                .orElseThrow(() -> new TransitionRejectedException("No transition is declared for event '" + event + "'"));
    }

    private String lastCalculationActor(CommandContext context, UUID entityId) {
        return masterData.lineage(context.tenantId(), entityId).stream()
                .filter(entry -> CALCULATION_ACTION.equals(entry.action()))
                .reduce((first, second) -> second)
                .map(MasterDataReadPort.LineageEventView::actor)
                .orElse("golden-worker");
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
