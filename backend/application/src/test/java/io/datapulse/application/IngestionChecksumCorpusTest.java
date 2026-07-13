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
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/**
 * Differential / compatibility corpus for the checksum trust boundary. Per the R5 owner decision, the
 * application (io.datapulse.kernel.CanonicalJson) is the single authoritative canonicalizer — the database
 * only format-checks and stores the client checksum. This test drives the REAL CanonicalJson through the
 * REAL ingestion boundary (IngestionService) for every JSON shape the public contract allows, and proves:
 *   1. a checksum produced by CanonicalJson is accepted for every shape (there is no second canonicalizer to
 *      diverge from — acceptance is a property of the single model, not of "usually CSV strings");
 *   2. a one-bit forged checksum is rejected at the boundary before any command is issued.
 *
 * Because the same CanonicalJson computes and verifies the digest, edge cases the auditor flagged (control
 * chars, differing UTF-16/UTF-8 key order, large integers via doubleValue, high-precision decimals, non-BMP
 * text) are self-consistent rather than points of disagreement.
 */
final class IngestionChecksumCorpusTest {

    private static CommandContext context() {
        return new CommandContext(new TenantId(UUID.randomUUID()), "ingest-worker", UUID.randomUUID(), UUID.randomUUID(), Instant.now());
    }

    private static Map<String, Object> ordered(Object... keyValues) {
        var map = new LinkedHashMap<String, Object>();
        for (var i = 0; i < keyValues.length; i += 2) {
            map.put((String) keyValues[i], keyValues[i + 1]);
        }
        return map;
    }

    private static String controlChars() {
        var builder = new StringBuilder();
        for (int c = 0x00; c <= 0x1F; c++) {
            builder.append((char) c);
        }
        return builder.toString();
    }

    /** Each corpus entry is a payload that is legal under the OpenAPI `payload` object (arbitrary JSON). */
    private static List<Map.Entry<String, Map<String, Object>>> corpus() {
        var cases = new ArrayList<Map.Entry<String, Map<String, Object>>>();
        cases.add(Map.entry("nested objects and arrays",
                ordered("root", ordered("list", Arrays.asList(1, "two", ordered("deep", true)), "obj", ordered("x", "y")))));
        cases.add(Map.entry("reversed key insertion order (canonical sorts)",
                ordered("z", 1, "m", 2, "a", 3)));
        cases.add(Map.entry("null and boolean",
                ordered("nothing", null, "yes", true, "no", false)));
        cases.add(Map.entry("integer, decimal, exponent, negative zero",
                ordered("i", 42, "l", 9007199254740993L, "d", new BigDecimal("3.14000"), "exp", 1.0e21, "negzero", -0.0d)));
        cases.add(Map.entry("very large integer and high-precision decimal",
                ordered("big", new BigInteger("123456789012345678901234567890"),
                        "precise", new BigDecimal("0.12345678901234567890123456789"))));
        cases.add(Map.entry("Cyrillic, emoji and non-BMP",
                ordered("ru", "Ольга Ивановна",
                        "emoji", "😀🌟", "clef", "𝄞")));
        cases.add(Map.entry("quotes and backslashes",
                ordered("q", "she said \"hi\"", "path", "C:\\temp\\a", "mix", "a\"b\\c")));
        cases.add(Map.entry("control characters U+0000..U+001F",
                ordered("ctrl", controlChars(), "tabnl", "a\tb\nc\r")));
        cases.add(Map.entry("unicode keys with differing UTF-16 / UTF-8 order",
                ordered("Z", 1, "a", 2, "é", 3, "Ａ", 4, "𝄞", 5)));
        return cases;
    }

    @Test
    void everyContractLegalPayloadRoundTripsWithItsCanonicalChecksum() {
        for (var entry : corpus()) {
            var payload = entry.getValue();
            var gateway = mock(CommandGateway.class);
            var models = mock(ModelService.class);
            when(gateway.execute(any())).thenReturn(UUID.randomUUID());
            when(models.publishedModel(any(), any())).thenReturn(Optional.empty());

            var checksum = Digests.sha256Hex(CanonicalJson.write(payload));
            var service = new IngestionService(gateway, models);

            service.appendSourceRecord(context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-1", 1, payload, checksum);
            verify(gateway).execute(any());
        }
    }

    @Test
    void everyContractLegalPayloadFlowsThroughTheAtomicLoadWithItsCanonicalChecksum() {
        for (var entry : corpus()) {
            var payload = entry.getValue();
            var gateway = mock(CommandGateway.class);
            var models = mock(ModelService.class);
            var batchId = UUID.randomUUID();
            when(gateway.execute(any())).thenReturn(batchId);
            when(models.publishedModel(any(), any())).thenReturn(Optional.empty());

            var checksum = Digests.sha256Hex(CanonicalJson.write(payload));
            var service = new IngestionService(gateway, models);
            var record = new IngestionService.LoadRecord("supplier", "EXT-1", 1, payload, checksum);

            var result = service.loadBatch(context(), UUID.randomUUID(), "erp", List.of(record), List.of(), "corpus");
            assertEquals(batchId, result);
            verify(gateway).execute(any());
        }
    }

    @Test
    void oneBitForgedChecksumIsRejectedAtTheBoundaryBeforeAnyCommand() {
        var payload = ordered("legalName", "ООО Альфа", "taxId", "7707083893");
        var correct = Digests.sha256Hex(CanonicalJson.write(payload));
        // Flip the low bit of the first hex nibble — a single-bit difference.
        var firstFlipped = Integer.toHexString(Integer.parseInt(correct.substring(0, 1), 16) ^ 0x1);
        var forged = firstFlipped + correct.substring(1);

        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);
        var service = new IngestionService(gateway, models);

        assertThrows(IllegalArgumentException.class, () -> service.appendSourceRecord(
                context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-1", 1, payload, forged));
        var record = new IngestionService.LoadRecord("supplier", "EXT-1", 1, payload, forged);
        assertThrows(IllegalArgumentException.class, () -> service.loadBatch(
                context(), UUID.randomUUID(), "erp", List.of(record), List.of(), "corpus"));
        verify(gateway, never()).execute(any());
    }
}
