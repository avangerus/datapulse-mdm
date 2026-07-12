package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.IngestionReadPort;
import java.time.OffsetDateTime;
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
}
