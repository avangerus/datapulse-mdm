package io.datapulse.sourcedata;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.sourcedata.api.NormalizationPipeline;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class NormalizationPipelineTest {

    static EntityModel supplierModel() {
        var definition = new HashMap<String, Object>();
        definition.put("apiVersion", "datapulse.io/v1");
        definition.put("domain", "procurement");
        definition.put("entityType", "supplier");
        definition.put("version", 1);
        definition.put("attributes", List.of(
                attribute("legalName", "string", true, "internal"),
                attribute("taxId", "string", true, "confidential"),
                attribute("registrationNumber", "string", false, "confidential"),
                attribute("contactEmail", "string", false, "internal"),
                attribute("contactPhone", "string", false, "internal"),
                attribute("contactName", "string", false, "internal")
        ));
        definition.put("matching", Map.of(
                "blockingKeys", List.of(List.of("taxId"), List.of("registrationNumber")),
                "features", List.of(rule("taxIdExact", "exact", 100)),
                "decision", Map.of(
                        "autoMatchAt", 100,
                        "reviewAt", 65,
                        "conflictFeatures", List.of("taxIdExact")
                )
        ));
        definition.put("survivorship", Map.of(
                "legalName", Map.of("id", "legalNamePriority", "version", 1, "kind", "sourcePriority"),
                "taxId", Map.of("id", "taxIdPriority", "version", 1, "kind", "sourcePriority")
        ));
        definition.put("lifecycle", Map.of(
                "initialState", "draft",
                "states", List.of("draft", "review"),
                "transitions", List.of(transition("submit", "draft", "review"))
        ));
        return EntityModel.parse(definition);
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

    private static Map<String, Object> samplePayload() {
        var payload = new LinkedHashMap<String, Object>();
        payload.put("legalName", "ООО «Альфа-Трейд»");
        payload.put("taxId", "77 07 083893");
        payload.put("contactEmail", "  User@Mail.RU ");
        payload.put("contactPhone", "8 (999) 123-45-67");
        payload.put("contactName", "  Иванов, Иван  ");
        payload.put("unknownField", "  extra   value  ");
        payload.put("blankField", "   ");
        payload.put("nullField", null);
        payload.put("nested", Map.of("inner", "  nested   value  "));
        payload.put("listField", List.of("  a  b ", "   "));
        return payload;
    }

    @Test
    void declaredAttributesAreNormalizedByConvention() {
        var record = NormalizationPipeline.normalize(supplierModel(), samplePayload());
        var payload = record.normalizedPayload();
        assertEquals("альфа трейд", payload.get("legalName"));
        assertEquals("7707083893", payload.get("taxId"));
        assertEquals("user@mail.ru", payload.get("contactEmail"));
        assertEquals("+79991234567", payload.get("contactPhone"));
        assertEquals("иванов иван", payload.get("contactName"));
    }

    @Test
    void unknownKeysGetDefaultNormalization() {
        var record = NormalizationPipeline.normalize(supplierModel(), samplePayload());
        assertEquals("extra value", record.normalizedPayload().get("unknownField"));
    }

    @Test
    void blanksAndNullsAreDropped() {
        var record = NormalizationPipeline.normalize(supplierModel(), samplePayload());
        assertFalse(record.normalizedPayload().containsKey("blankField"));
        assertFalse(record.normalizedPayload().containsKey("nullField"));
    }

    @Test
    void nestedMapsAndListsAreNormalizedWithDefaultNormalizer() {
        var record = NormalizationPipeline.normalize(supplierModel(), samplePayload());
        var payload = record.normalizedPayload();
        assertEquals(Map.of("inner", "nested value"), payload.get("nested"));
        assertEquals(List.of("a b"), payload.get("listField"));
    }

    @Test
    void checksumIsSha256Hex() {
        var record = NormalizationPipeline.normalize(supplierModel(), samplePayload());
        assertTrue(record.checksum().matches("[a-f0-9]{64}"));
    }

    @Test
    void checksumIsDeterministicRegardlessOfKeyInsertionOrder() {
        var first = new LinkedHashMap<String, Object>();
        first.put("legalName", "ООО «Альфа-Трейд»");
        first.put("taxId", "77 07 083893");
        first.put("contactEmail", "  User@Mail.RU ");

        var second = new LinkedHashMap<String, Object>();
        second.put("contactEmail", "  User@Mail.RU ");
        second.put("taxId", "77 07 083893");
        second.put("legalName", "ООО «Альфа-Трейд»");

        var firstRecord = NormalizationPipeline.normalize(supplierModel(), first);
        var secondRecord = NormalizationPipeline.normalize(supplierModel(), second);

        assertEquals(firstRecord.checksum(), secondRecord.checksum());
        assertEquals(firstRecord.normalizedPayload(), secondRecord.normalizedPayload());
    }

    @Test
    void checksumChangesWhenPayloadChanges() {
        var payload = samplePayload();
        var baseline = NormalizationPipeline.normalize(supplierModel(), payload);

        var mutated = new LinkedHashMap<>(payload);
        mutated.put("contactEmail", "someone.else@example.com");
        var changed = NormalizationPipeline.normalize(supplierModel(), mutated);

        assertNotEquals(baseline.checksum(), changed.checksum());
    }

    static EntityModel taggedNumberModel() {
        var definition = new HashMap<String, Object>();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("domain", "procurement");
        definition.put("entityType", "supplier-v2");
        definition.put("version", 1);
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "text", "required", true, "classification", "internal",
                        "semanticTags", List.of("legal-name")),
                Map.of("name", "taxId", "type", "text", "required", true, "classification", "confidential",
                        "semanticTags", List.of("inn")),
                Map.of("name", "headcount", "type", "number", "required", false, "classification", "internal")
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
                "transitions", List.of(transition("submit", "draft", "review"))
        ));
        return EntityModel.parse(definition);
    }

    @Test
    void semanticTagsDriveNormalizers() {
        var payload = new LinkedHashMap<String, Object>();
        payload.put("legalName", "  ООО «Альфа-Трейд»  ");
        payload.put("taxId", " 77 07 083893 ");
        var record = NormalizationPipeline.normalize(taggedNumberModel(), payload);
        assertEquals("альфа трейд", record.normalizedPayload().get("legalName"));
        assertEquals("7707083893", record.normalizedPayload().get("taxId"));
    }

    @Test
    void numberValuesBecomeCanonicalDecimalStrings() {
        var payload = new LinkedHashMap<String, Object>();
        payload.put("legalName", "ООО Альфа");
        payload.put("taxId", "7707083893");
        payload.put("headcount", 1.10);
        var record = NormalizationPipeline.normalize(taggedNumberModel(), payload);
        assertEquals("1.1", record.normalizedPayload().get("headcount"));

        var exponent = new LinkedHashMap<String, Object>();
        exponent.put("legalName", "ООО Альфа");
        exponent.put("taxId", "7707083893");
        exponent.put("headcount", 1e2);
        var exponentRecord = NormalizationPipeline.normalize(taggedNumberModel(), exponent);
        assertEquals("100", exponentRecord.normalizedPayload().get("headcount"));

        var big = new LinkedHashMap<String, Object>();
        big.put("legalName", "ООО Альфа");
        big.put("taxId", "7707083893");
        big.put("headcount", "0.1000");
        var bigRecord = NormalizationPipeline.normalize(taggedNumberModel(), big);
        assertEquals("0.1", bigRecord.normalizedPayload().get("headcount"));
    }

    @Test
    void canonicalNumberChecksumIsStableAcrossRepresentations() {
        var a = new LinkedHashMap<String, Object>();
        a.put("legalName", "ООО Альфа");
        a.put("taxId", "7707083893");
        a.put("headcount", 1.10);
        var b = new LinkedHashMap<String, Object>();
        b.put("legalName", "ООО Альфа");
        b.put("taxId", "7707083893");
        b.put("headcount", "1.1");
        assertEquals(
                NormalizationPipeline.normalize(taggedNumberModel(), a).checksum(),
                NormalizationPipeline.normalize(taggedNumberModel(), b).checksum());
    }

    @Test
    void nonNumericValueForNumberAttributeFailsLoud() {
        var payload = new LinkedHashMap<String, Object>();
        payload.put("legalName", "ООО Альфа");
        payload.put("taxId", "7707083893");
        payload.put("headcount", "не число");
        assertThrows(IllegalArgumentException.class,
                () -> NormalizationPipeline.normalize(taggedNumberModel(), payload));
    }
}
