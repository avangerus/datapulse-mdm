package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ApprovalReadPort;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

public final class JdbcApprovalReadPort implements ApprovalReadPort {

    private final Db db;

    public JdbcApprovalReadPort(Db db) {
        this.db = db;
    }

    @Override
    public List<ApprovalView> approvals(TenantId tenantId, UUID masterEntityId, String event, long baseVersion) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, approved_by, approver_role, reason, approved_at FROM mdm_data.lifecycle_approval"
                    + " WHERE master_entity_id = ? AND event = ? AND base_version = ? ORDER BY approved_at";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, masterEntityId);
                statement.setString(2, event);
                statement.setLong(3, baseVersion);
                try (var resultSet = statement.executeQuery()) {
                    var approvals = new ArrayList<ApprovalView>();
                    while (resultSet.next()) {
                        approvals.add(new ApprovalView(
                                resultSet.getObject("id", UUID.class),
                                resultSet.getString("approved_by"),
                                resultSet.getString("approver_role"),
                                resultSet.getString("reason"),
                                resultSet.getObject("approved_at", OffsetDateTime.class).toInstant()
                        ));
                    }
                    return approvals;
                }
            }
        });
    }
}
