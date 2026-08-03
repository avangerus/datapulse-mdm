package io.datapulse.persistence.internal;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.UUID;
import org.junit.jupiter.api.Test;

final class PipelineQuarantineReferenceTest {

    @Test
    void masterUsesOnlyThePublishedPresentationTitleAndKeepsAnExplicitEntityTarget() {
        var entityId = UUID.randomUUID();
        var reference = JdbcPipelineOpsPort.toBusinessReference(fact(
                "master", entityId, "supplier",
                "{\"presentation\":{\"titleAttribute\":\"legalName\"},\"attributes\":[{\"name\":\"legalName\",\"type\":\"string\"}]}",
                "{\"legalName\":\"ООО Север\",\"unapproved\":\"не показывать\"}",
                "ERP", "erp", "42"));

        assertEquals("ООО Север", reference.label());
        assertEquals("master-entity", reference.target().resourceType());
        assertEquals(entityId, reference.target().resourceId());
        assertEquals("supplier", reference.target().entityType());
    }

    @Test
    void masterWithoutAPublishedTitleFallsBackDeterministicallyToSourceIdentity() {
        var reference = JdbcPipelineOpsPort.toBusinessReference(fact(
                "master", UUID.randomUUID(), "supplier", null, null, "ERP", "erp", "42"));

        assertEquals("ERP (erp) · 42", reference.label());
    }

    @Test
    void unknownLegacyOrMissingReferenceIsAnActionableFallbackWithoutATarget() {
        var reference = JdbcPipelineOpsPort.toBusinessReference(fact(
                "legacy.event.v0", UUID.randomUUID(), null, null, null, null, null, null));

        assertEquals(JdbcPipelineOpsPort.UNAVAILABLE_LABEL, reference.label());
        assertNull(reference.target());
    }

    @Test
    void enrichmentStartsFromTheTenantScopedQuarantineViewRatherThanAStandaloneIdLookup() {
        // The view is security_invoker with tenant RLS (V0040). Starting here means a UUID from
        // another tenant cannot seed an enrichment join, even when its raw id is supplied to ANY().
        assertTrue(JdbcPipelineOpsPort.REFERENCE_SQL.contains("FROM mdm_delivery.pipeline_quarantine"));
        assertTrue(JdbcPipelineOpsPort.REFERENCE_SQL.contains("WHERE event_id = ANY (?::uuid[])"));
    }

    private static JdbcPipelineOpsPort.ReferenceFact fact(
            String kind, UUID resourceId, String entityType, String definition, String payload,
            String sourceName, String sourceCode, String externalId) {
        return new JdbcPipelineOpsPort.ReferenceFact(
                kind, UUID.randomUUID(), resourceId, entityType, payload, definition,
                sourceName, sourceCode, externalId, null, null, null, null, null, null, null);
    }
}
