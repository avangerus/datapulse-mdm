package io.datapulse.masterdata;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.masterdata.api.QualityEngine;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class QualityEngineTest {

    private static EntityModel model() {
        var definition = new HashMap<String, Object>();
        definition.put("apiVersion", "datapulse.io/v1");
        definition.put("domain", "procurement");
        definition.put("entityType", "supplier");
        definition.put("version", 1);
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "string", "required", true, "classification", "internal"),
                Map.of("name", "taxId", "type", "string", "required", true, "classification", "confidential"),
                Map.of("name", "bank", "type", "string", "required", false, "classification", "confidential"),
                Map.of("name", "accountNumber", "type", "string", "required", false, "classification", "confidential")
        ));
        definition.put("matching", Map.of(
                "blockingKeys", List.of(List.of("taxId")),
                "features", List.of(Map.of("id", "taxIdExact", "version", 1, "kind", "exact", "weight", 100)),
                "maxClusterSize", 5,
                "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of("taxIdExact"))
        ));
        definition.put("survivorship", Map.of("legalName", Map.of("id", "r", "version", 1, "kind", "mostRecent")));
        definition.put("lifecycle", Map.of(
                "initialState", "draft",
                "states", List.of("draft", "published"),
                "transitions", List.of(Map.of("event", "publish", "from", "draft", "to", "published", "guards", List.of("noCriticalIssues"), "approvalPolicy", "steward"))
        ));
        definition.put("quality", List.of(
                Map.of("id", "legalNameRequired", "severity", "error", "kind", "required", "attribute", "legalName"),
                Map.of("id", "taxIdFormat", "severity", "error", "kind", "pattern", "attribute", "taxId", "pattern", "^[0-9]{10}$"),
                Map.of("id", "bankPair", "severity", "warning", "kind", "requiredTogether", "attributes", List.of("bank", "accountNumber")),
                Map.of("id", "taxIdUnique", "severity", "critical", "kind", "uniqueInCluster", "attribute", "taxId"),
                Map.of("id", "typesConsistent", "severity", "critical", "kind", "membershipTypeConsistent")
        ));
        return EntityModel.parse(definition);
    }

    private static final QualityEngine.ClusterFacts CLEAN_CLUSTER = new QualityEngine.ClusterFacts(List.of(), true);

    @Test
    void cleanPayloadHasNoIssues() {
        var issues = QualityEngine.evaluate(model(), Map.of("legalName", "альфа", "taxId", "7707083893"), CLEAN_CLUSTER);
        assertEquals(List.of(), issues);
    }

    @Test
    void missingRequiredAttributeIsBlocking() {
        var issues = QualityEngine.evaluate(model(), Map.of("taxId", "7707083893"), CLEAN_CLUSTER);
        assertEquals(1, issues.size());
        assertEquals("legalNameRequired", issues.getFirst().ruleId());
        assertEquals("/legalName", issues.getFirst().attributePath());
        assertTrue(QualityEngine.hasBlockingIssues(model(), issues));
    }

    @Test
    void patternViolationReportsActualValue() {
        var issues = QualityEngine.evaluate(model(), Map.of("legalName", "альфа", "taxId", "77-07"), CLEAN_CLUSTER);
        assertEquals(1, issues.size());
        assertEquals("taxIdFormat", issues.getFirst().ruleId());
        assertEquals("77-07", issues.getFirst().actualValue());
    }

    @Test
    void requiredTogetherIsNotBlocking() {
        var issues = QualityEngine.evaluate(model(), Map.of("legalName", "альфа", "taxId", "7707083893", "bank", "альфа-банк"), CLEAN_CLUSTER);
        assertEquals(1, issues.size());
        assertEquals("bankPair", issues.getFirst().ruleId());
        assertEquals("warning", issues.getFirst().severity());
        assertFalse(QualityEngine.hasBlockingIssues(model(), issues));
    }

    @Test
    void clusterDisagreementOnUniqueAttributeIsCritical() {
        var cluster = new QualityEngine.ClusterFacts(List.of(
                Map.of("taxId", "1111111111"),
                Map.of("taxId", "2222222222")
        ), true);
        var issues = QualityEngine.evaluate(model(), Map.of("legalName", "альфа", "taxId", "1111111111"), cluster);
        assertEquals(1, issues.size());
        assertEquals("taxIdUnique", issues.getFirst().ruleId());
        assertTrue(QualityEngine.hasBlockingIssues(model(), issues));
    }

    @Test
    void inconsistentMembershipTypesAreReported() {
        var cluster = new QualityEngine.ClusterFacts(List.of(), false);
        var issues = QualityEngine.evaluate(model(), Map.of("legalName", "альфа", "taxId", "7707083893"), cluster);
        assertEquals(1, issues.size());
        assertEquals("typesConsistent", issues.getFirst().ruleId());
    }
}
