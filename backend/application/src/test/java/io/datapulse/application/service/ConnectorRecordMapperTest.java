package io.datapulse.application.service;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.math.BigDecimal;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class ConnectorRecordMapperTest {

    private final ConnectorRecordMapper mapper = new ConnectorRecordMapper();

    @Test
    void mapsColumnsAndExternalId() {
        var mappings = List.of(
                Map.of("sourceColumn", "id", "targetAttribute", "__externalId__", "transform", "trim"),
                Map.of("sourceColumn", "name", "targetAttribute", "legalName", "transform", "upper"),
                Map.of("sourceColumn", "inn", "targetAttribute", "taxId", "transform", "number"),
                Map.of("sourceColumn", "old", "ignore", true)
        );
        var row = Map.<String, Object>of(
                "id", " 42 ",
                "name", "  ООО Пример ",
                "inn", "7707083893",
                "old", "ignored"
        );
        var mapped = mapper.map(mappings, row);
        assertNull(mapped.error());
        assertEquals("42", mapped.externalId());
        assertEquals("ООО ПРИМЕР", mapped.payload().get("legalName"));
        assertEquals(new BigDecimal("7707083893"), mapped.payload().get("taxId"));
    }

    @Test
    void rejectsEmptyExternalId() {
        var mappings = List.of(Map.of("sourceColumn", "id", "targetAttribute", "__externalId__"));
        var mapped = mapper.map(mappings, Map.of("id", " "));
        assertTrue(mapped.error() != null && mapped.error().contains("external id"));
    }

    @Test
    void appliesDefaultForBlankValue() {
        var mappings = List.of(
                Map.of("sourceColumn", "id", "targetAttribute", "__externalId__"),
                Map.of("sourceColumn", "name", "targetAttribute", "legalName", "transform", "default",
                        "params", Map.of("default", "НЕИЗВЕСТНО"))
        );
        var mapped = mapper.map(mappings, Map.of("id", "1", "name", " "));
        assertEquals("НЕИЗВЕСТНО", mapped.payload().get("legalName"));
    }
}
