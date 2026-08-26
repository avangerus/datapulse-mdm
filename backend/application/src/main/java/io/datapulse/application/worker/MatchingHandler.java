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
import io.datapulse.identity.api.NgramTokens;
import io.datapulse.integrations.api.EmbeddingProvider;
import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.WorkerReadPort;
import io.datapulse.persistence.api.SemanticTokenStore;
import io.datapulse.persistence.api.MasteringPolicyReadPort;
import java.util.ArrayList;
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
    private final SemanticTokenStore semanticTokens;
    private final ModelService models;
    private final CommandGateway gateway;
    private final MasteringPolicyReadPort policies;
    private final int maxClusterSize;
    private final EmbeddingProvider embeddingProvider;
    private final boolean semanticRecallEnabled;
    private final String semanticModelId;
    private final long semanticModelVersion;

    public MatchingHandler(
            WorkerReadPort worker,
            SemanticTokenStore semanticTokens,
            ModelService models,
            CommandGateway gateway,
            MasteringPolicyReadPort policies,
            @Value("${datapulse.pipeline.max-cluster-size}") int maxClusterSize,
            EmbeddingProvider embeddingProvider,
            @Value("${datapulse.matching.semantic-recall.enabled:false}") boolean semanticRecallEnabled,
            @Value("${datapulse.matching.semantic-recall.model-id:dp-ngram-v1}") String semanticModelId,
            @Value("${datapulse.matching.semantic-recall.model-version:1}") long semanticModelVersion
    ) {
        this.worker = worker;
        this.semanticTokens = semanticTokens;
        this.models = models;
        this.gateway = gateway;
        this.policies = policies;
        this.maxClusterSize = maxClusterSize;
        this.embeddingProvider = embeddingProvider;
        this.semanticRecallEnabled = semanticRecallEnabled;
        this.semanticModelId = semanticModelId;
        this.semanticModelVersion = semanticModelVersion;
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
        var recallTokens = NgramTokens.tokensOf(versionRow.normalizedPayload());
        semanticTokens.replace(tenantId, versionRow.sourceRecordId(), NgramTokens.MODEL_VERSION, recallTokens);
        var semanticVector = embedIfEnabled(versionRow.normalizedPayload());
        if (semanticVector != null) {
            var payload = new HashMap<String, Object>();
            payload.put("sourceRecordId", versionRow.sourceRecordId());
            payload.put("sourceRecordVersionId", versionRow.sourceRecordVersionId());
            payload.put("modelId", semanticModelId);
            payload.put("modelVersion", semanticModelVersion);
            payload.put("vector", semanticVector);
            gateway.execute(new CommandGateway.Command(
                    WorkerCommandContexts.contextFor(event, ConsumerNames.MATCHING),
                    "upsert-embedding", "source-record-version", versionRow.sourceRecordVersionId(),
                    "embedding.upserted.v1",
                    WorkerCommandContexts.deterministicKey(event, "upsert-embedding"),
                    0, "semantic recall", payload));
        }
        var model = models.publishedModel(tenantId, versionRow.canonicalEntityType()).orElse(null);
        if (model == null) {
            addMembership(event, versionRow.canonicalEntityType(), versionRow.sourceRecordId(), null, "no published model; standalone master");
            return;
        }
        // W7 codelist template: matching.disabled models never run the duplicate pipeline;
        // each source record becomes its own standalone master (matching off, T14).
        if (model.matching().disabled()) {
            addMembership(event, versionRow.canonicalEntityType(), versionRow.sourceRecordId(), null, "matching disabled (codelist)");
            return;
        }
        var newCandidate = new Candidate(new EntityId(versionRow.sourceRecordId()), versionRow.normalizedPayload());
        var candidates = collectCandidates(tenantId, model, versionRow);
        addSemanticCandidates(tenantId, versionRow, candidates);
        if (semanticVector != null) {
            for (var row : worker.semanticCandidates(
                    tenantId, versionRow.canonicalEntityType(), semanticModelId, semanticModelVersion, semanticVector, 20)) {
                if (!row.sourceRecordId().equals(versionRow.sourceRecordId())) {
                    candidates.putIfAbsent(row.sourceRecordId(), new WorkerReadPort.CandidateRow(
                            row.sourceRecordId(), row.sourceRecordVersionId(), row.sourceSystem(), row.normalizedPayload()));
                }
            }
        }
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

    private List<Float> embedIfEnabled(Map<String, Object> payload) {
        if (!semanticRecallEnabled) return null;
        var text = payload.values().stream().map(String::valueOf).collect(Collectors.joining(" "));
        var vector = embeddingProvider.embed(text);
        var values = new ArrayList<Float>(vector.length);
        for (float value : vector) values.add(value);
        return List.copyOf(values);
    }

    private void addSemanticCandidates(TenantId tenantId, WorkerReadPort.SourceVersionRow versionRow,
                                       Map<UUID, WorkerReadPort.CandidateRow> candidates) {
        var tokens = NgramTokens.tokensOf(versionRow.normalizedPayload());
        for (var candidateId : semanticTokens.candidates(
                tenantId,
                versionRow.sourceRecordId(),
                versionRow.canonicalEntityType(),
                tokens,
                25
        )) {
            if (candidates.containsKey(candidateId)) {
                continue;
            }
            worker.latestSourceVersion(tenantId, candidateId).ifPresent(candidateVersion -> {
                candidates.put(candidateId, new WorkerReadPort.CandidateRow(
                        candidateVersion.sourceRecordId(),
                        candidateVersion.sourceRecordVersionId(),
                        candidateVersion.sourceSystem(),
                        candidateVersion.normalizedPayload()
                ));
            });
        }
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
        var model = models.publishedModel(event.tenantId(), entityType).orElse(null);
        var domain = model == null ? null : model.domain();
        var policyVersion = domain == null
                ? null
                : policies.latestPublishedVersion(event.tenantId(), domain, entityType).orElse(null);
        var explanations = decision.explanations().values().stream()
                .map(explanation -> {
                    var entry = new HashMap<String, Object>();
                    entry.put("ruleId", explanation.ruleId());
                    entry.put("feature", explanation.feature());
                    entry.put("value", explanation.value());
                    entry.put("contribution", explanation.contribution());
                    if (model != null) {
                        model.matching().features().stream()
                                .filter(feature -> feature.id().equals(explanation.ruleId()))
                                .findFirst()
                                .ifPresent(feature -> entry.put("ruleVersion", feature.ruleVersion()));
                    }
                    if (policyVersion != null) {
                        entry.put("policyVersion", policyVersion);
                    }
                    return entry;
                })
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
