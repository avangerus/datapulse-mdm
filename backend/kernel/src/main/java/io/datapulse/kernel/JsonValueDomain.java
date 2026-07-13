package io.datapulse.kernel;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.List;
import java.util.Map;

/**
 * Representability gate for values destined for a PostgreSQL {@code jsonb} column.
 *
 * <p>The ingestion boundary preserves source facts as <em>semantic</em> JSON values (arbitrary-precision
 * numbers via {@link BigDecimal}/{@link BigInteger}, see {@link CanonicalJson}), stored in {@code jsonb}.
 * A few JSON values are legal in the wire format but cannot be stored in {@code jsonb} at all, so accepting
 * them and then quietly dropping or corrupting them would violate the immutable-source-fact invariant. This
 * validator rejects exactly those, in the application, <em>before</em> any command reaches the database:
 *
 * <ul>
 *   <li>strings (and object keys) containing the {@code U+0000} NUL character — {@code jsonb} text cannot
 *       hold a NUL byte;</li>
 *   <li>numbers outside the PostgreSQL {@code numeric} domain — at most {@value #MAX_INTEGER_DIGITS} digits
 *       before the decimal point and {@value #MAX_FRACTION_DIGITS} after it.</li>
 * </ul>
 *
 * Everything a client can legitimately store round-trips; only genuinely unstorable values are rejected,
 * with a stable, human-readable message. This is a domain check, not a canonicalizer — there is still a
 * single canonical-JSON implementation ({@link CanonicalJson}).
 */
public final class JsonValueDomain {

    // PostgreSQL numeric: up to 131072 digits before the decimal point and up to 16383 after it.
    static final int MAX_INTEGER_DIGITS = 131072;
    static final int MAX_FRACTION_DIGITS = 16383;

    // Character code of the one character jsonb text cannot represent (U+0000 NUL).
    private static final int NUL_CODE_POINT = 0;

    private JsonValueDomain() {
    }

    /** Throws {@link IllegalArgumentException} if {@code value} contains anything PostgreSQL jsonb cannot store. */
    public static void assertStorable(Object value) {
        switch (value) {
            case null -> {
            }
            case String text -> assertStorableString(text);
            case BigDecimal number -> assertStorableDecimal(number);
            case BigInteger number -> assertStorableIntegerDigits(number.abs().toString().length());
            case Boolean ignored -> {
            }
            case Number ignored -> {
                // Integer/Long/Double/Float always fit the numeric domain comfortably.
            }
            case Map<?, ?> map -> {
                for (var entry : map.entrySet()) {
                    if (entry.getKey() instanceof String key) {
                        assertStorableString(key);
                    }
                    assertStorable(entry.getValue());
                }
            }
            case List<?> list -> {
                for (var item : list) {
                    assertStorable(item);
                }
            }
            default -> {
                // Unsupported types are caught by CanonicalJson.write; nothing to check here.
            }
        }
    }

    private static void assertStorableString(String text) {
        if (text.indexOf(NUL_CODE_POINT) >= 0) {
            throw new IllegalArgumentException(
                    "unsupported value: JSON strings must not contain the U+0000 NUL character (PostgreSQL jsonb cannot store it)");
        }
    }

    private static void assertStorableDecimal(BigDecimal number) {
        // Decide on the NORMALIZED mathematical value, not the incidental text the client wrote. Zero is
        // always storable however it was spelled (e.g. 0E-20000); a non-zero value is measured after
        // stripping trailing zeros, so "1.0", "1.000000" and "1" are treated identically — exactly what
        // CanonicalJson stores and what PostgreSQL numeric accepts.
        if (number.signum() == 0) {
            return;
        }
        var normalized = number.stripTrailingZeros();
        var fractionDigits = Math.max(0, normalized.scale());
        if (fractionDigits > MAX_FRACTION_DIGITS) {
            throw unsupportedNumber();
        }
        // precision() - scale() is the count of digits left of the decimal point (may be <= 0 for |x| < 1).
        assertStorableIntegerDigits(normalized.precision() - normalized.scale());
    }

    private static void assertStorableIntegerDigits(int integerDigits) {
        if (integerDigits > MAX_INTEGER_DIGITS) {
            throw unsupportedNumber();
        }
    }

    private static IllegalArgumentException unsupportedNumber() {
        return new IllegalArgumentException(
                "unsupported number: exceeds the PostgreSQL numeric range (at most " + MAX_INTEGER_DIGITS
                        + " integer digits and " + MAX_FRACTION_DIGITS + " fraction digits)");
    }
}
