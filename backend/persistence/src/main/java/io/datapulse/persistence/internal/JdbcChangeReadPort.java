package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ChangeReadPort;
import io.datapulse.persistence.api.Page;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

public final class JdbcChangeReadPort implements ChangeReadPort {

    private final Db db;

    public JdbcChangeReadPort(Db db) {
        this.db = db;
    }

    @Override
    public Page<ChangeRequestView> listChangeRequests(TenantId tenantId, Optional<UUID> entityId, Optional<String> status, int pageSize, int offset) {
        return db.inTransaction(tenantId, connection -> {
            var conditions = new ArrayList<String>();
            entityId.ifPresent(id -> conditions.add("cr.master_entity_id = ?"));
            status.ifPresent(value -> conditions.add("cr.status = ?"));
            var where = conditions.isEmpty() ? "" : "WHERE " + String.join(" AND ", conditions);
            var sql = "SELECT cr.id, cr.master_entity_id, me.entity_type, cr.status, cr.base_version, cr.reason, cr.requested_by, cr.created_at, cr.decided_by, cr.decided_at, cr.patch"
                    + " FROM mdm_data.change_request cr"
                    + " JOIN mdm_data.master_entity me ON me.tenant_id = cr.tenant_id AND me.id = cr.master_entity_id "
                    + where + " ORDER BY cr.created_at DESC LIMIT ? OFFSET ?";
            try (var statement = connection.prepareStatement(sql)) {
                var index = 1;
                if (entityId.isPresent()) statement.setObject(index++, entityId.get());
                if (status.isPresent()) statement.setString(index++, status.get());
                statement.setInt(index++, pageSize + 1);
                statement.setInt(index, offset);
                try (var resultSet = statement.executeQuery()) {
                    var rows = new ArrayList<ChangeRequestView>();
                    while (resultSet.next()) {
                        rows.add(readView(resultSet));
                    }
                    return paginate(rows, pageSize, offset);
                }
            }
        });
    }

    @Override
    public Optional<ChangeRequestView> changeRequest(TenantId tenantId, UUID changeRequestId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT cr.id, cr.master_entity_id, me.entity_type, cr.status, cr.base_version, cr.reason, cr.requested_by, cr.created_at, cr.decided_by, cr.decided_at, cr.patch"
                    + " FROM mdm_data.change_request cr"
                    + " JOIN mdm_data.master_entity me ON me.tenant_id = cr.tenant_id AND me.id = cr.master_entity_id"
                    + " WHERE cr.id = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, changeRequestId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<ChangeRequestView>empty();
                    return Optional.of(readView(resultSet));
                }
            }
        });
    }

    @SuppressWarnings("unchecked")
    private static ChangeRequestView readView(ResultSet resultSet) throws SQLException {
        var decidedAt = resultSet.getObject("decided_at", OffsetDateTime.class);
        var patch = (List<Object>) JsonCodec.parse(resultSet.getString("patch"));
        var changes = new ArrayList<Map<String, Object>>(patch.size());
        for (var entry : patch) {
            changes.add((Map<String, Object>) entry);
        }
        return new ChangeRequestView(
                resultSet.getObject("id", UUID.class),
                resultSet.getObject("master_entity_id", UUID.class),
                resultSet.getString("entity_type"),
                resultSet.getString("status"),
                resultSet.getLong("base_version"),
                resultSet.getString("reason"),
                resultSet.getString("requested_by"),
                resultSet.getObject("created_at", OffsetDateTime.class).toInstant(),
                resultSet.getString("decided_by"),
                decidedAt == null ? null : decidedAt.toInstant(),
                changes
        );
    }

    private static <T> Page<T> paginate(List<T> rows, int pageSize, int offset) {
        if (rows.size() > pageSize) {
            return new Page<>(rows.subList(0, pageSize), Optional.of(String.valueOf(offset + pageSize)));
        }
        return new Page<>(rows, Optional.empty());
    }
}
