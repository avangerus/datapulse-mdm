package io.datapulse.controlplane;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.controlplane.api.TagDerivedDefaults;
import java.math.BigDecimal;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class TagDerivedDefaultsTest {

    static EntityModel taggedV2Model() {
        var definition = new HashMap<String, Object>();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("domain", "procurement");
        definition.put("entityType", "supplier-v2");
        definition.put("version", 1);
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal",
                        "semanticTags", List.of("legal-name")),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential",
                        "semanticTags", List.of("inn"))
        ));
        definition.put("matching", Map.of(
                "blockingKeys", List.of(List.of("taxId")),
                "features", List.of(),
                "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of())
        ));
        definition.put("survivorship", Map.of(
                "legalName", Map.of("id", "legalNamePriority", "version", 1, "kind", "sourcePriority"),
                "taxId", Map.of("id", "taxIdPriority", "version", 1, "kind", "sourcePriority")
        ));
        definition.put("lifecycle", Map.of(
                "initialState", "draft",
                "states", List.of("draft", "review"),
                "transitions", List.of(Map.of("event", "submit", "from", "draft", "to", "review",
                        "guards", List.of("qualityPassed"), "approvalPolicy", "supplierReview"))
        ));
        definition.put("approvalPolicies", Map.of(
                "supplierReview", Map.of("requiredRoles", List.of("data_steward"), "minApprovals", 1)
        ));
        return EntityModel.parse(definition);
    }

    @Test
    void derivesQualityAndMatchingDefaultsFromTags() {
        var augmented = TagDerivedDefaults.augment(taggedV2Model());
        assertTrue(augmented.quality().stream().anyMatch(rule ->
                rule.id().equals("tag:inn:pattern:v1")
                        && rule.attributes().equals(List.of("taxId"))
                        && "^[0-9]{10}$".equals(rule.pattern())));
        assertTrue(augmented.quality().stream().anyMatch(rule ->
                rule.id().equals("tag:legal-name:required:v1")
                        && rule.attributes().equals(List.of("legalName"))));
        assertTrue(augmented.matching().features().stream().anyMatch(feature ->
                feature.id().equals("taxIdTagInnExactV1")
                        && feature.kind().equals("exact")
                        && feature.weight().compareTo(new BigDecimal("100")) == 0));
        assertTrue(augmented.matching().features().stream().anyMatch(feature ->
                feature.id().equals("legalNameTagLegalNameSimilarityV1")
                        && feature.kind().equals("similarity")
                        && feature.weight().compareTo(new BigDecimal("25")) == 0));
    }

    @Test
    void explicitConfigSuppressesDerivedDefaultForSameAttribute() {
        var model = taggedV2Model();
        var explicitMatching = new EntityModel.MatchingConfig(
                model.matching().blockingKeys(),
                List.of(new EntityModel.RuleRef("taxIdExact", 1, "exact", new BigDecimal("100"))),
                model.matching().decision(),
                model.matching().maxClusterSize(),
                model.matching().disabled()
        );
        var explicitModel = new EntityModel(
                model.domain(), model.entityType(), model.version(), model.attributes(),
                explicitMatching, model.survivorship(), model.lifecycle(), model.quality(),
                model.approvalPolicies(), model.presentation());
        var augmented = TagDerivedDefaults.augment(explicitModel);
        assertTrue(augmented.matching().features().stream().anyMatch(feature -> feature.id().equals("taxIdExact")));
        assertTrue(augmented.matching().features().stream().noneMatch(feature -> feature.id().equals("taxIdTagInnExactV1")));
        assertTrue(augmented.matching().features().stream().anyMatch(feature -> feature.id().equals("legalNameTagLegalNameSimilarityV1")));
        assertTrue(augmented.quality().stream().anyMatch(rule -> rule.id().equals("tag:inn:pattern:v1")));
    }
}
