package io.datapulse.application.service;

import java.math.BigDecimal;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.stereotype.Component;

/**
 * Server-side application of an active mapping version to one raw connector row. This is the same
 * contract the browser wizard uses for CSV, applied to rows streamed by a pull transport: a source
 * column may map to the external id or to a target attribute, may be ignored, and may pass through
 * one of the small opinionated transforms.
 */
@Component
public class ConnectorRecordMapper {

    private static final String EXTERNAL_ID_TARGET = "__externalId__";
    private static final Set<String> TRANSFORMS =
            Set.of("none", "trim", "lower", "upper", "number", "phone", "email", "default");

    public record MappedRow(String externalId, Map<String, Object> payload, String error) {
    }

    public MappedRow map(Object mappings, Map<String, Object> row) {
        if (!(mappings instanceof List<?> rawList)) {
            return new MappedRow(null, null, "active mapping is not a list");
        }
        var payload = new HashMap<String, Object>();
        String externalId = null;
        for (var raw : rawList) {
            if (!(raw instanceof Map<?, ?> rawMap)) {
                return new MappedRow(null, null, "mapping row is not an object");
            }
            var map = castMap(rawMap);
            if (Boolean.TRUE.equals(map.get("ignore"))) {
                continue;
            }
            var sourceColumn = asText(map.get("sourceColumn"));
            var target = asText(map.get("targetAttribute"));
            if (sourceColumn == null || target == null || target.isBlank()) {
                continue;
            }
            var value = row.get(sourceColumn);
            var transform = asText(map.get("transform"));
            if (transform == null || !TRANSFORMS.contains(transform)) {
                transform = "none";
            }
            Object transformed;
            try {
                transformed = transform(value, transform, map.get("params"));
            } catch (IllegalArgumentException exception) {
                return new MappedRow(null, null, "column " + sourceColumn + ": " + exception.getMessage());
            }
            if (EXTERNAL_ID_TARGET.equals(target)) {
                if (transformed == null || String.valueOf(transformed).isBlank()) {
                    return new MappedRow(null, null, "external id column " + sourceColumn + " is empty");
                }
                externalId = String.valueOf(transformed);
            } else if (transformed != null) {
                payload.put(target, transformed);
            }
        }
        if (externalId == null) {
            return new MappedRow(null, null, "no source column is mapped to the external id");
        }
        return new MappedRow(externalId, payload, null);
    }

    private static Object transform(Object value, String transform, Object params) {
        if (value == null) {
            if ("default".equals(transform) && params instanceof Map<?, ?> map && map.get("default") != null) {
                return map.get("default");
            }
            return null;
        }
        var text = value instanceof String s ? s : String.valueOf(value);
        return switch (transform) {
            case "trim" -> text.trim();
            case "lower" -> text.trim().toLowerCase(java.util.Locale.ROOT);
            case "upper" -> text.trim().toUpperCase(java.util.Locale.ROOT);
            case "number" -> parseNumber(text);
            case "phone", "email" -> text.trim();
            case "default" -> {
                if (params instanceof Map<?, ?> map && map.get("default") != null && text.isBlank()) {
                    yield map.get("default");
                }
                yield text;
            }
            default -> value;
        };
    }

    private static Object parseNumber(String text) {
        var trimmed = text.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        try {
            return new BigDecimal(trimmed).stripTrailingZeros();
        } catch (NumberFormatException exception) {
            throw new IllegalArgumentException("value is not a number: " + trimmed, exception);
        }
    }

    private static String asText(Object value) {
        return value instanceof String text && !text.isBlank() ? text : null;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> castMap(Map<?, ?> map) {
        return (Map<String, Object>) map;
    }
}
