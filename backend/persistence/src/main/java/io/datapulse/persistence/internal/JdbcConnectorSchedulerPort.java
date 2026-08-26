package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ConnectorSchedulerPort;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

public final class JdbcConnectorSchedulerPort implements ConnectorSchedulerPort {

    private final Db workerDb;

    public JdbcConnectorSchedulerPort(Db workerDb) {
        this.workerDb = workerDb;
    }

    @Override
    public List<DueConnectorSource> listDue() {
        return workerDb.inTransaction(null, connection -> {
            var sql = "SELECT tenant_id, source_system_id, source_object_id, source_system_code, "
                    + "target_entity_type, schedule_seconds FROM mdm_api.list_due_connector_sources()";
            try (var statement = connection.prepareStatement(sql); var resultSet = statement.executeQuery()) {
                var rows = new ArrayList<DueConnectorSource>();
                while (resultSet.next()) {
                    rows.add(new DueConnectorSource(
                            new TenantId(resultSet.getObject("tenant_id", UUID.class)),
                            resultSet.getObject("source_system_id", UUID.class),
                            resultSet.getObject("source_object_id", UUID.class),
                            resultSet.getString("source_system_code"),
                            resultSet.getString("target_entity_type"),
                            resultSet.getInt("schedule_seconds")
                    ));
                }
                return rows;
            }
        });
    }
}
