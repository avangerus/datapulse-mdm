package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.MasteringPolicyReadPort;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public final class JdbcMasteringPolicyReadPort implements MasteringPolicyReadPort {

    private final Db db;

    public JdbcMasteringPolicyReadPort(Db db) {
        this.db = db;
    }

    @Override
    public List<PolicyView> listPolicies(TenantId tenantId, String domain, String entityType) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, domain, entity_type, version, status, component_versions, reason,
                           created_by, approved_by, created_at, published_at
                      FROM mdm_control.mastering_policy
                     WHERE domain = ? AND entity_type = ?
                     ORDER BY version DESC
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setString(1, domain);
                statement.setString(2, entityType);
                try (var rs = statement.executeQuery()) {
                    var rows = new ArrayList<PolicyView>();
                    while (rs.next()) rows.add(readPolicy(rs));
                    return rows;
                }
            }
        });
    }

    @Override
    public Optional<PolicyView> policy(TenantId tenantId, UUID policyId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, domain, entity_type, version, status, component_versions, reason,
                           created_by, approved_by, created_at, published_at
                      FROM mdm_control.mastering_policy
                     WHERE id = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, policyId);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readPolicy(rs)) : Optional.<PolicyView>empty();
                }
            }
        });
    }

    @Override
    public Optional<Long> latestPublishedVersion(TenantId tenantId, String domain, String entityType) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT max(version)
                      FROM mdm_control.mastering_policy
                     WHERE domain = ? AND entity_type = ? AND status = 'published'
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setString(1, domain);
                statement.setString(2, entityType);
                try (var rs = statement.executeQuery()) {
                    rs.next();
                    var value = rs.getObject(1, Long.class);
                    return value == null ? Optional.<Long>empty() : Optional.of(value);
                }
            }
        });
    }

    private static PolicyView readPolicy(ResultSet rs) throws SQLException {
        var publishedAt = rs.getObject("published_at", OffsetDateTime.class);
        return new PolicyView(
                rs.getObject("id", UUID.class),
                rs.getString("domain"),
                rs.getString("entity_type"),
                rs.getLong("version"),
                rs.getString("status"),
                JsonCodec.parse(rs.getString("component_versions")),
                rs.getString("reason"),
                rs.getString("created_by"),
                rs.getString("approved_by"),
                rs.getObject("created_at", OffsetDateTime.class).toInstant(),
                publishedAt == null ? null : publishedAt.toInstant()
        );
    }
}
