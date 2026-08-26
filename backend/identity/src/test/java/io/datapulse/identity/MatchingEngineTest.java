package io.datapulse.identity;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.identity.api.BlockingKeyExtractor;
import io.datapulse.identity.api.Candidate;
import io.datapulse.identity.api.ClusterValidator;
import io.datapulse.identity.api.MatchDecision;
import io.datapulse.identity.api.MatchingEngine;
import io.datapulse.kernel.EntityId;
import java.math.BigDecimal;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;

final class MatchingEngineTest {

    static EntityModel supplierModel() {
        return EntityModel.parse(Map.of(
                "apiVersion", "datapulse.io/v1",
                "domain", "procurement",
                "entityType", "supplier",
                "version", 1,
                "attributes", List.of(
                        Map.of("name", "legalName", "type", "string", "required", true, "classification", "internal"),
                        Map.of("name", "taxId", "type", "string", "required", true, "classification", "confidential"),
                        Map.of("name", "registrationNumber", "type", "string", "required", false, "classification", "confidential")
                ),
                "matching", Map.of(
                        "blockingKeys", List.of(List.of("taxId"), List.of("registrationNumber")),
                        "features", List.of(
                                Map.of("id", "taxIdExact", "version", 1, "kind", "exact", "weight", 100),
                                Map.of("id", "registrationNumberConflict", "version", 1, "kind", "conflict", "weight", -150),
                                Map.of("id", "legalNameSimilarity", "version", 1, "kind", "similarity", "weight", 25)
                        ),
                        "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of("registrationNumberConflict"))
                ),
                "survivorship", Map.of("legalName", Map.of("id", "legalNamePriority", "version", 1, "kind", "sourcePriority")),
                "lifecycle", Map.of(
                        "initialState", "draft",
                        "states", List.of("draft", "published"),
                        "transitions", List.of(Map.of(
                                "event", "publish", "from", "draft", "to", "published",
                                "guards", List.of("qualityPassed"), "approvalPolicy", "supplierReview"
                        ))
                )
        ));
    }

    private static Candidate candidate(Map<String, Object> payload) {
        return new Candidate(new EntityId(UUID.randomUUID()), payload);
    }

    @Test
    void sameTaxIdIsAutoMatch() {
        var decision = MatchingEngine.match(
                supplierModel(),
                candidate(Map.of("taxId", "7707083893", "legalName", "альфа трейд")),
                candidate(Map.of("taxId", "7707083893", "legalName", "альфа трейд"))
        );
        assertInstanceOf(MatchDecision.AutoMatch.class, decision);
        assertTrue(MatchingEngine.score(decision).compareTo(new BigDecimal("100")) >= 0);
    }

    @Test
    void registrationNumberMismatchIsConflictDespiteHighScore() {
        var decision = MatchingEngine.match(
                supplierModel(),
                candidate(Map.of("taxId", "7707083893", "registrationNumber", "1027700132195")),
                candidate(Map.of("taxId", "7707083893", "registrationNumber", "1157746000000"))
        );
        assertInstanceOf(MatchDecision.Conflict.class, decision);
    }

    @Test
    void similarNamesWithoutIdentifiersIsNoMatch() {
        var decision = MatchingEngine.match(
                supplierModel(),
                candidate(Map.of("legalName", "альфа трейд")),
                candidate(Map.of("legalName", "альфа трейдинг"))
        );
        assertInstanceOf(MatchDecision.NoMatch.class, decision);
    }

    @Test
    void semanticSimilarityRaisesTypoToReview() {
        var model = EntityModel.parse(Map.of(
                "apiVersion", "datapulse.io/v1",
                "domain", "procurement",
                "entityType", "supplier",
                "version", 1,
                "attributes", List.of(
                        Map.of("name", "legalName", "type", "string", "required", true, "classification", "internal"),
                        Map.of("name", "taxId", "type", "string", "required", true, "classification", "confidential")
                ),
                "matching", Map.of(
                        "blockingKeys", List.of(List.of("taxId")),
                        "features", List.of(
                                Map.of("id", "taxIdExact", "version", 1, "kind", "exact", "weight", 100),
                                Map.of("id", "legalNameSimilarity", "version", 1, "kind", "similarity", "weight", 25),
                                Map.of("id", "legalNameSemantic", "version", 1, "kind", "semantic-similarity", "weight", 150)
                        ),
                        "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of("taxIdExact"))
                ),
                "survivorship", Map.of("legalName", Map.of("id", "legalNamePriority", "version", 1, "kind", "sourcePriority")),
                "approvalPolicies", Map.of("supplierReview", Map.of("requiredRoles", List.of("data_steward"), "minApprovals", 1)),
                "lifecycle", Map.of(
                        "initialState", "draft",
                        "states", List.of("draft", "published"),
                        "transitions", List.of(Map.of(
                                "event", "publish", "from", "draft", "to", "published",
                                "guards", List.of("qualityPassed"), "approvalPolicy", "supplierReview"
                        ))
                )
        ));
        var decision = MatchingEngine.match(
                model,
                candidate(Map.of("legalName", "альфа трейд")),
                candidate(Map.of("legalName", "алфа трейд"))
        );
        assertInstanceOf(MatchDecision.ReviewRequired.class, decision);
    }

    @Test
    void explanationsCarryEveryConfiguredFeature() {
        var decision = MatchingEngine.match(
                supplierModel(),
                candidate(Map.of("taxId", "7707083893")),
                candidate(Map.of("taxId", "7707083893"))
        );
        assertEquals(3, decision.explanations().values().size());
        assertEquals("taxIdExact", decision.explanations().values().getFirst().ruleId());
    }

    @Test
    void blockingKeysRequireCompleteBlocks() {
        var keys = BlockingKeyExtractor.blockingKeys(supplierModel(), Map.of("taxId", "7707083893"));
        assertEquals(Set.of("taxId=7707083893"), keys);
    }

    @Test
    void cannotLinkDowngradesAutoMatch() {
        var model = supplierModel();
        var left = candidate(Map.of("taxId", "7707083893"));
        var member = new EntityId(UUID.randomUUID());
        var decision = MatchingEngine.match(model, left, candidate(Map.of("taxId", "7707083893")));
        var validated = ClusterValidator.validate(model, decision, left, new ClusterValidator.ClusterState(
                Set.of(member),
                List.of(Map.of("taxId", "7707083893")),
                Set.of(new ClusterValidator.Link(left.recordId(), member)),
                25
        ));
        assertInstanceOf(MatchDecision.CannotLink.class, validated);
    }

    @Test
    void clusterIdentifierConflictDowngradesToConflict() {
        var model = supplierModel();
        var left = candidate(Map.of("taxId", "7707083893", "registrationNumber", "1027700132195"));
        var decision = MatchingEngine.match(model, left, candidate(Map.of("taxId", "7707083893")));
        var validated = ClusterValidator.validate(model, decision, left, new ClusterValidator.ClusterState(
                Set.of(new EntityId(UUID.randomUUID())),
                List.of(Map.of("registrationNumber", "1157746000000")),
                Set.of(),
                25
        ));
        assertInstanceOf(MatchDecision.Conflict.class, validated);
    }

    @Test
    void oversizedClusterRequiresReview() {
        var model = supplierModel();
        var left = candidate(Map.of("taxId", "7707083893"));
        var decision = MatchingEngine.match(model, left, candidate(Map.of("taxId", "7707083893")));
        var validated = ClusterValidator.validate(model, decision, left, new ClusterValidator.ClusterState(
                Set.of(new EntityId(UUID.randomUUID()), new EntityId(UUID.randomUUID())),
                List.of(),
                Set.of(),
                2
        ));
        assertInstanceOf(MatchDecision.ReviewRequired.class, validated);
    }
}
