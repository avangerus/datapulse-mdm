package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.DeliveryReadPort;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public final class JdbcDeliveryReadPort implements DeliveryReadPort {

    private final Db db;

    public JdbcDeliveryReadPort(Db db) {
        this.db = db;
    }

    @Override
    public Optional<ConsumerView> consumerByIdentity(TenantId tenantId, String iss, String sub) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, iss, sub, display_name, active FROM mdm_delivery.delivery_consumer WHERE iss = ? AND sub = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setString(1, iss);
                statement.setString(2, sub);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readConsumer(rs)) : Optional.<ConsumerView>empty();
                }
            }
        });
    }

    @Override
    public List<ConsumerView> listConsumers(TenantId tenantId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, iss, sub, display_name, active FROM mdm_delivery.delivery_consumer ORDER BY created_at DESC";
            try (var statement = connection.prepareStatement(sql); var rs = statement.executeQuery()) {
                var rows = new ArrayList<ConsumerView>();
                while (rs.next()) rows.add(readConsumer(rs));
                return List.copyOf(rows);
            }
        });
    }

    @Override
    public List<SubscriptionView> subscriptionsForConsumer(TenantId tenantId, UUID consumerId) {
        return db.inTransaction(tenantId, connection -> {
            try (var statement = connection.prepareStatement(subscriptionSql("s.consumer_id = ?"))) {
                statement.setObject(1, consumerId);
                try (var rs = statement.executeQuery()) {
                    var rows = new ArrayList<SubscriptionView>();
                    while (rs.next()) rows.add(readSubscription(rs));
                    return List.copyOf(rows);
                }
            }
        });
    }

    @Override
    public Optional<SubscriptionView> subscriptionForConsumer(TenantId tenantId, UUID consumerId, UUID subscriptionId) {
        return db.inTransaction(tenantId, connection -> {
            try (var statement = connection.prepareStatement(subscriptionSql("s.consumer_id = ? AND s.id = ?"))) {
                statement.setObject(1, consumerId);
                statement.setObject(2, subscriptionId);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readSubscription(rs)) : Optional.<SubscriptionView>empty();
                }
            }
        });
    }

    @Override
    public Optional<SnapshotView> currentSnapshot(TenantId tenantId, UUID consumerId, UUID subscriptionId) {
        return db.inTransaction(tenantId, connection -> {
            // Monotonic current: a snapshot built on a newer projection revision always wins,
            // and generation breaks ties within a revision. The V0026 subscription serial lock
            // guarantees generation order never inverts projection order, so this can never
            // prefer an older projection revision that happened to get a later generation.
            var sql = snapshotSql("sn.subscription_id = ? AND s.consumer_id = ? AND sn.state = 'READY'")
                    + " ORDER BY sn.projection_revision DESC, sn.generation DESC LIMIT 1";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, subscriptionId);
                statement.setObject(2, consumerId);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readSnapshot(rs)) : Optional.<SnapshotView>empty();
                }
            }
        });
    }

    @Override
    public Optional<SnapshotView> snapshot(TenantId tenantId, UUID consumerId, UUID snapshotId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = snapshotSql("sn.id = ? AND s.consumer_id = ? AND sn.state = 'READY'");
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, snapshotId);
                statement.setObject(2, consumerId);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readSnapshot(rs)) : Optional.<SnapshotView>empty();
                }
            }
        });
    }

    @Override
    public List<PartView> parts(TenantId tenantId, UUID consumerId, UUID snapshotId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT p.part_number, p.item_count, p.byte_count, p.sha256
                      FROM mdm_delivery.delivery_snapshot_part p
                      JOIN mdm_delivery.delivery_snapshot sn ON sn.id = p.snapshot_id
                      JOIN mdm_delivery.delivery_subscription s ON s.id = sn.subscription_id
                      JOIN mdm_delivery.delivery_projection pj
                           ON pj.tenant_id = sn.tenant_id AND pj.id = sn.projection_id
                          AND pj.validated_model_version IS NOT NULL
                     WHERE p.snapshot_id = ? AND s.consumer_id = ? AND sn.state = 'READY'
                     ORDER BY p.part_number
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, snapshotId);
                statement.setObject(2, consumerId);
                try (var rs = statement.executeQuery()) {
                    var rows = new ArrayList<PartView>();
                    while (rs.next()) {
                        rows.add(new PartView(rs.getInt("part_number"), rs.getInt("item_count"), rs.getLong("byte_count"), rs.getString("sha256")));
                    }
                    return List.copyOf(rows);
                }
            }
        });
    }

    @Override
    public Optional<PartBytes> partBytes(TenantId tenantId, UUID consumerId, UUID snapshotId, int partNumber) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT p.part_number, p.item_count, p.byte_count, p.sha256, p.content, sn.media_type
                      FROM mdm_delivery.delivery_snapshot_part p
                      JOIN mdm_delivery.delivery_snapshot sn ON sn.id = p.snapshot_id
                      JOIN mdm_delivery.delivery_subscription s ON s.id = sn.subscription_id
                      JOIN mdm_delivery.delivery_projection pj
                           ON pj.tenant_id = sn.tenant_id AND pj.id = sn.projection_id
                          AND pj.validated_model_version IS NOT NULL
                     WHERE p.snapshot_id = ? AND p.part_number = ? AND s.consumer_id = ? AND sn.state = 'READY'
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, snapshotId);
                statement.setInt(2, partNumber);
                statement.setObject(3, consumerId);
                try (var rs = statement.executeQuery()) {
                    if (!rs.next()) return Optional.<PartBytes>empty();
                    return Optional.of(new PartBytes(
                            rs.getInt("part_number"),
                            rs.getBytes("content"),
                            rs.getString("sha256"),
                            rs.getLong("byte_count"),
                            rs.getString("media_type")));
                }
            }
        });
    }

    private static String subscriptionSql(String where) {
        return """
                SELECT s.id, s.consumer_id, s.entity_type, s.active, s.target_freshness_seconds,
                       coalesce(pr.revision, 1) AS projection_revision,
                       coalesce(pr.contract_revision, 1) AS contract_revision
                  FROM mdm_delivery.delivery_subscription s
                  LEFT JOIN LATERAL (
                        SELECT p.revision, p.contract_revision
                          FROM mdm_delivery.delivery_projection p
                         WHERE p.subscription_id = s.id
                         ORDER BY p.revision DESC LIMIT 1
                  ) pr ON true
                """ + "WHERE " + where + " ORDER BY s.created_at";
    }

    private static String snapshotSql(String where) {
        // Defence in depth over the RESTRICTIVE safe_projection RLS policies (V0026): a snapshot is
        // only visible when its projection carries immutable validation evidence
        // (validated_model_version IS NOT NULL — set only by the validation path), not merely a
        // non-NULL allowlist. Legacy/quarantined projections stay invisible to consumers even if
        // RLS were misconfigured.
        return """
                SELECT sn.id, sn.subscription_id, sn.state, sn.generation, sn.cut_at, sn.item_count,
                       sn.part_count, sn.byte_count, sn.stream_sha256, sn.projection_revision,
                       sn.contract_revision, sn.entity_type, sn.media_type, sn.finalized_at
                  FROM mdm_delivery.delivery_snapshot sn
                  JOIN mdm_delivery.delivery_subscription s ON s.id = sn.subscription_id
                  JOIN mdm_delivery.delivery_projection pj
                       ON pj.tenant_id = sn.tenant_id AND pj.id = sn.projection_id
                      AND pj.validated_model_version IS NOT NULL
                """ + "WHERE " + where;
    }

    private static ConsumerView readConsumer(ResultSet rs) throws SQLException {
        return new ConsumerView(
                rs.getObject("id", UUID.class),
                rs.getString("iss"),
                rs.getString("sub"),
                rs.getString("display_name"),
                rs.getBoolean("active"));
    }

    private static SubscriptionView readSubscription(ResultSet rs) throws SQLException {
        return new SubscriptionView(
                rs.getObject("id", UUID.class),
                rs.getObject("consumer_id", UUID.class),
                rs.getString("entity_type"),
                rs.getBoolean("active"),
                rs.getInt("target_freshness_seconds"),
                rs.getInt("projection_revision"),
                rs.getInt("contract_revision"));
    }

    private static SnapshotView readSnapshot(ResultSet rs) throws SQLException {
        var finalizedAt = rs.getObject("finalized_at", OffsetDateTime.class);
        return new SnapshotView(
                rs.getObject("id", UUID.class),
                rs.getObject("subscription_id", UUID.class),
                rs.getString("state"),
                rs.getLong("generation"),
                rs.getObject("cut_at", OffsetDateTime.class).toInstant(),
                rs.getLong("item_count"),
                rs.getInt("part_count"),
                rs.getLong("byte_count"),
                rs.getString("stream_sha256"),
                rs.getInt("projection_revision"),
                rs.getInt("contract_revision"),
                rs.getString("entity_type"),
                rs.getString("media_type"),
                finalizedAt == null ? null : finalizedAt.toInstant());
    }
}
