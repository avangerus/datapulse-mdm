package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.OverrideReadPort;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

public final class JdbcOverrideReadPort implements OverrideReadPort {

    private final Db db;
    private final Db workerDb;

    public JdbcOverrideReadPort(Db db, Db workerDb) {
        this.db = db;
        this.workerDb = workerDb;
    }

    @Override
    public int expireOverdueOverrides(int limit) {
        // Global, cross-tenant maintenance runs under the least-privilege app_worker pool;
        // app_runtime is REVOKEd from expire_manual_overrides in V0014.
        return workerDb.inTransaction(null, connection -> {
            try (var statement = connection.prepareStatement("SELECT mdm_api.expire_manual_overrides(?)")) {
                statement.setInt(1, limit);
                try (var resultSet = statement.executeQuery()) {
                    resultSet.next();
                    return resultSet.getInt(1);
                }
            }
        });
    }

    @Override
    public List<OverrideView> activeOverrides(TenantId tenantId, UUID masterEntityId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, master_entity_id, attribute_path, value, locked_by, reason, locked_at, valid_until"
                    + " FROM mdm_data.manual_override"
                    + " WHERE master_entity_id = ? AND superseded_at IS NULL"
                    + " AND (valid_until IS NULL OR valid_until > clock_timestamp())"
                    + " ORDER BY attribute_path";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, masterEntityId);
                try (var resultSet = statement.executeQuery()) {
                    var overrides = new ArrayList<OverrideView>();
                    while (resultSet.next()) {
                        var validUntil = resultSet.getObject("valid_until", OffsetDateTime.class);
                        overrides.add(new OverrideView(
                                resultSet.getObject("id", UUID.class),
                                resultSet.getObject("master_entity_id", UUID.class),
                                resultSet.getString("attribute_path"),
                                JsonCodec.parse(resultSet.getString("value")),
                                resultSet.getString("locked_by"),
                                resultSet.getString("reason"),
                                resultSet.getObject("locked_at", OffsetDateTime.class).toInstant(),
                                validUntil == null ? null : validUntil.toInstant()
                        ));
                    }
                    return overrides;
                }
            }
        });
    }
}
