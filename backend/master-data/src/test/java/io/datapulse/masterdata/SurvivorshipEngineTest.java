package io.datapulse.masterdata;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.kernel.EntityId;
import io.datapulse.masterdata.api.GoldenAttribute;
import io.datapulse.masterdata.api.ManualOverride;
import io.datapulse.masterdata.api.MemberFact;
import io.datapulse.masterdata.api.QualityScorer;
import io.datapulse.masterdata.api.SurvivorshipEngine;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;

final class SurvivorshipEngineTest {

    private static final Instant NOW = Instant.parse("2026-07-10T12:00:00Z");

    static EntityModel supplierModel() {
        return EntityModel.parse(Map.of(
                "apiVersion", "datapulse.io/v1",
                "domain", "procurement",
                "entityType", "supplier",
                "version", 1,
                "attributes", List.of(
                        Map.of("name", "legalName", "type", "string", "required", true, "classification", "internal"),
                        Map.of("name", "taxId", "type", "string", "required", true, "classification", "confidential"),
                        Map.of("name", "phone", "type", "string", "required", false, "classification", "internal"),
                        Map.of("name", "legalAddress", "type", "object", "required", false, "classification", "internal")
                ),
                "matching", Map.of(
                        "blockingKeys", List.of(List.of("taxId")),
                        "features", List.of(Map.of("id", "taxIdExact", "version", 1, "kind", "exact", "weight", 100)),
                        "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of("taxIdExact"))
                ),
                "survivorship", Map.of(
                        "legalName", Map.of("id", "legalNamePriority", "version", 1, "kind", "sourcePriority"),
                        "taxId", Map.of("id", "taxIdPriority", "version", 1, "kind", "sourcePriority"),
                        "phone", Map.of("id", "phoneRecent", "version", 1, "kind", "mostRecentVerified"),
                        "legalAddress", Map.of("id", "addressComplete", "version", 1, "kind", "mostComplete")
                ),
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

    private static MemberFact fact(int rank, Instant receivedAt, boolean verified, Map<String, Object> payload) {
        return new MemberFact(UUID.randomUUID(), "source-" + rank, rank, receivedAt, verified, payload);
    }

    @Test
    void sourcePriorityPrefersLowestRank() {
        var registry = fact(0, NOW.minusSeconds(3600), true, Map.of("legalName", "альфа трейд", "taxId", "7707083893"));
        var crm = fact(2, NOW, false, Map.of("legalName", "альфа-трейд неточное", "taxId", "0000000000"));
        var draft = SurvivorshipEngine.assemble(supplierModel(), new EntityId(UUID.randomUUID()), 1, List.of(crm, registry), List.of(), NOW);
        assertEquals("альфа трейд", draft.payload().get("legalName"));
        assertEquals("7707083893", draft.payload().get("taxId"));
    }

    @Test
    void mostRecentVerifiedSkipsUnverifiedNewerValue() {
        var verifiedOld = fact(1, NOW.minusSeconds(7200), true, Map.of("phone", "+79991112233", "legalName", "a", "taxId", "1"));
        var unverifiedNew = fact(1, NOW, false, Map.of("phone", "+79995556677"));
        var draft = SurvivorshipEngine.assemble(supplierModel(), new EntityId(UUID.randomUUID()), 1, List.of(verifiedOld, unverifiedNew), List.of(), NOW);
        assertEquals("+79991112233", draft.payload().get("phone"));
    }

    @Test
    void mostCompletePrefersRicherObject() {
        var sparse = fact(0, NOW, true, Map.of("legalAddress", Map.of("city", "Москва"), "legalName", "a", "taxId", "1"));
        var rich = fact(1, NOW.minusSeconds(60), true, Map.of("legalAddress", Map.of("city", "Москва", "street", "Тверская", "building", "1")));
        var draft = SurvivorshipEngine.assemble(supplierModel(), new EntityId(UUID.randomUUID()), 1, List.of(sparse, rich), List.of(), NOW);
        assertEquals(3, ((Map<?, ?>) draft.payload().get("legalAddress")).size());
    }

    @Test
    void manualOverrideWinsAndIsMarked() {
        var member = fact(0, NOW, true, Map.of("legalName", "из источника", "taxId", "7707083893"));
        var override = new ManualOverride(UUID.randomUUID(), "/legalName", "ООО Альфа Трейд", "steward-42", "Подтверждено документами", NOW);
        var draft = SurvivorshipEngine.assemble(supplierModel(), new EntityId(UUID.randomUUID()), 1, List.of(member), List.of(override), NOW);
        assertEquals("ООО Альфа Трейд", draft.payload().get("legalName"));
        var provenance = draft.provenance().values().stream()
                .filter(attribute -> attribute.attributePath().equals("/legalName"))
                .findFirst()
                .orElseThrow();
        assertTrue(provenance.manualOverride());
        assertEquals(BigDecimal.ONE, provenance.confidence());
        assertEquals("manual-override", provenance.selectionRuleId());
    }

    @Test
    void provenanceCoversEverySelectedAttribute() {
        var member = fact(0, NOW, true, Map.of("legalName", "альфа", "taxId", "7707083893"));
        var draft = SurvivorshipEngine.assemble(supplierModel(), new EntityId(UUID.randomUUID()), 1, List.of(member), List.of(), NOW);
        assertEquals(draft.payload().keySet().size(), draft.provenance().values().size());
        assertTrue(draft.provenance().values().stream().map(GoldenAttribute::attributePath).allMatch(path -> path.startsWith("/")));
    }

    @Test
    void qualityScoreRewardsCompleteness() {
        var model = supplierModel();
        var complete = SurvivorshipEngine.assemble(model, new EntityId(UUID.randomUUID()), 1,
                List.of(fact(0, NOW, true, Map.of("legalName", "альфа", "taxId", "7707083893"))), List.of(), NOW);
        var partial = SurvivorshipEngine.assemble(model, new EntityId(UUID.randomUUID()), 1,
                List.of(fact(0, NOW, true, Map.of("legalName", "альфа"))), List.of(), NOW);
        assertTrue(QualityScorer.score(model, complete).compareTo(QualityScorer.score(model, partial)) > 0);
    }

    @Test
    void rejectsMembersWithoutAnyDeclaredAttribute() {
        var stranger = fact(0, NOW, true, Map.of("unknown", "value"));
        assertThrows(IllegalArgumentException.class, () ->
                SurvivorshipEngine.assemble(supplierModel(), new EntityId(UUID.randomUUID()), 1, List.of(stranger), List.of(), NOW));
    }
}
