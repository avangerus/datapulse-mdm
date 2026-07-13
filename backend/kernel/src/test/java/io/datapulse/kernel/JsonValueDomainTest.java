package io.datapulse.kernel;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class JsonValueDomainTest {

    @Test
    void acceptsEverythingPostgresJsonbCanStore() {
        assertDoesNotThrow(() -> JsonValueDomain.assertStorable(Map.of(
                "i", 42,
                "l", 9007199254740993L,
                "big", new BigInteger("123456789012345678901234567890"),
                "precise", new BigDecimal("0.12345678901234567890123456789"),
                "exp", new BigDecimal("1.5e21"),
                "negZero", new BigDecimal("-0.0"),
                "nested", Map.of("list", List.of(1, new BigDecimal("2.5"), "text", true)),
                "text", "Ольга 😀")));
    }

    @Test
    void rejectsNulInStringValueAndInKey() {
        var valueError = assertThrows(IllegalArgumentException.class,
                () -> JsonValueDomain.assertStorable(Map.of("s", "a\u0000b")));
        assertTrue(valueError.getMessage().contains("U+0000"));
        assertThrows(IllegalArgumentException.class,
                () -> JsonValueDomain.assertStorable(Map.of("k\u0000ey", "v")));
        assertThrows(IllegalArgumentException.class,
                () -> JsonValueDomain.assertStorable(List.of("ok", "bad\u0000")));
    }

    @Test
    void enforcesTheNumericDomainBoundaries() {
        // Exactly at the fraction-digit limit is storable; one past it is not.
        assertDoesNotThrow(() -> JsonValueDomain.assertStorable(
                new BigDecimal(BigInteger.ONE, JsonValueDomain.MAX_FRACTION_DIGITS)));
        var tooManyFraction = assertThrows(IllegalArgumentException.class, () -> JsonValueDomain.assertStorable(
                new BigDecimal(BigInteger.ONE, JsonValueDomain.MAX_FRACTION_DIGITS + 1)));
        assertTrue(tooManyFraction.getMessage().contains("numeric range"));

        // 1e-20000 has 20000 fraction digits — well past the limit.
        assertThrows(IllegalArgumentException.class, () -> JsonValueDomain.assertStorable(new BigDecimal("1e-20000")));

        // Integer-digit limit: a BigDecimal with a huge negative scale (many integer digits) is rejected.
        assertThrows(IllegalArgumentException.class, () -> JsonValueDomain.assertStorable(
                new BigDecimal(BigInteger.ONE, -(JsonValueDomain.MAX_INTEGER_DIGITS + 1))));
    }

    @Test
    void magnitudeBoundaryMatchesTheReachableHttpValues() {
        // These are the exact values the HTTP boundary corpus sends via compact exponent tokens.
        // Integer magnitude: 9e131071 has exactly 131072 integer digits (PostgreSQL numeric max) — storable;
        // 9e131072 has 131073 — rejected by the numeric validator.
        assertDoesNotThrow(() -> JsonValueDomain.assertStorable(Map.of("v", new BigDecimal("9e131071"))));
        var overInteger = assertThrows(IllegalArgumentException.class,
                () -> JsonValueDomain.assertStorable(Map.of("v", new BigDecimal("9e131072"))));
        assertTrue(overInteger.getMessage().contains("numeric range"));
        // Fraction magnitude: 1E-16383 (scale 16383) storable; 1E-16384 (scale 16384) rejected.
        assertDoesNotThrow(() -> JsonValueDomain.assertStorable(Map.of("v", new BigDecimal("1E-16383"))));
        assertThrows(IllegalArgumentException.class,
                () -> JsonValueDomain.assertStorable(Map.of("v", new BigDecimal("1E-16384"))));
    }

    @Test
    void decidesOnNormalizedValueNotRawTextualScale() {
        // Zero is storable however it was written (0E-20000 has raw scale 20000, well past the limit).
        assertDoesNotThrow(() -> JsonValueDomain.assertStorable(new BigDecimal("0E-20000")));
        assertDoesNotThrow(() -> JsonValueDomain.assertStorable(new BigDecimal("0E+20000")));
        // Trailing zeros do not count: 1.230000 normalizes to 1.23.
        assertDoesNotThrow(() -> JsonValueDomain.assertStorable(new BigDecimal("1.230000")));

        // Raw scale 16389 (> limit) but the trailing zeros normalize the value to 1E-16383 (scale 16383,
        // exactly the limit): the old raw-scale check wrongly rejected this; deciding on the normalized
        // value accepts it, matching what PostgreSQL stores.
        assertDoesNotThrow(() -> JsonValueDomain.assertStorable(
                new BigDecimal(BigInteger.valueOf(1_000_000), JsonValueDomain.MAX_FRACTION_DIGITS + 6)));
        // One decimal place further is a genuinely out-of-domain value (normalized scale 16384) and is rejected.
        assertThrows(IllegalArgumentException.class, () -> JsonValueDomain.assertStorable(
                new BigDecimal(BigInteger.valueOf(1_000_000), JsonValueDomain.MAX_FRACTION_DIGITS + 7)));
    }
}
