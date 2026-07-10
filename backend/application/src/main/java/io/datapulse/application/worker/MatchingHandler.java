package io.datapulse.application.worker;

import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.ModelService;
import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.identity.api.Candidate;
import io.datapulse.identity.api.ClusterValidator;
import io.datapulse.identity.api.MatchDecision;
import io.datapulse.identity.api.MatchingEngine;
import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.WorkerReadPort;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class MatchingHandler {

    private final WorkerReadPort worker;
    private final ModelService models;
    private final CommandGateway gateway;
    private final int maxClusterSize;

    public MatchingHandler(
            WorkerReadPort worker,
            ModelService models,
            CommandGateway gateway,
            @Value("${datapulse.pipeline.max-cluster-size}") int maxClusterSize
    ) {
        this.worker = worker;
        this.models = models;
        this.gateway = gateway;
        this.maxClusterSize = maxClusterSize;
    }

    public void handle(EventEnvelope event) {
        var tenantId = event.tenantId();
        var versionValue = event.payload().get("sourceRecordVersionId");
        if (versionValue == null) {
            return;
        }
        var versionRow = worker.sourceVersionById(tenantId, UUID.fromString(String.valueOf(versionValue))).orElse(null);
        if (versionRow == null) {
            return;
        }
        if (worker.masterOf(tenantId, versionRow.sourceRecordId()).isPresent()) {
            return;
        }
        var model = models.publishedModel(tenantId, versionRow.canonicalEntityType()).orElse(null);
        if (model == null) {
            addMembership(event, versionRow.canonicalEntityType(), versionRow.sourceRecordId(), null, "no published model; standalone master");
            return;
        }
        var newCandidate = new Candidate(new EntityId(versionRow.sourceRecordId()), versionRow.normalizedPayload());
        var candidates = collectCandidates(tenantId, model, versionRow);
        UUID autoTargetMaster = null;
        UUID autoPairRecord = null;
        for (var candidateRow : candidates.values()) {
            var other = new Candidate(new EntityId(candidateRow.sourceRecordId()), candidateRow.normalizedPayload());
            var decision = MatchingEngine.match(model, newCandidate, other);
            if (decision instanceof MatchDecision.AutoMatch) {
                var master = worker.masterOf(tenantId, candidateRow.sourceRecordId()).orElse(null);
                var validated = validateAgainstCluster(tenantId, model, decision, newCandidate, master);
                if (validated instanceof MatchDecision.AutoMatch) {
                    if (autoTargetMaster == null && master != null) {
                        autoTargetMaster = master;
                    } else if (autoTargetMaster == null && autoPairRecord == null) {
                        autoPairRecord = candidateRow.sourceRecordId();
                    }
                } else {
                    recordCase(event, versionRow.canonicalEntityType(), versionRow.sourceRecordId(), candidateRow.sourceRecordId(), validated);
                }
            } else if (decision instanceof MatchDecision.ReviewRequired || decision instanceof MatchDecision.Conflict) {
                recordCase(event, versionRow.canonicalEntityType(), versionRow.sourceRecordId(), candidateRow.sourceRecordId(), decision);
            }
        }
        if (autoTargetMaster != null) {
            addMembership(event, versionRow.canonicalEntityType(), versionRow.sourceRecordId(), autoTargetMaster, "auto-match into existing cluster");
        } else if (autoPairRecord != null) {
            addMembership(event, versionRow.canonicalEntityType(), autoPairRecord, null, "auto-match pair seed");
            var pairMaster = worker.masterOf(tenantId, autoPairRecord).orElseThrow();
            addMembership(event, versionRow.canonicalEntityType(), versionRow.sourceRecordId(), pairMaster, "auto-match pair join");
        } else {
            addMembership(event, versionRow.canonicalEntityType(), versionRow.sourceRecordId(), null, "no duplicates found");
        }
    }

    private Map<UUID, WorkerReadPort.CandidateRow> collectCandidates(TenantId tenantId, EntityModel model, WorkerReadPort.SourceVersionRow versionRow) {
        var candidates = new LinkedHashMap<UUID, WorkerReadPort.CandidateRow>();
        for (var block : model.matching().blockingKeys()) {
            var equalities = new HashMap<String, String>();
            var complete = true;
            for (var field : block) {
                var value = versionRow.normalizedPayload().get(field);
                if (value == null || String.valueOf(value).isBlank()) {
                    complete = false;
                    break;
                }
                equalities.put(field, String.valueOf(value));
            }
            if (!complete) {
                continue;
            }
            for (var row : worker.candidatesByEqualities(tenantId, versionRow.canonicalEntityType(), equalities, versionRow.sourceRecordId(), 50)) {
                candidates.putIfAbsent(row.sourceRecordId(), row);
            }
        }
        return candidates;
    }

    private MatchDecision validateAgainstCluster(TenantId tenantId, EntityModel model, MatchDecision decision, Candidate candidate, UUID master) {
        if (master == null) {
            return decision;
        }
        var members = worker.activeMembers(tenantId, master);
        var cannotLinks = worker.cannotLinks(tenantId, candidate.recordId().value()).stream()
                .map(pair -> new ClusterValidator.Link(new EntityId(pair.leftSourceRecordId()), new EntityId(pair.rightSourceRecordId())))
                .collect(Collectors.toSet());
        var cluster = new ClusterValidator.ClusterState(
                members.stream().map(member -> new EntityId(member.sourceRecordId())).collect(Collectors.toSet()),
                members.stream().map(WorkerReadPort.MemberRow::normalizedPayload).toList(),
                Set.copyOf(cannotLinks),
                maxClusterSize
        );
        return ClusterValidator.validate(model, decision, candidate, cluster);
    }

    private void recordCase(EventEnvelope event, String entityType, UUID leftRecordId, UUID rightRecordId, MatchDecision decision) {
        var decisionName = switch (decision) {
            case MatchDecision.Conflict ignored -> "conflict";
            case MatchDecision.CannotLink ignored -> "cannot-link";
            default -> "review-required";
        };
        var explanations = decision.explanations().values().stream()
                .map(explanation -> Map.<String, Object>of(
                        "ruleId", explanation.ruleId(),
                        "feature", explanation.feature(),
                        "value", explanation.value(),
                        "contribution", explanation.contribution()))
                .toList();
        var payload = new HashMap<String, Object>();
        payload.put("entityType", entityType);
        payload.put("leftSourceRecordId", leftRecordId);
        payload.put("rightSourceRecordId", rightRecordId);
        payload.put("decision", decisionName);
        payload.put("score", MatchingEngine.score(decision));
        payload.put("explanations", explanations);
        payload.put("reason", "matching produced " + decisionName);
        gateway.execute(new CommandGateway.Command(
                WorkerCommandContexts.contextFor(event, ConsumerNames.MATCHING),
                "record-match-case",
                "match-case",
                leftRecordId,
                "match-case.review-required.v1",
                WorkerCommandContexts.deterministicKey(event, "record-match-case|" + rightRecordId),
                0,
                "matching produced " + decisionName,
                payload
        ));
    }

    private void addMembership(EventEnvelope event, String entityType, UUID sourceRecordId, UUID targetMaster, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("entityType", entityType);
        payload.put("sourceRecordId", sourceRecordId);
        if (targetMaster != null) {
            payload.put("targetMasterEntityId", targetMaster);
        }
        payload.put("membershipType", "automatic");
        payload.put("matchDecisionId", UUID.randomUUID());
        payload.put("explanations", List.of());
        payload.put("reason", reason);
        gateway.execute(new CommandGateway.Command(
                WorkerCommandContexts.contextFor(event, ConsumerNames.MATCHING),
                "add-membership",
                "master-entity",
                sourceRecordId,
                "entity.membership-added.v1",
                WorkerCommandContexts.deterministicKey(event, "add-membership|" + sourceRecordId),
                0,
                reason,
                payload
        ));
    }
}
