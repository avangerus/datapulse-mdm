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
    void rejectsUnknownApiVersion() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v3");
        assertThrows(ModelFormatException.class, () -> EntityModel.parse(definition));
    }

    @Test
    void v1DefinitionMapsLosslesslyToCanonicalClasses() {
        var model = EntityModel.parse(supplierDefinition());
        assertEquals(EntityModel.AttributeType.TEXT, model.attribute("legalName").type());
        assertEquals(EntityModel.AttributeType.TEXT, model.attribute("taxId").type());
        assertEquals(EntityModel.AttributeType.COMPOSITE, model.attribute("legalAddress").type());
        assertEquals(List.of(), model.attribute("legalName").semanticTags());
    }

    @Test
    void acceptsV2ContractWithClassesAndSemanticTags() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal",
                        "semanticTags", List.of("legal-name")),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential",
                        "semanticTags", List.of("inn")),
                Map.of("name", "foundedAt", "type", "date", "required", false, "classification", "internal"),
                Map.of("name", "headcount", "type", "number", "required", false, "classification", "internal")
        ));
        var model = EntityModel.parse(definition);
        assertEquals(EntityModel.AttributeType.TEXT, model.attribute("legalName").type());
        assertEquals(List.of("legal-name"), model.attribute("legalName").semanticTags());
        assertEquals(List.of("inn"), model.attribute("taxId").semanticTags());
        assertEquals(EntityModel.AttributeType.DATE, model.attribute("foundedAt").type());
        assertEquals(EntityModel.AttributeType.NUMBER, model.attribute("headcount").type());
    }

    @Test
    void rejectsInvalidSemanticTag() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal",
                        "semanticTags", List.of("Legal Name")),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential")
        ));
        assertThrows(ModelFormatException.class, () -> EntityModel.parse(definition));
    }

    @Test
    void rejectsCompositeInNewV2Model() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal"),
                Map.of("name", "legalAddress", "type", "composite", "required", false, "classification", "internal")
        ));
        assertThrows(ModelFormatException.class, () -> EntityModel.parse(definition));
    }

    @Test
    void unknownSemanticTagFailsValidation() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal",
                        "semanticTags", List.of("mystery-tag")),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential")
        ));
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue ->
                issue.path().equals("/attributes") && issue.message().contains("mystery-tag")));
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

    private static Map<String, Object> presentation(String titleAttribute, List<String> listAttributes) {
        return Map.of(
                "domainLabel", "Закупки",
                "singularLabel", "Поставщик",
                "pluralLabel", "Поставщики",
                "titleAttribute", titleAttribute,
                "listAttributes", listAttributes);
    }

    @Test
    void parsesPresentationSemantics() {
        var definition = supplierDefinition();
        definition.put("presentation", presentation("legalName", List.of("taxId", "registrationNumber")));
        var model = EntityModel.parse(definition);
        assertEquals("legalName", model.presentation().titleAttribute());
        assertEquals(List.of("taxId", "registrationNumber"), model.presentation().listAttributes());
        assertEquals("Поставщики", model.presentation().pluralLabel());
        assertEquals(List.of(), ModelValidation.validate(definition));
    }

    @Test
    void legacyModelWithoutPresentationIsValid() {
        var definition = supplierDefinition();
        var model = EntityModel.parse(definition);
        assertEquals(null, model.presentation());
        assertEquals(List.of(), ModelValidation.validate(definition));
    }

    @Test
    void negative1_titleAttributeMustExist() {
        var definition = supplierDefinition();
        definition.put("presentation", presentation("ghostAttribute", List.of("taxId")));
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue ->
                issue.path().equals("/presentation/titleAttribute") && issue.message().contains("ghostAttribute")));
    }

    @Test
    void negative2_titleAttributeMustBeDisplayableScalar() {
        var definition = supplierDefinition();
        definition.put("presentation", presentation("legalAddress", List.of("taxId")));
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue ->
                issue.path().equals("/presentation/titleAttribute") && issue.message().contains("displayable scalar")));
    }

    @Test
    void negative3_listAttributeMustExist() {
        var definition = supplierDefinition();
        definition.put("presentation", presentation("legalName", List.of("taxId", "phantomColumn")));
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue ->
                issue.path().equals("/presentation/listAttributes") && issue.message().contains("phantomColumn")));
    }

    @Test
    void negative4_listAttributeMustNotDuplicate() {
        var definition = supplierDefinition();
        definition.put("presentation", presentation("legalName", List.of("taxId", "taxId")));
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue ->
                issue.path().equals("/presentation/listAttributes") && issue.message().contains("duplicate")));
    }

    @Test
    void rejectsMarkupInLabels() {
        var definition = supplierDefinition();
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "string", "required", true, "classification", "internal",
                        "label", "<b>name</b>"),
                attribute("taxId", "string", true, "confidential")));
        assertThrows(ModelFormatException.class, () -> EntityModel.parse(definition));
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

    @Test
    void v2LinkAttributesParseTargetAndRole() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal"),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential"),
                Map.of("name", "registrationNumber", "type", "text", "required", false, "classification", "confidential"),
                Map.of("name", "unitType", "type", "link", "required", false, "classification", "internal",
                        "linkTarget", "unit-type"),
                Map.of("name", "parent", "type", "link", "required", false, "classification", "internal",
                        "linkTarget", "supplier", "linkRole", "parent")
        ));
        var model = EntityModel.parse(definition);
        assertEquals("unit-type", model.attribute("unitType").linkTarget());
        assertEquals(null, model.attribute("unitType").linkRole());
        assertEquals("supplier", model.attribute("parent").linkTarget());
        assertEquals("parent", model.attribute("parent").linkRole());
        assertEquals(List.of(), ModelValidation.validate(definition));
    }

    @Test
    void v2MatchingDisabledAllowsCodelistShape() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal"),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential")
        ));
        definition.put("matching", Map.of(
                "blockingKeys", List.of(),
                "features", List.of(),
                "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of()),
                "disabled", true
        ));
        var model = EntityModel.parse(definition);
        assertTrue(model.matching().disabled());
        assertTrue(model.matching().blockingKeys().isEmpty());
        assertEquals(List.of(), ModelValidation.validate(definition));
    }

    @Test
    void negativeParentRoleRequiresOwnEntityTypeTarget() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal"),
                Map.of("name", "parent", "type", "link", "required", false, "classification", "internal",
                        "linkTarget", "other-type", "linkRole", "parent")
        ));
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue ->
                issue.path().equals("/attributes") && issue.message().contains("parent role")));
    }

    @Test
    void negativeOnlyOneParentAttributeAllowed() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal"),
                Map.of("name", "parentA", "type", "link", "required", false, "classification", "internal",
                        "linkTarget", "supplier", "linkRole", "parent"),
                Map.of("name", "parentB", "type", "link", "required", false, "classification", "internal",
                        "linkTarget", "supplier", "linkRole", "parent")
        ));
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue ->
                issue.path().equals("/attributes") && issue.message().contains("only one parent")));
    }

    @Test
    void negativeDisabledMatchingWithBlockingKeysRejected() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal"),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential")
        ));
        definition.put("matching", Map.of(
                "blockingKeys", List.of(List.of("taxId")),
                "features", List.of(),
                "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of()),
                "disabled", true
        ));
        var issues = ModelValidation.validate(definition);
        assertTrue(issues.stream().anyMatch(issue ->
                issue.path().equals("/matching/blockingKeys") && issue.message().contains("must be empty")));
    }

    @Test
    void negativeNonDisabledMatchingStillRequiresBlockingKeys() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal"),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential")
        ));
        definition.put("matching", Map.of(
                "blockingKeys", List.of(),
                "features", List.of(rule("taxIdExact", "exact", 100)),
                "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of())
        ));
        assertThrows(ModelFormatException.class, () -> EntityModel.parse(definition));
    }

    @Test
    void v2LinkAttributeParsesArchivePolicy() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal"),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential"),
                Map.of("name", "registrationNumber", "type", "text", "required", false, "classification", "confidential"),
                Map.of("name", "unitType", "type", "link", "required", false, "classification", "internal",
                        "linkTarget", "unit-type", "archivePolicy", "flag")
        ));
        var model = EntityModel.parse(definition);
        assertEquals("flag", model.attribute("unitType").archivePolicy());
        assertEquals(List.of(), ModelValidation.validate(definition));
    }

    @Test
    void negativeArchivePolicyOnlyOnLink() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal",
                        "archivePolicy", "restrict")
        ));
        assertThrows(ModelFormatException.class, () -> EntityModel.parse(definition));
    }

    @Test
    void negativeUnknownArchivePolicyRejected() {
        var definition = supplierDefinition();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal"),
                Map.of("name", "unitType", "type", "link", "required", false, "classification", "internal",
                        "linkTarget", "unit-type", "archivePolicy", "delete")
        ));
        assertThrows(ModelFormatException.class, () -> EntityModel.parse(definition));
    }
}
