package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.IngestionService;
import io.datapulse.application.service.ModelService;
import io.datapulse.kernel.CanonicalJson;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.Digests;
import io.datapulse.kernel.TenantId;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

/**
 * Boundary DECISION checks for ingestion: what is accepted vs rejected, and that rejection happens before
 * any command is issued. These deliberately do NOT claim persistence — the mock gateway only records the
 * decision. The full HTTP→Jackson→gateway→PostgreSQL→read-back round-trip is proven against a real stack by
 * the numeric boundary corpus (tools/numeric-boundary-corpus.mjs, run from the e2e/staging gates).
 */
final class IngestionGateDecisionTest {

    private static CommandContext context() {
        return new CommandContext(new TenantId(UUID.randomUUID()), "ingest-worker", UUID.randomUUID(), UUID.randomUUID(), Instant.now());
    }

    @Test
    void forgedChecksumIsRejectedBeforeTheGateway() {
        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);
        var service = new IngestionService(gateway, models);

        var payload = Map.<String, Object>of("legalName", "ООО Альфа", "taxId", "7707083893");
        var correct = Digests.sha256Hex(CanonicalJson.write(payload));
        var forged = Integer.toHexString(Integer.parseInt(correct.substring(0, 1), 16) ^ 0x1) + correct.substring(1);
        var record = new IngestionService.LoadRecord("supplier", "EXT-1", 1, payload, forged);

        assertThrows(IllegalArgumentException.class, () -> service.appendSourceRecord(
                context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-1", 1, payload, forged));
        assertThrows(IllegalArgumentException.class, () -> service.loadBatch(
                context(), UUID.randomUUID(), "erp", List.of(record), List.of(), "corpus"));
        verify(gateway, never()).execute(any());
    }

    @Test
    void unstorableNumberIsRejectedBeforeTheGatewayOnEveryPath() {
        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);
        var service = new IngestionService(gateway, models);

        // 1e-20000 is outside the PostgreSQL numeric domain; the checksum is irrelevant because the domain
        // gate runs first.
        var payload = Map.<String, Object>of("v", new BigDecimal("1e-20000"));
        var checksum = "0".repeat(64);
        var record = new IngestionService.LoadRecord("supplier", "EXT-1", 1, payload, checksum);

        assertThrows(IllegalArgumentException.class, () -> service.appendSourceRecord(
                context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-1", 1, payload, checksum));
        assertThrows(IllegalArgumentException.class, () -> service.loadBatch(
                context(), UUID.randomUUID(), "erp", List.of(record), List.of(), "corpus"));
        verify(gateway, never()).execute(any());
    }

    @Test
    void oneUnstorableElementAbortsTheWholeAtomicLoadBeforeTheGateway() {
        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);
        when(models.publishedModel(any(), any())).thenReturn(Optional.empty());
        var service = new IngestionService(gateway, models);

        var good = Map.<String, Object>of("v", new BigDecimal("1.5"));
        var goodRecord = new IngestionService.LoadRecord("supplier", "OK", 1, good, Digests.sha256Hex(CanonicalJson.write(good)));
        var bad = Map.<String, Object>of("v", new BigDecimal("1e-20000"));
        var badRecord = new IngestionService.LoadRecord("supplier", "BAD", 1, bad, Digests.sha256Hex(CanonicalJson.write(bad)));

        assertThrows(IllegalArgumentException.class, () -> service.loadBatch(
                context(), UUID.randomUUID(), "erp", List.of(goodRecord, badRecord), List.of(), "corpus"));
        verify(gateway, never()).execute(any());
    }

    @Test
    void exactNumbersReachTheGatewayWithoutRounding() {
        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);
        when(gateway.execute(any())).thenReturn(UUID.randomUUID());
        when(models.publishedModel(any(), any())).thenReturn(Optional.empty());
        var service = new IngestionService(gateway, models);

        var precise = new BigDecimal("0.12345678901234567890123456789");
        var big = new BigInteger("123456789012345678901234567890");
        var payload = new LinkedHashMap<String, Object>();
        payload.put("d", precise);
        payload.put("big", big);
        var checksum = Digests.sha256Hex(CanonicalJson.write(payload));

        service.appendSourceRecord(context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-EXACT", 1, payload, checksum);

        var captor = ArgumentCaptor.forClass(CommandGateway.Command.class);
        verify(gateway).execute(captor.capture());
        @SuppressWarnings("unchecked")
        var stored = (Map<String, Object>) captor.getValue().payload().get("originalPayload");
        assertEquals(0, ((BigDecimal) stored.get("d")).compareTo(precise));
        assertEquals(big, stored.get("big"));
    }
}
