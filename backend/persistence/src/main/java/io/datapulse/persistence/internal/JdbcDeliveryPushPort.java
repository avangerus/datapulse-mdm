package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.DeliveryPushPort;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public final class JdbcDeliveryPushPort implements DeliveryPushPort {

    private final Db workerDb;

    public JdbcDeliveryPushPort(Db workerDb) {
        this.workerDb = workerDb;
    }

    @Override
    public List<DuePush> listDue() {
        return workerDb.inTransaction(null, connection -> {
            var sql = "SELECT tenant_id, subscription_id, snapshot_id, generation, attempt_count "
                    + "FROM mdm_api.list_due_delivery_push()";
            try (var statement = connection.prepareStatement(sql); var resultSet = statement.executeQuery()) {
                var rows = new ArrayList<DuePush>();
                while (resultSet.next()) {
                    rows.add(new DuePush(
                            new TenantId(resultSet.getObject("tenant_id", UUID.class)),
                            resultSet.getObject("subscription_id", UUID.class),
                            resultSet.getObject("snapshot_id", UUID.class),
                            resultSet.getLong("generation"),
                            resultSet.getLong("attempt_count")
                    ));
                }
                return rows;
            }
        });
    }

    @Override
    public Optional<ChannelView> channel(TenantId tenantId, UUID subscriptionId) {
        return workerDb.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, subscription_id, channel_type, transport_config::text, format, active,
                           last_generation, last_status, last_error_code, last_error_message, last_pushed_at
                      FROM mdm_delivery.delivery_channel
                     WHERE subscription_id = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, subscriptionId);
                try (var resultSet = statement.executeQuery()) {
                    return resultSet.next() ? Optional.of(readChannel(resultSet)) : Optional.<ChannelView>empty();
                }
            }
        });
    }

    @Override
    public Optional<SnapshotPushView> readySnapshot(TenantId tenantId, UUID subscriptionId) {
        return workerDb.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, generation, item_count
                      FROM mdm_delivery.delivery_snapshot
                     WHERE subscription_id = ? AND state = 'READY'
                     ORDER BY generation DESC
                     LIMIT 1
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, subscriptionId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) {
                        return Optional.<SnapshotPushView>empty();
                    }
                    return Optional.of(new SnapshotPushView(
                            resultSet.getObject("id", UUID.class),
                            resultSet.getLong("generation"),
                            resultSet.getLong("item_count")
                    ));
                }
            }
        });
    }

    @Override
    public List<PushItem> items(TenantId tenantId, UUID snapshotId) {
        return workerDb.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT master_entity_id, golden_version, schema_version, published_at, projected_data::text
                      FROM mdm_delivery.delivery_snapshot_item
                     WHERE snapshot_id = ?
                     ORDER BY master_entity_id
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, snapshotId);
                try (var resultSet = statement.executeQuery()) {
                    var rows = new ArrayList<PushItem>();
                    while (resultSet.next()) {
                        rows.add(new PushItem(
                                resultSet.getObject("master_entity_id", UUID.class),
                                resultSet.getLong("golden_version"),
                                resultSet.getLong("schema_version"),
                                resultSet.getObject("published_at", OffsetDateTime.class).toInstant().toString(),
                                resultSet.getString("projected_data")
                        ));
                    }
                    return rows;
                }
            }
        });
    }

    @Override
    public void record(TenantId tenantId, UUID subscriptionId, UUID snapshotId, String status,
                       String errorCode, String errorMessage, Long bytesWritten, String actor, String reason) {
        workerDb.inTransaction(null, connection -> {
            var sql = """
                    SELECT mdm_api.record_delivery_push(?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setString(2, actor);
                statement.setObject(3, subscriptionId);
                statement.setObject(4, snapshotId);
                statement.setString(5, status);
                statement.setString(6, errorCode);
                statement.setString(7, errorMessage);
                statement.setObject(8, bytesWritten);
                statement.setString(9, reason);
                try (var resultSet = statement.executeQuery()) {
                    resultSet.next();
                }
            }
            return null;
        });
    }

    private static ChannelView readChannel(ResultSet resultSet) throws SQLException {
        var pushedAt = resultSet.getObject("last_pushed_at", OffsetDateTime.class);
        return new ChannelView(
                resultSet.getObject("id", UUID.class),
                resultSet.getObject("subscription_id", UUID.class),
                resultSet.getString("channel_type"),
                JsonCodec.parseObject(resultSet.getString("transport_config")),
                resultSet.getString("format"),
                resultSet.getBoolean("active"),
                resultSet.getObject("last_generation", Long.class),
                resultSet.getString("last_status"),
                resultSet.getString("last_error_code"),
                resultSet.getString("last_error_message"),
                pushedAt == null ? null : pushedAt.toInstant()
        );
    }
}
