package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.DeliveryReadPort;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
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

    @Override
    public Optional<DeliveryStatusView> deliveryStatus(TenantId tenantId, UUID subscriptionId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT s.id, s.consumer_id, s.entity_type, s.target_freshness_seconds,
                           li.snapshot_id AS last_installed_snapshot_id,
                           li.snapshot_generation AS last_installed_generation,
                           li.acknowledged_at AS last_installed_at,
                           sn.finalized_at AS snapshot_finalized_at,
                           la.acknowledged_at AS last_ack_at,
                           la.outcome AS last_ack_outcome,
                           fe.error_code AS last_error_code,
                           fe.error_message AS last_error_message,
                           fe.acknowledged_at AS last_error_at
                      FROM mdm_delivery.delivery_subscription s
                      LEFT JOIN LATERAL (
                            SELECT a.snapshot_id, a.snapshot_generation, a.acknowledged_at
                              FROM mdm_delivery.delivery_ack a
                             WHERE a.subscription_id = s.id AND a.outcome = 'INSTALLED'
                             ORDER BY a.snapshot_generation DESC LIMIT 1
                      ) li ON true
                      LEFT JOIN mdm_delivery.delivery_snapshot sn ON sn.id = li.snapshot_id
                      LEFT JOIN LATERAL (
                            SELECT a.acknowledged_at, a.outcome
                              FROM mdm_delivery.delivery_ack a
                             WHERE a.subscription_id = s.id
                             ORDER BY a.acknowledged_at DESC LIMIT 1
                      ) la ON true
                      LEFT JOIN LATERAL (
                            SELECT a.error_code, a.error_message, a.acknowledged_at
                              FROM mdm_delivery.delivery_ack a
                             WHERE a.subscription_id = s.id AND a.outcome = 'FAILED'
                             ORDER BY a.acknowledged_at DESC LIMIT 1
                      ) fe ON true
                     WHERE s.id = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, subscriptionId);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readStatus(rs)) : Optional.<DeliveryStatusView>empty();
                }
            }
        });
    }

    @Override
    public List<QuarantineEntryView> listQuarantine(TenantId tenantId, String actorId) {
        return db.inTransaction(tenantId, actorId, connection -> {
            var sql = "SELECT master_entity_id, publication_decision_id, decided_by, decided_at"
                    + " FROM mdm_api.list_delivery_quarantine(?, ?)";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setString(2, actorId);
                try (var rs = statement.executeQuery()) {
                    var rows = new ArrayList<QuarantineEntryView>();
                    while (rs.next()) {
                        rows.add(new QuarantineEntryView(
                                rs.getObject("master_entity_id", UUID.class),
                                rs.getObject("publication_decision_id", UUID.class),
                                rs.getString("decided_by"),
                                rs.getObject("decided_at", OffsetDateTime.class).toInstant()));
                    }
                    return List.copyOf(rows);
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

    // never-installed / fresh / stale / failed. FAILED overrides the freshness headline whenever
    // the MOST RECENT ack of any kind (la) is a FAILED one; lastInstalledGeneration/At (li) is
    // instead the highest-generation INSTALLED ack ever recorded, which a later, lower-generation
    // ack (arriving out of order) can never regress — see V0028 record_delivery_ack.
    private static DeliveryStatusView readStatus(ResultSet rs) throws SQLException {
        var subscriptionId = rs.getObject("id", UUID.class);
        var consumerId = rs.getObject("consumer_id", UUID.class);
        var entityType = rs.getString("entity_type");
        var targetFreshnessSeconds = rs.getInt("target_freshness_seconds");
        var lastInstalledSnapshotId = rs.getObject("last_installed_snapshot_id", UUID.class);
        var lastInstalledGenerationRaw = rs.getObject("last_installed_generation");
        Long lastInstalledGeneration = lastInstalledGenerationRaw == null
                ? null : ((Number) lastInstalledGenerationRaw).longValue();
        var lastInstalledAt = toInstant(rs, "last_installed_at");
        var snapshotFinalizedAt = toInstant(rs, "snapshot_finalized_at");
        var lastAckAt = toInstant(rs, "last_ack_at");
        var lastAckOutcome = rs.getString("last_ack_outcome");
        var lastErrorCode = rs.getString("last_error_code");
        var lastErrorMessage = rs.getString("last_error_message");
        var lastErrorAt = toInstant(rs, "last_error_at");

        String state;
        Long ageSeconds = null;
        if (lastInstalledSnapshotId == null) {
            state = "NEVER_INSTALLED";
        } else if ("FAILED".equals(lastAckOutcome)) {
            state = "FAILED";
        } else {
            ageSeconds = Duration.between(snapshotFinalizedAt, Instant.now()).getSeconds();
            state = ageSeconds <= targetFreshnessSeconds ? "FRESH" : "STALE";
        }
        return new DeliveryStatusView(subscriptionId, consumerId, entityType, targetFreshnessSeconds, state,
                lastInstalledSnapshotId, lastInstalledGeneration, lastInstalledAt, snapshotFinalizedAt, ageSeconds,
                lastAckAt, lastErrorCode, lastErrorMessage, lastErrorAt);
    }

    private static Instant toInstant(ResultSet rs, String column) throws SQLException {
        var value = rs.getObject(column, OffsetDateTime.class);
        return value == null ? null : value.toInstant();
    }
}
