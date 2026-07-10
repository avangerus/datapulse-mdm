package io.datapulse.controlplane;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.controlplane.api.ModelFormatException;
import io.datapulse.controlplane.api.ModelValidation;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class EntityModelParserTest {

    static Map<String, Object> supplierDefinition() {
        var definition = new HashMap<String, Object>();
        definition.put("apiVersion", "datapulse.io/v1");
        definition.put("domain", "procurement");
        definition.put("entityType", "supplier");
        definition.put("version", 1);
        definition.put("attributes", List.of(
                attribute("legalName", "string", true, "internal"),
                attribute("taxId", "string", true, "confidential"),
                attribute("registrationNumber", "string", false, "confidential"),
                attribute("legalAddress", "object", false, "internal")
        ));
        definition.put("matching", Map.of(
                "blockingKeys", List.of(List.of("taxId"), List.of("registrationNumber")),
                "features", List.of(
                        rule("taxIdExact", "exact", 100),
                        rule("registrationNumberConflict", "conflict", -150),
                        rule("legalNameSimilarity", "similarity", 25)
                ),
                "decision", Map.of(
                        "autoMatchAt", 100,
                        "reviewAt", 65,
                        "conflictFeatures", List.of("registrationNumberConflict")
                )
        ));
        definition.put("survivorship", Map.of(
                "legalName", Map.of("id", "legalNamePriority", "version", 1, "kind", "sourcePriority"),
                "taxId", Map.of("id", "taxIdPriority", "version", 1, "kind", "sourcePriority")
        ));
        definition.put("lifecycle", Map.of(
                "initialState", "draft",
                "states", List.of("draft", "review", "approved", "published", "rejected"),
                "transitions", List.of(
                        transition("submit", "draft", "review"),
                        transition("approve", "review", "approved"),
                        transition("publish", "approved", "published"),
                        transition("reject", "review", "rejected")
                )
        ));
        definition.put("approvalPolicies", Map.of(
                "supplierReview", Map.of("requiredRoles", List.of("data_steward"), "minApprovals", 1)
        ));
        return definition;
    }

    private static Map<String, Object> attribute(String name, String type, boolean required, String classification) {
        return Map.of("name", name, "type", type, "required", required, "classification", classification);
    }

    private static Map<String, Object> rule(String id, String kind, int weight) {
        return Map.of("id", id, "version", 1, "kind", kind, "weight", weight);
    }

    private static Map<String, Object> transition(String event, String from, String to) {
        return Map.of("event", event, "from", from, "to", to, "guards", List.of("qualityPassed"), "approvalPolicy", "supplierReview");
    }

    @Test
    void parsesSupplierModel() {
        var model = EntityModel.parse(supplierDefinition());
        assertEquals("supplier", model.entityType());
        assertEquals(4, model.attributes().size());
        assertEquals(new BigDecimal("100"), model.matching().decision().autoMatchAt());
        assertEquals("draft", model.lifecycle().initialState());
        assertTrue(model.hasAttribute("taxId"));
    }

    @Test
    void bindsFeaturesToAttributesByLongestPrefix() {
        var model = EntityModel.parse(supplierDefinition());
        assertEquals("taxId", ModelValidation.featureAttribute(model, "taxIdExact"));
        assertEquals("registrationNumber", ModelValidation.featureAttribute(model, "registrationNumberConflict"));
        assertEquals("legalName", ModelValidation.featureAttribute(model, "legalNameSimilarity"));
    }

    @Test
    void validSupplierModelHasNoIssues() {
        assertEquals(List.of(), ModelValidation.validate(supplierDefinition()));
    }

    @Test
    void rejectsWrongApiVersion() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        assertThrows(ModelFormatException.class, () -> EntityModel.parse(definition));
    }

    @Test
    void reportsUnknownBlockingKeyAttribute() {
        var definition = supplierDefinition();
        definition.put("matching", Map.of(
                "blockingKeys", List.of(List.of("missingAttribute")),
                "features", List.of(rule("taxIdExact", "exact", 100)),
                "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of("taxIdExact"))
        ));
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue -> issue.path().equals("/matching/blockingKeys")));
    }

    @Test
    void reportsUnreachableLifecycleState() {
        var definition = supplierDefinition();
        var lifecycle = new HashMap<String, Object>();
        lifecycle.put("initialState", "draft");
        lifecycle.put("states", List.of("draft", "review", "orphan"));
        lifecycle.put("transitions", new ArrayList<>(List.of(transition("submit", "draft", "review"))));
        definition.put("lifecycle", lifecycle);
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue -> issue.message().contains("orphan")));
    }

    @Test
    void reportsUndeclaredApprovalPolicy() {
        var definition = supplierDefinition();
        definition.put("approvalPolicies", Map.of());
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue -> issue.message().contains("undeclared approval policy")));
    }

    @Test
    void rejectsAutoMatchBelowReview() {
        var definition = supplierDefinition();
        definition.put("matching", Map.of(
                "blockingKeys", List.of(List.of("taxId")),
                "features", List.of(rule("taxIdExact", "exact", 100)),
                "decision", Map.of("autoMatchAt", 50, "reviewAt", 65, "conflictFeatures", List.of("taxIdExact"))
        ));
        var issues = ModelValidation.validate(definition);
        assertEquals(1, issues.size());
    }
}
