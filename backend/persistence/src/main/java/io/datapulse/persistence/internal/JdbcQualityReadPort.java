package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.QualityReadPort;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public final class JdbcQualityReadPort implements QualityReadPort {

    private final Db db;

    public JdbcQualityReadPort(Db db) {
        this.db = db;
    }

    @Override
    public List<IssueView> issues(TenantId tenantId, UUID masterEntityId, Optional<String> status) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, master_entity_id, rule_id, attribute_path, severity, message, actual_value, status, assigned_to, resolved_by, resolution_reason, created_at, resolved_at"
                    + " FROM mdm_data.validation_issue WHERE master_entity_id = ?"
                    + (status.isPresent() ? " AND status = ?" : "")
                    + " ORDER BY created_at DESC";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, masterEntityId);
                if (status.isPresent()) statement.setString(2, status.get());
                try (var resultSet = statement.executeQuery()) {
                    var issues = new ArrayList<IssueView>();
                    while (resultSet.next()) {
                        var actualValueText = resultSet.getString("actual_value");
                        var resolvedAt = resultSet.getObject("resolved_at", OffsetDateTime.class);
                        issues.add(new IssueView(
                                resultSet.getObject("id", UUID.class),
                                resultSet.getObject("master_entity_id", UUID.class),
                                resultSet.getString("rule_id"),
                                resultSet.getString("attribute_path"),
                                resultSet.getString("severity"),
                                resultSet.getString("message"),
                                actualValueText == null ? null : JsonCodec.parse(actualValueText),
                                resultSet.getString("status"),
                                resultSet.getString("assigned_to"),
                                resultSet.getString("resolved_by"),
                                resultSet.getString("resolution_reason"),
                                resultSet.getObject("created_at", OffsetDateTime.class).toInstant(),
                                resolvedAt == null ? null : resolvedAt.toInstant()
                        ));
                    }
                    return issues;
                }
            }
        });
    }

    @Override
    public Optional<java.time.Instant> lastQualityEvaluationAt(TenantId tenantId, UUID masterEntityId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT max(occurred_at) AS evaluated_at FROM mdm_audit.audit_event"
                    + " WHERE action = 'quality.reconciled' AND object_id = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, masterEntityId);
                try (var resultSet = statement.executeQuery()) {
                    resultSet.next();
                    var value = resultSet.getObject("evaluated_at", OffsetDateTime.class);
                    return value == null ? Optional.<java.time.Instant>empty() : Optional.of(value.toInstant());
                }
            }
        });
    }

    @Override
    public boolean hasBlockingIssues(TenantId tenantId, UUID masterEntityId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT 1 FROM mdm_data.validation_issue WHERE master_entity_id = ?"
                    + " AND status IN ('open', 'acknowledged') AND severity IN ('error', 'critical') LIMIT 1";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, masterEntityId);
                try (var resultSet = statement.executeQuery()) {
                    return resultSet.next();
                }
            }
        });
    }
}
