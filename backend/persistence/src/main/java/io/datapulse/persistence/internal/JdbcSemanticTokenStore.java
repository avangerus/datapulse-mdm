package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.SemanticTokenStore;
import java.sql.Array;
import java.sql.Connection;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

public final class JdbcSemanticTokenStore implements SemanticTokenStore {

    private final Db db;

    public JdbcSemanticTokenStore(Db db) {
        this.db = db;
    }

    @Override
    public void replace(TenantId tenantId, UUID sourceRecordId, String modelVersion, List<String> tokens) {
        db.inTransaction(tenantId, connection -> {
            var sql = "SELECT mdm_api.replace_semantic_tokens(?, ?, ?, ?, ?)";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setString(2, "matching-worker");
                statement.setObject(3, sourceRecordId);
                statement.setString(4, modelVersion);
                statement.setArray(5, textArray(connection, tokens));
                try (var resultSet = statement.executeQuery()) {
                    resultSet.next();
                }
            }
            return null;
        });
    }

    @Override
    public List<UUID> candidates(TenantId tenantId, UUID sourceRecordId, String entityType,
                                 List<String> tokens, int limit) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT source_record_id FROM mdm_api.semantic_candidates(?, ?, ?, ?, ?)";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setObject(2, sourceRecordId);
                statement.setString(3, entityType);
                statement.setArray(4, textArray(connection, tokens));
                statement.setInt(5, limit);
                try (var resultSet = statement.executeQuery()) {
                    var result = new ArrayList<UUID>();
                    while (resultSet.next()) {
                        result.add(resultSet.getObject("source_record_id", UUID.class));
                    }
                    return List.copyOf(result);
                }
            }
        });
    }

    private static Array textArray(Connection connection, List<String> values) throws java.sql.SQLException {
        return connection.createArrayOf("text", values.toArray(new String[0]));
    }
}
