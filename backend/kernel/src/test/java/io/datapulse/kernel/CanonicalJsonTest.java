package io.datapulse.kernel;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.math.BigDecimal;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class CanonicalJsonTest {

    @Test
    void sortsObjectKeys() {
        var reversed = new LinkedHashMap<String, Object>();
        reversed.put("b", 2);
        reversed.put("a", 1);
        assertEquals("{\"a\":1,\"b\":2}", CanonicalJson.write(reversed));
    }

    @Test
    void keyOrderDoesNotAffectDigest() {
        var first = new LinkedHashMap<String, Object>();
        first.put("name", "альфа");
        first.put("taxId", "7707083893");
        var second = new LinkedHashMap<String, Object>();
        second.put("taxId", "7707083893");
        second.put("name", "альфа");
        assertEquals(Digests.sha256Hex(CanonicalJson.write(first)), Digests.sha256Hex(CanonicalJson.write(second)));
    }

    @Test
    void escapesControlCharactersAndQuotes() {
        assertEquals("\"line\\nbreak \\\"quoted\\\"\"", CanonicalJson.write("line\nbreak \"quoted\""));
    }

    @Test
    void rendersNumbersCanonically() {
        assertEquals("[1,2.5,100]", CanonicalJson.write(List.of(1, 2.5, new BigDecimal("100.00"))));
    }

    @Test
    void rendersLargeIntegersAndHighPrecisionDecimalsExactly() {
        assertEquals("123456789012345678901234567890",
                CanonicalJson.write(new java.math.BigInteger("123456789012345678901234567890")));
        assertEquals("0.12345678901234567890123456789",
                CanonicalJson.write(new BigDecimal("0.12345678901234567890123456789")));
    }

    @Test
    void rendersNullsAndBooleans() {
        var map = new LinkedHashMap<String, Object>();
        map.put("flag", true);
        map.put("gap", null);
        assertEquals("{\"flag\":true,\"gap\":null}", CanonicalJson.write(map));
    }

    @Test
    void rejectsUnsupportedTypes() {
        assertThrows(IllegalArgumentException.class, () -> CanonicalJson.write(new Object()));
    }
}
