package io.datapulse.application.service;

import io.datapulse.governance.api.LifecycleStateMachine;
import io.datapulse.governance.api.TransitionCommand;
import io.datapulse.governance.api.TransitionRejectedException;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.ExpectedVersion;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.QualityReadPort;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class LifecycleService {

    private static final String CALCULATION_ACTION = "golden-record.calculated";

    private final MasterDataReadPort masterData;
    private final QualityReadPort quality;
    private final ModelService models;
    private final CommandGateway gateway;

    public LifecycleService(MasterDataReadPort masterData, QualityReadPort quality, ModelService models, CommandGateway gateway) {
        this.masterData = masterData;
        this.quality = quality;
        this.models = models;
        this.gateway = gateway;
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
        var currentState = golden.lifecycleState() == null ? model.lifecycle().initialState() : golden.lifecycleState();

        var satisfiedGuards = new HashSet<String>();
        satisfiedGuards.add("validationPassed");
        if (reason != null && !reason.isBlank()) {
            satisfiedGuards.add("reasonRequired");
        }
        if (!quality.hasBlockingIssues(context.tenantId(), entityId)) {
            satisfiedGuards.add("qualityPassed");
            satisfiedGuards.add("noCriticalIssues");
        }
        var requestedBy = lastCalculationActor(context, entityId);
        if (!context.actorId().equals(requestedBy)) {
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
                List.of(new TransitionCommand.Approval(context.actorId(), "data_steward"))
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
