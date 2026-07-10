package io.datapulse.persistence;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import io.datapulse.persistence.internal.JsonCodec;
import java.math.BigDecimal;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class JsonCodecTest {

    @Test
    void roundTripsNestedStructures() {
        var payload = new LinkedHashMap<String, Object>();
        payload.put("legalName", "ООО «Альфа-Трейд»");
        payload.put("taxId", "7707083893");
        payload.put("accounts", List.of(Map.of("number", "40702810", "active", true)));
        payload.put("rating", new BigDecimal("4.75"));
        var parsed = JsonCodec.parseObject(JsonCodec.write(payload));
        assertEquals("ООО «Альфа-Трейд»", parsed.get("legalName"));
        assertEquals(new BigDecimal("4.75"), parsed.get("rating"));
        assertEquals(Boolean.TRUE, ((Map<?, ?>) ((List<?>) parsed.get("accounts")).getFirst()).get("active"));
    }

    @Test
    void parsesEscapesAndUnicode() {
        assertEquals(Map.of("text", "line\nquote\"Ж"), JsonCodec.parseObject("{\"text\":\"line\\nquote\\\"\\u0416\"}"));
    }

    @Test
    void parsesEmptyContainersAndNull() {
        var parsed = JsonCodec.parseObject("{\"list\":[],\"map\":{},\"gap\":null}");
        assertEquals(List.of(), parsed.get("list"));
        assertEquals(Map.of(), parsed.get("map"));
        assertEquals(null, parsed.get("gap"));
    }

    @Test
    void rejectsTrailingGarbage() {
        assertThrows(IllegalArgumentException.class, () -> JsonCodec.parse("{}extra"));
    }

    @Test
    void rejectsNonObjectWhenObjectExpected() {
        assertThrows(IllegalArgumentException.class, () -> JsonCodec.parseObject("[1,2]"));
    }

    @Test
    void parsesNegativeAndExponentNumbers() {
        assertEquals(new BigDecimal("-1.5E+3"), JsonCodec.parse("-1.5e3"));
    }
}
