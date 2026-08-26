package io.datapulse.connectors.api;

import java.util.List;
import java.util.Objects;
import java.util.UUID;

/**
 * One outbound JDBC-write batch into a consumer-owned local replica. The stable key is the
 * master entity id; the payload is the already-projected JSON object. The password is resolved
 * by the caller from a protected secret reference and never stored.
 */
public record JdbcWriteRequest(
        String jdbcUrl,
        String username,
        String password,
        String targetTable,
        List<Row> rows
) {
    public JdbcWriteRequest {
        Objects.requireNonNull(jdbcUrl, "jdbcUrl");
        Objects.requireNonNull(username, "username");
        Objects.requireNonNull(password, "password");
        Objects.requireNonNull(targetTable, "targetTable");
        Objects.requireNonNull(rows, "rows");
        if (jdbcUrl.isBlank() || username.isBlank() || password.isEmpty() || targetTable.isBlank() || rows.isEmpty()) {
            throw new IllegalArgumentException("jdbcUrl, username, password, targetTable and rows are required");
        }
        if (!targetTable.matches("[a-z_][a-z0-9_]*")) {
            throw new IllegalArgumentException("targetTable must be a simple unquoted SQL identifier");
        }
    }

    public record Row(UUID entityId, String payloadJson) {
        public Row {
            Objects.requireNonNull(entityId, "entityId");
            Objects.requireNonNull(payloadJson, "payloadJson");
            if (payloadJson.isBlank()) {
                throw new IllegalArgumentException("payloadJson is required");
            }
        }
    }
}
