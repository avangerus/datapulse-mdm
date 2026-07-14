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
     * The second axis of the public numeric domain: the production parser (Jackson
     * {@code StreamReadConstraints.maxNumberLength}, default 1000) caps the total number of DIGIT characters in
     * one number literal — integer + fraction + exponent digits combined — at 1000, BEFORE any value exists and
     * before {@link JsonValueDomain} runs. The sign, the decimal point, {@code e}/{@code E} and the exponent
     * sign are NOT counted. This is neither "1000 significant digits" nor "1000 characters": the three
     * differentiating cases below distinguish digit-counting from character-counting, and prove the parser (not
     * the numeric validator) is the one that decides. A silent change to the parser limit turns this red.
     */
    @Test
    void productionParserCountsDigitsNotCharacters() {
        runner.run(context -> {
            var mapper = context.getBean(ObjectMapper.class);
            java.util.function.Function<Object, String> digits =
                    value -> ((Map<?, ?>) value).get("v").getClass().getSimpleName();

            // Baseline: 1000 digits accepted (BigInteger, storable), 1001 rejected by the parser.
            var thousand = mapper.readValue("{\"v\":" + "9".repeat(1000) + "}", Object.class);
            assertEquals("BigInteger", digits.apply(thousand), "1000 digits must deserialize losslessly to BigInteger");
            assertDoesNotThrow(() -> JsonValueDomain.assertStorable(thousand));
            var over = assertThrows(StreamConstraintsException.class,
                    () -> mapper.readValue("{\"v\":" + "9".repeat(1001) + "}", Object.class),
                    "1001 digits must be rejected by the parser, not reach the value/domain layer");
            org.junit.jupiter.api.Assertions.assertTrue(
                    over.getMessage().contains("maxNumberLength") || over.getMessage().contains("Number value length"),
                    "expected a maxNumberLength constraint message, got: " + over.getMessage());

            // (1) minus + 1000 digits ACCEPTED — the sign is not counted (character count would be 1001).
            var signed = mapper.readValue("{\"v\":-" + "9".repeat(1000) + "}", Object.class);
            assertEquals("BigInteger", digits.apply(signed), "minus + 1000 digits must be accepted (sign not counted)");

            // (2) 999 digits + e1 ACCEPTED — 999 mantissa + 1 exponent digit = 1000; 'e' is not counted.
            var withExp = mapper.readValue("{\"v\":" + "9".repeat(999) + "e1}", Object.class);
            assertEquals("BigDecimal", digits.apply(withExp), "999 digits + e1 must be accepted (999 + 1 exponent digit = 1000)");

            // (3) 1000 digits + e0 REJECTED — 1000 mantissa + 1 exponent digit = 1001 digits (over the limit).
            var overExp = assertThrows(StreamConstraintsException.class,
                    () -> mapper.readValue("{\"v\":" + "9".repeat(1000) + "e0}", Object.class),
                    "1000 digits + e0 must be rejected: the exponent digit counts (1000 + 1 = 1001)");
            org.junit.jupiter.api.Assertions.assertTrue(
                    overExp.getMessage().contains("maxNumberLength") || overExp.getMessage().contains("Number value length"),
                    "expected a maxNumberLength constraint message, got: " + overExp.getMessage());
        });
    }

    /**
     * P3-I2-R10: isolate the three digit-count sub-rules on the wired production mapper against BYTES — the exact
     * path Spring MVC binds {@code @RequestBody} with (Jackson's UTF8 stream parser), matching the live HTTP→DB
     * cases the boundary corpus asserts (tools/numeric-boundary-corpus.mjs). On that path "Number value length"
     * counts every DIGIT character (integer part INCLUDING a leading zero, fraction, exponent) and excludes the
     * sign, the decimal point, {@code e}/{@code E} and the exponent sign. So {@code "0." + 999} fraction digits is
     * length 1000 (== limit) and is ACCEPTED — the point is not counted; {@code "0." + 1000} is 1001 and is
     * parser-REJECTED — the fraction digits are counted; {@code <999 digits>e+1} is 999 + 1 exponent digit = 1000
     * and is ACCEPTED — the exponent sign is not counted. This reads BYTES deliberately: Jackson's Reader-based
     * parser (readValue(String)) does NOT count the leading zero (a UTF8-vs-Reader quirk), so a String-based test
     * would diverge from real HTTP on the leading-zero case.
     */
    @Test
    void productionParserCountsFractionDigitsNotPointOrExponentSign() {
        runner.run(context -> {
            var mapper = context.getBean(ObjectMapper.class);
            java.util.function.Function<Object, String> type =
                    value -> ((Map<?, ?>) value).get("v").getClass().getSimpleName();
            java.util.function.Function<String, byte[]> utf8 =
                    s -> s.getBytes(java.nio.charset.StandardCharsets.UTF_8);

            // (1) "0." + 999 fraction digits = 1000 digit chars -> ACCEPTED (decimal point not counted).
            var pointInside = mapper.readValue(utf8.apply("{\"v\":0." + "1".repeat(999) + "}"), Object.class);
            assertEquals("BigDecimal", type.apply(pointInside), "0. + 999 fraction digits must deserialize to BigDecimal");
            assertDoesNotThrow(() -> JsonValueDomain.assertStorable(pointInside),
                    "0. + 999 fraction digits (1000 digit chars) must be storable — the decimal point is not a digit");

            // (2) "0." + 1000 fraction digits = 1001 digit chars -> parser REJECT (fraction digits are counted).
            var pointOver = assertThrows(StreamConstraintsException.class,
                    () -> mapper.readValue(utf8.apply("{\"v\":0." + "1".repeat(1000) + "}"), Object.class),
                    "0. + 1000 fraction digits must be rejected by the parser: fraction digits count (1 leading 0 + 1000 = 1001)");
            org.junit.jupiter.api.Assertions.assertTrue(
                    pointOver.getMessage().contains("maxNumberLength") || pointOver.getMessage().contains("Number value length"),
                    "expected a maxNumberLength constraint message, got: " + pointOver.getMessage());

            // (3) <999 digits> + "e+1" = 1000 digit chars -> ACCEPTED (exponent sign '+' not counted).
            var expSignInside = mapper.readValue(utf8.apply("{\"v\":" + "9".repeat(999) + "e+1}"), Object.class);
            assertEquals("BigDecimal", type.apply(expSignInside), "999 digits + e+1 must deserialize to BigDecimal");
            assertDoesNotThrow(() -> JsonValueDomain.assertStorable(expSignInside),
                    "999 digits + e+1 (999 + 1 exponent digit = 1000; '+' not counted) must be storable");
        });
    }

    /**
     * Independent, code-pinned anchor for the {@code high-precision} vector. The file self-consistency checks
     * (sha == sha(canonical), canonical == CanonicalJson(parsed)) all pass under a COORDINATED edit that
     * rewrites raw + canonical + sha + readback to be mutually consistent for a different number. These literals
     * live in a separate, separately-protected file that runs in the mandatory backend gate, so such a
     * coordinated tamper of tools/numeric-golden-vectors.json is caught here.
     */
    @Test
    void highPrecisionVectorMatchesTheCodePinnedAnchor() {
        var pinnedRaw = "{\"v\":0.12345678901234567890123456789}";
        var pinnedCanonical = "{\"v\":0.12345678901234567890123456789}";
        var pinnedSha = "22e28b69aa30f803efd7b1cb3afb7124f11b1fd1d42f63e5b6045e28c42e5565";
        // The pinned sha is the real SHA-256 of the pinned canonical, independent of the vectors file.
        assertEquals(pinnedSha, Digests.sha256Hex(pinnedCanonical));
        runner.run(context -> {
            var mapper = context.getBean(ObjectMapper.class);
            var hp = loadVectors(mapper).stream()
                    .filter((v) -> "high-precision".equals(v.get("id")))
                    .findFirst()
                    .orElseThrow(() -> new IllegalStateException("high-precision vector is missing"));
            assertEquals(pinnedRaw, hp.get("raw"), "high-precision raw drifted from the code-pinned anchor");
            assertEquals(pinnedCanonical, hp.get("canonical"), "high-precision canonical drifted from the code-pinned anchor");
            assertEquals(pinnedSha, hp.get("sha256"), "high-precision sha256 drifted from the code-pinned anchor");
        });
    }
}
