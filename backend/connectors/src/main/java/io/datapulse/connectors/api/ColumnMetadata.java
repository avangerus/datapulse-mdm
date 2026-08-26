package io.datapulse.connectors.api;

import java.util.Objects;

public record ColumnMetadata(String name, String jdbcType) {
    public ColumnMetadata {
        Objects.requireNonNull(name, "name");
        Objects.requireNonNull(jdbcType, "jdbcType");
        if (name.isBlank() || jdbcType.isBlank()) {
            throw new IllegalArgumentException("column name and jdbc type are required");
        }
    }
}
