package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.fail;

import io.datapulse.kernel.CanonicalJson;
import io.datapulse.kernel.Digests;
import io.datapulse.kernel.JsonValueDomain;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.jackson.autoconfigure.JacksonAutoConfiguration;
import org.springframework.boot.test.context.ConfigDataApplicationContextInitializer;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import tools.jackson.core.exc.StreamConstraintsException;
import tools.jackson.databind.ObjectMapper;

/**
 * Production binding proof for numeric fidelity.
 *
 * <p>This does NOT build its own ObjectMapper and does NOT string-search application.yaml. It loads the
 * REAL Jackson auto-configuration ({@link JacksonAutoConfiguration}) together with the application's actual
 * configuration data ({@link ConfigDataApplicationContextInitializer} reads {@code application.yaml}), then
 * takes the wired {@link ObjectMapper} bean — the very mapper Spring MVC binds {@code @RequestBody} with —
 * and confirms the runtime types after deserialization:
 * <ul>
 *   <li>JSON floats deserialize to {@code BigDecimal}, large integers to {@code BigInteger} — never a lossy
 *       {@code Double};</li>
 *   <li>{@link CanonicalJson} renders the production-parsed value to exactly the independently-fixed
 *       canonical string, and its SHA-256 equals the vector's pre-committed hash (which was derived offline
 *       from the canonical text, not from this run);</li>
 *   <li>{@link JsonValueDomain} accepts/rejects each value exactly as the vector declares.</li>
 * </ul>
 * The golden vectors live in tools/numeric-golden-vectors.json and are shared, unchanged, with the
 * HTTP→PostgreSQL boundary corpus (tools/numeric-boundary-corpus.mjs).
 */
final class NumericProductionBindingTest {

    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withInitializer(new ConfigDataApplicationContextInitializer())
            .withConfiguration(AutoConfigurations.of(JacksonAutoConfiguration.class));

    private static Path repoRoot() {
        var dir = Path.of("").toAbsolutePath();
        while (dir != null && !Files.exists(dir.resolve("tools/numeric-golden-vectors.json"))) {
            dir = dir.getParent();
        }
        if (dir == null) {
            throw new IllegalStateException("could not locate tools/numeric-golden-vectors.json from " + Path.of("").toAbsolutePath());
        }
        return dir;
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> loadVectors(ObjectMapper mapper) throws Exception {
        var bytes = Files.readAllBytes(repoRoot().resolve("tools/numeric-golden-vectors.json"));
        var root = mapper.readValue(bytes, Map.class);
        return (List<Map<String, Object>>) root.get("vectors");
    }

    private static Object navigate(Object value, List<Object> path) {
        var current = value;
        for (var element : path) {
            if (current instanceof Map<?, ?> map) {
                current = map.get(element);
            } else if (current instanceof List<?> list) {
                current = list.get(((Number) element).intValue());
            } else {
                fail("path " + path + " does not resolve; stuck at " + current);
            }
        }
        return current;
    }

    @Test
    void productionMapperPreservesExactNumbersAndCanonicalizesToTheFixedVectors() {
        runner.run(context -> {
            var mapper = context.getBean(ObjectMapper.class);
            var vectors = loadVectors(mapper);
            var checked = 0;
            for (var vector : vectors) {
                var id = (String) vector.get("id");
                var raw = (String) vector.get("raw");
                var canonical = (String) vector.get("canonical");
                var sha256 = (String) vector.get("sha256");
                var accept = (Boolean) vector.get("accept");

                var parsed = mapper.readValue(raw, Object.class);

                // Runtime types after PRODUCTION Spring/Jackson deserialization.
                @SuppressWarnings("unchecked")
                var bindings = (List<Map<String, Object>>) vector.get("binding");
                for (var binding : bindings) {
                    @SuppressWarnings("unchecked")
                    var path = (List<Object>) binding.get("path");
                    var expectedType = (String) binding.get("type");
                    var actual = navigate(parsed, path);
                    assertEquals(expectedType, actual == null ? "null" : actual.getClass().getSimpleName(),
                            id + ": value at " + path + " has the wrong runtime type (lossy deserialization?)");
                }

                // CanonicalJson over the production-parsed value == the fixed canonical, and its digest == the
                // fixed sha (pre-derived offline). This is what catches a CanonicalJson bug — the expected
                // hash is NOT recomputed from CanonicalJson at test time.
                assertEquals(canonical, CanonicalJson.write(parsed), id + ": canonical form drifted from the fixed vector");
                assertEquals(sha256, Digests.sha256Hex(canonical), id + ": vector self-consistency (sha != sha(canonical))");
                assertEquals(sha256, Digests.sha256Hex(CanonicalJson.write(parsed)),
                        id + ": production-parsed value does not hash to the fixed vector checksum");

                // Domain gate decision matches the vector (nul-string is checksum-valid but persistence-invalid).
                if (accept) {
                    assertDoesNotThrow(() -> JsonValueDomain.assertStorable(parsed), id + ": storable vector was rejected");
                } else {
                    assertThrows(IllegalArgumentException.class, () -> JsonValueDomain.assertStorable(parsed),
                            id + ": unstorable vector was accepted");
                }
                checked++;
            }
            assertEquals(vectors.size(), checked);
            org.junit.jupiter.api.Assertions.assertTrue(checked >= 15, "expected the full golden corpus, saw " + checked);
        });
    }

    /**
     * The second axis of the public numeric domain: significant-digit / token length. The production parser
     * (Jackson {@code StreamReadConstraints.maxNumberLength}, default 1000) caps a single number literal at
     * 1000 characters, BEFORE any value exists and before {@link JsonValueDomain} runs. A 1000-character token
     * is accepted (and storable); 1001 is rejected by the parser itself — a genuinely different rejection
     * category from the magnitude domain check. This anchors the honest two-axis contract in a test against
     * the REAL wired mapper, so a silent change to the parser limit turns this red.
     */
    @Test
    void productionParserCapsNumberTokenLengthBeforeTheDomainCheck() {
        runner.run(context -> {
            var mapper = context.getBean(ObjectMapper.class);
            var inside = mapper.readValue("{\"v\":" + "9".repeat(1000) + "}", Object.class);
            assertEquals("BigInteger", ((Map<?, ?>) inside).get("v").getClass().getSimpleName(),
                    "a 1000-digit integer must deserialize losslessly to BigInteger");
            assertDoesNotThrow(() -> JsonValueDomain.assertStorable(inside),
                    "1000 significant digits is well within the PostgreSQL numeric magnitude");
            var ex = assertThrows(StreamConstraintsException.class,
                    () -> mapper.readValue("{\"v\":" + "9".repeat(1001) + "}", Object.class),
                    "1001 characters must be rejected by the parser, not reach the value/domain layer");
            org.junit.jupiter.api.Assertions.assertTrue(
                    ex.getMessage().contains("maxNumberLength") || ex.getMessage().contains("Number value length"),
                    "expected a maxNumberLength constraint message, got: " + ex.getMessage());
        });
    }
}
