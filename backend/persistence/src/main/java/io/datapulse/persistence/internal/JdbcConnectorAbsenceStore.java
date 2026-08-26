package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ConnectorAbsenceStore;
import java.util.List;
import java.util.UUID;

public final class JdbcConnectorAbsenceStore implements ConnectorAbsenceStore {

    private final Db workerDb;

    public JdbcConnectorAbsenceStore(Db workerDb) {
        this.workerDb = workerDb;
    }

    @Override
    public int syncSnapshotSeen(TenantId tenantId, String actor, UUID sourceObjectId, UUID runId,
                                List<String> externalIds) {
        return workerDb.inTransaction(null, connection -> {
            var sql = "SELECT mdm_api.sync_connector_snapshot_seen(?, ?, ?, ?, ?)";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setString(2, actor);
                statement.setObject(3, sourceObjectId);
                statement.setObject(4, runId);
                statement.setArray(5, connection.createArrayOf("text", externalIds.toArray(String[]::new)));
                try (var resultSet = statement.executeQuery()) {
                    resultSet.next();
                    return resultSet.getInt(1);
                }
            }
        });
    }
}
