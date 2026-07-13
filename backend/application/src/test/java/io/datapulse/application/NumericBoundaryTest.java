package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.IngestionService;
import io.datapulse.application.service.ModelService;
import io.datapulse.kernel.CanonicalJson;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.Digests;
import io.datapulse.kernel.TenantId;
import java.io.InputStream;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

/**
 * Numeric-precision boundary for source-fact ingestion.
 *
 * <p>This proves the pieces that live inside the JVM: raw JSON bytes deserialize through a Jackson mapper
 * configured exactly like the running application (floats -> BigDecimal, large ints -> BigInteger, never a
 * lossy Double), {@link CanonicalJson} renders those exactly, {@link io.datapulse.kernel.JsonValueDomain}
 * rejects values PostgreSQL jsonb cannot store, and {@link IngestionService} refuses a forged checksum
 * before any command is issued. It deliberately does NOT claim persistence: the mock gateway here only
 * observes the decision. The full "HTTP bytes -> Jackson -> checksum -> gateway -> PostgreSQL -> read-back
 * original_payload" round-trip, and the semantic equality of the stored number, are proven against the real
 * running stack in tools/staging-onboarding-acceptance.mjs.
 */
final class NumericBoundaryTest {

    // Mirror of the application's Jackson configuration (application.yaml:
    // spring.jackson.deserialization.use-big-decimal-for-floats=true). The config-parity test below fails
    // loudly if the wired application ever drops that setting.
    private static final ObjectMapper MAPPER = JsonMapper.builder()
            .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS)
            .build();

    private static final String BIG_INT = "123456789012345678901234567890";
    private static final String PRECISE = "0.12345678901234567890123456789";

    private static Map<String, Object> parse(String json) throws Exception {
        return MAPPER.readValue(json.getBytes(StandardCharsets.UTF_8), new TypeReference<LinkedHashMap<String, Object>>() {
        });
    }

    private static CommandContext context() {
        return new CommandContext(new TenantId(UUID.randomUUID()), "ingest-worker", UUID.randomUUID(), UUID.randomUUID(), Instant.now());
    }

    private static void assertNoDouble(Object value) {
        assertFalse(value instanceof Double || value instanceof Float, "a JSON number was deserialized to a lossy floating-point type: " + value);
        if (value instanceof Map<?, ?> map) {
            map.values().forEach(NumericBoundaryTest::assertNoDouble);
        } else if (value instanceof List<?> list) {
            list.forEach(NumericBoundaryTest::assertNoDouble);
        }
    }

    @Test
    void wiredApplicationConfigPreservesExactFloats() throws Exception {
        try (InputStream yaml = getClass().getResourceAsStream("/application.yaml")) {
            var text = new String(yaml.readAllBytes(), StandardCharsets.UTF_8);
            assertTrue(text.contains("use-big-decimal-for-floats: true"),
                    "application.yaml must keep spring.jackson.deserialization.use-big-decimal-for-floats=true");
        }
    }

    @Test
    void rawJsonNumbersDeserializeToExactTypesAndCanonicalizeExactly() throws Exception {
        var payload = parse("{\"i\":42,\"big\":" + BIG_INT + ",\"d\":" + PRECISE + ",\"exp\":1.5e-10,\"nested\":{\"n\":[7,0.25]}}");
        assertNoDouble(payload);
        assertInstanceOf(BigInteger.class, payload.get("big"));
        assertInstanceOf(BigDecimal.class, payload.get("d"));
        assertInstanceOf(BigDecimal.class, payload.get("exp"));

        var canonical = CanonicalJson.write(payload);
        assertTrue(canonical.contains(BIG_INT), "large integer must canonicalize exactly: " + canonical);
        assertTrue(canonical.contains(PRECISE), "high-precision decimal must canonicalize exactly: " + canonical);
    }

    @Test
    void domainGateRejectsUnstorableValuesAndAcceptsSupportedPrecision() throws Exception {
        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);
        var service = new IngestionService(gateway, models);

        // U+0000 in a string cannot live in jsonb text.
        var withNul = parse("{\"s\":\"a\\u0000b\"}");
        var nulChecksum = Digests.sha256Hex(CanonicalJson.write(withNul));
        var nulError = assertThrows(IllegalArgumentException.class, () -> service.appendSourceRecord(
                context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-NUL", 1, withNul, nulChecksum));
        assertTrue(nulError.getMessage().contains("U+0000"), nulError.getMessage());

        // A number beyond the PostgreSQL numeric range (16383 fraction digits) is rejected.
        var overRange = parse("{\"v\":1e-20000}");
        var overChecksum = Digests.sha256Hex(CanonicalJson.write(overRange));
        var rangeError = assertThrows(IllegalArgumentException.class, () -> service.appendSourceRecord(
                context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-RANGE", 1, overRange, overChecksum));
        assertTrue(rangeError.getMessage().contains("numeric range"), rangeError.getMessage());

        verify(gateway, never()).execute(any());
    }

    @Test
    void forgedChecksumIsRejectedBeforeTheGateway() throws Exception {
        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);
        var service = new IngestionService(gateway, models);

        var payload = parse("{\"d\":" + PRECISE + "}");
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
    void exactNumberReachesTheGatewayWithoutRounding() throws Exception {
        var gateway = mock(CommandGateway.class);
        var models = mock(ModelService.class);
        when(gateway.execute(any())).thenReturn(UUID.randomUUID());
        when(models.publishedModel(any(), any())).thenReturn(Optional.empty());
        var service = new IngestionService(gateway, models);

        var payload = parse("{\"d\":" + PRECISE + ",\"big\":" + BIG_INT + "}");
        var checksum = Digests.sha256Hex(CanonicalJson.write(payload));
        service.appendSourceRecord(context(), UUID.randomUUID(), null, "erp", "supplier", "EXT-EXACT", 1, payload, checksum);

        var captor = ArgumentCaptor.forClass(CommandGateway.Command.class);
        verify(gateway).execute(captor.capture());
        @SuppressWarnings("unchecked")
        var stored = (Map<String, Object>) captor.getValue().payload().get("originalPayload");
        // The exact BigDecimal/BigInteger flow through unchanged — no rounding between Jackson and the gateway.
        assertEquals(0, ((BigDecimal) stored.get("d")).compareTo(new BigDecimal(PRECISE)));
        assertEquals(new BigInteger(BIG_INT), stored.get("big"));
    }
}
