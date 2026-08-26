package io.datapulse.connectors.api;

import java.util.Map;
import java.util.Objects;

/**
 * One row from a source, keyed by the source's own column labels. Values are already converted to
 * JSON-safe types (String, BigDecimal, Boolean, null).
 */
public record PullRow(Map<String, Object> values) {
    public PullRow {
        Objects.requireNonNull(values, "values");
        values = Map.copyOf(values);
    }

    public Object value(String column) {
        return values.get(column);
    }
}
