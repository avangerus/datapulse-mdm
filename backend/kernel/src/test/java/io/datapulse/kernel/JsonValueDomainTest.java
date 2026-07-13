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
}
