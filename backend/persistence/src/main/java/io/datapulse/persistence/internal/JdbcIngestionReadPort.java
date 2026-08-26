package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.IngestionReadPort;
import java.time.OffsetDateTime;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

public final class JdbcIngestionReadPort implements IngestionReadPort {

    private final Db db;

    public JdbcIngestionReadPort(Db db) {
        this.db = db;
    }

    @Override
    public long acceptedRecordCount(TenantId tenantId, UUID batchId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT count(*) FROM mdm_data.source_record_version WHERE batch_id = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, batchId);
                try (var resultSet = statement.executeQuery()) {
                    return resultSet.next() ? resultSet.getLong(1) : 0L;
                }
            }
        });
    }

    @Override
    public long rejectedRecordCount(TenantId tenantId, UUID batchId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT count(*) FROM mdm_data.source_record_rejection WHERE batch_id = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, batchId);
                try (var resultSet = statement.executeQuery()) {
                    return resultSet.next() ? resultSet.getLong(1) : 0L;
                }
            }
        });
    }

    @Override
    public Optional<BatchView> batch(TenantId tenantId, UUID batchId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT source_system, status, submitted_count, accepted_count, rejected_count, created_at, closed_at
                      FROM mdm_data.ingestion_batch
                     WHERE id = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, batchId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<BatchView>empty();
                    var closedAt = resultSet.getObject("closed_at", OffsetDateTime.class);
                    return Optional.of(new BatchView(
                            batchId,
                            resultSet.getString("source_system"),
                            resultSet.getString("status"),
                            resultSet.getLong("submitted_count"),
                            resultSet.getLong("accepted_count"),
                            resultSet.getLong("rejected_count"),
                            resultSet.getObject("created_at", OffsetDateTime.class).toInstant(),
                            closedAt == null ? null : closedAt.toInstant()
                    ));
                }
            }
        });
    }

    @Override
    public Optional<SourceVersionSnapshot> latestSourceVersion(
            TenantId tenantId, String sourceSystem, String sourceEntityType, String externalId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT v.source_record_id, v.checksum, v.received_at
                      FROM mdm_data.source_record_version v
                      JOIN mdm_data.source_record r
                        ON r.tenant_id = v.tenant_id AND r.id = v.source_record_id
                     WHERE r.tenant_id = ?
                       AND r.source_system = ?
                       AND r.source_entity_type = ?
                       AND r.external_id = ?
                     ORDER BY v.version DESC
                     LIMIT 1
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setString(2, sourceSystem);
                statement.setString(3, sourceEntityType);
                statement.setString(4, externalId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<SourceVersionSnapshot>empty();
                    return Optional.of(new SourceVersionSnapshot(
                            resultSet.getObject("source_record_id", UUID.class),
                            resultSet.getString("checksum"),
                            resultSet.getObject("received_at", OffsetDateTime.class).toInstant()
                    ));
                }
            }
        });
    }

    @Override
    public Map<String, SourceVersionSnapshot> latestSourceVersions(
            TenantId tenantId, String sourceSystem, String sourceEntityType, Collection<String> externalIds) {
        if (externalIds.isEmpty()) return Map.of();
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT DISTINCT ON (r.external_id) r.external_id, v.source_record_id, v.checksum, v.received_at
                      FROM mdm_data.source_record_version v
                      JOIN mdm_data.source_record r
                        ON r.tenant_id = v.tenant_id AND r.id = v.source_record_id
                     WHERE r.tenant_id = ?
                       AND r.source_system = ?
                       AND r.source_entity_type = ?
                       AND r.external_id = ANY(?)
                     ORDER BY r.external_id, v.version DESC
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setString(2, sourceSystem);
                statement.setString(3, sourceEntityType);
                statement.setArray(4, connection.createArrayOf("text", externalIds.toArray()));
                try (var resultSet = statement.executeQuery()) {
                    var rows = new LinkedHashMap<String, SourceVersionSnapshot>();
                    while (resultSet.next()) {
                        rows.put(
                                resultSet.getString("external_id"),
                                new SourceVersionSnapshot(
                                        resultSet.getObject("source_record_id", UUID.class),
                                        resultSet.getString("checksum"),
                                        resultSet.getObject("received_at", OffsetDateTime.class).toInstant()
                                )
                        );
                    }
                    return rows;
                }
            }
        });
    }
}
