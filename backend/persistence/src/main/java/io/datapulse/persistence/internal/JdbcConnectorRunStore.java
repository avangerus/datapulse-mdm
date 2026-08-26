package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ConnectorRunStore;
import java.util.UUID;

public final class JdbcConnectorRunStore implements ConnectorRunStore {

    private final Db workerDb;

    public JdbcConnectorRunStore(Db workerDb) {
        this.workerDb = workerDb;
    }

    @Override
    public void record(TenantId tenantId, UUID sourceObjectId, String eventType, UUID batchId,
                       String errorCode, String errorMessage, String actor, String reason) {
        workerDb.inTransaction(null, connection -> {
            var sql = """
                    SELECT mdm_api.record_connector_run(?, ?, ?, ?, ?, ?, ?, ?)
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setString(2, actor);
                statement.setObject(3, sourceObjectId);
                statement.setString(4, eventType);
                statement.setObject(5, batchId);
                statement.setString(6, errorCode);
                statement.setString(7, errorMessage);
                statement.setString(8, reason);
                try (var resultSet = statement.executeQuery()) {
                    resultSet.next();
                }
            }
            return null;
        });
    }
}
