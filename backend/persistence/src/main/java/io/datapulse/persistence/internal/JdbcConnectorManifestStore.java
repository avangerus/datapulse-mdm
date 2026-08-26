package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ConnectorManifestStore;
import java.util.List;
import java.util.UUID;

public final class JdbcConnectorManifestStore implements ConnectorManifestStore {

    private final Db workerDb;

    public JdbcConnectorManifestStore(Db workerDb) {
        this.workerDb = workerDb;
    }

    @Override
    public void record(TenantId tenantId, String actor, UUID sourceObjectId, UUID runId,
                       List<String> externalIds, String reason) {
        workerDb.inTransaction(null, connection -> {
            var sql = "SELECT mdm_api.record_connector_slice_manifest(?, ?, ?, ?, ?::jsonb, ?)";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setString(2, actor);
                statement.setObject(3, sourceObjectId);
                statement.setObject(4, runId);
                statement.setString(5, JsonCodec.write(externalIds));
                statement.setString(6, reason);
                try (var resultSet = statement.executeQuery()) {
                    resultSet.next();
                }
            }
            return null;
        });
    }
}
