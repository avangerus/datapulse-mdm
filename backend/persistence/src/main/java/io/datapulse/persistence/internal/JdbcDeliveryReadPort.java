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
    private final Db workerDb;
    private final int cleanupChunkRows;
    private final int cleanupMaxChunksPerTick;

    public JdbcDeliveryReadPort(Db db, Db workerDb, int cleanupChunkRows, int cleanupMaxChunksPerTick) {
        this.db = db;
        this.workerDb = workerDb;
        this.cleanupChunkRows = cleanupChunkRows;
        this.cleanupMaxChunksPerTick = cleanupMaxChunksPerTick;
    }

    @Override
    public int reclaimEligibleSnapshots(int limit) {
        // Bounded, SNAP-friendly retention garbage collection (P3-I3-S3c). Two worker-driven loops, each
        // iteration its OWN transaction on the least-privilege app_worker pool (app_runtime has no EXECUTE
        // on either function; V0034). Replaces the single reclaim_delivery_snapshots(limit) call, whose
        // one big transaction held the per-subscription SNAP advisory lock through the whole 100k-row
        // tombstone+bulk-delete (~1.47s, blocking a concurrent same-subscription build/ack):
        //
        //   (1) TRANSITION loop — up to `limit` calls to reclaim_one_delivery_snapshot(). Each tombstones
        //       exactly ONE lapsed generation under a units-of-ms SNAP hold (one-row UPDATE + one audit +
        //       one outbox; payload NOT deleted) and releases SNAP on COMMIT, so a build/ack waiting on the
        //       same subscription's SNAP passes between tombstones instead of behind one long hold. NULL
        //       (nothing eligible, or a concurrent janitor won the under-lock re-check) stops the loop.
        //
        //   (2) CLEANUP loop — runs EVERY tick, even when zero generations transitioned, for crash
        //       resumability: a tombstone committed by a prior tick whose payload delete never finished is
        //       discovered here and drained. Up to cleanupMaxChunksPerTick calls to
        //       cleanup_reclaimed_delivery_payload(cleanupChunkRows); each deletes a bounded chunk of a
        //       RECLAIMED tombstone's residual payload with NO advisory lock (never touches SNAP), so it
        //       can neither block nor be blocked by a build/ack/reclaim. 0 (nothing dirty left) stops it.
        //
        // Returns the number of generations tombstoned this tick — the value PipelineWorker logs; the
        // background cleanup is not a "reclaim" count.
        int reclaimed = 0;
        for (var i = 0; i < limit; i++) {
            var reclaimedId = workerDb.inTransaction(null, connection -> {
                try (var statement = connection.prepareStatement("SELECT mdm_api.reclaim_one_delivery_snapshot()")) {
                    try (var resultSet = statement.executeQuery()) {
                        resultSet.next();
                        return resultSet.getObject(1, UUID.class);
                    }
                }
            });
            if (reclaimedId == null) {
                break;
            }
            reclaimed++;
        }
        for (var i = 0; i < cleanupMaxChunksPerTick; i++) {
            var deleted = workerDb.inTransaction(null, connection -> {
                try (var statement = connection.prepareStatement("SELECT mdm_api.cleanup_reclaimed_delivery_payload(?)")) {
                    statement.setInt(1, cleanupChunkRows);
                    try (var resultSet = statement.executeQuery()) {
                        resultSet.next();
                        return resultSet.getInt(1);
                    }
                }
            });
            if (deleted == 0) {
                break;
            }
        }
        return reclaimed;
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
    public List<AdminSubscriptionView> listAdminSubscriptions(TenantId tenantId) {
        return db.inTransaction(tenantId, connection -> {
            try (var statement = connection.prepareStatement(adminSubscriptionSql()); var rs = statement.executeQuery()) {
                var rows = new ArrayList<AdminSubscriptionView>();
                while (rs.next()) rows.add(readAdminSubscription(rs));
                return List.copyOf(rows);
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
            // Single source of "current": the read and the retention janitor (V0031) share ONE
            // canonical definition — mdm_delivery.current_snapshot_id, the highest-ranked READY
            // snapshot over a validated projection by (projection_revision DESC, generation DESC).
            // Resolving current here through that function (instead of re-expressing the ORDER BY
            // in SQL) guarantees the janitor can never protect a different snapshot than the one a
            // consumer reads. Ownership (consumer_id) and validated-projection visibility are still
            // enforced by snapshotSql, so a foreign/quarantined result is filtered out.
            var sql = snapshotSql("sn.id = mdm_delivery.current_snapshot_id(?, ?) AND s.consumer_id = ? AND sn.state = 'READY'");
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setObject(2, subscriptionId);
                statement.setObject(3, consumerId);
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
    public boolean isReclaimedForConsumer(TenantId tenantId, UUID consumerId, UUID snapshotId) {
        return db.inTransaction(tenantId, connection -> {
            // Same ownership predicate as snapshot() (s.consumer_id = ?), but selecting the
            // RECLAIMED tombstone the READY-only reads skip. A foreign tenant is filtered by RLS
            // and a foreign consumer by the predicate, so neither can distinguish "reclaimed"
            // from "never existed" — only the exact owner sees the 410 signal.
            var sql = """
                    SELECT 1
                      FROM mdm_delivery.delivery_snapshot sn
                      JOIN mdm_delivery.delivery_subscription s ON s.id = sn.subscription_id
                     WHERE sn.id = ? AND s.consumer_id = ? AND sn.state = 'RECLAIMED'
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, snapshotId);
                statement.setObject(2, consumerId);
                try (var rs = statement.executeQuery()) {
                    return rs.next();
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
            // Generation-aware status. Two independent laterals:
            //   li  = the highest-generation INSTALLED ack (last successful install; never regresses).
            //   eff = the EFFECTIVE ack = the highest snapshot_generation over ALL acks, ties broken
            //         deterministically by acknowledged_at then a stable id tie-breaker. The headline
            //         state and the surfaced error BOTH derive from eff, so they always refer to the
            //         SAME effective generation: a late FAILED of an OLDER generation cannot flip a
            //         newer INSTALLED to FAILED, and a later INSTALLED of the same-or-newer generation
            //         clears a prior FAILED. la = most recent ack by wall clock (informational
            //         "last contact" only; it does NOT drive state).
            //
            //   DELIVERABILITY (P3-I3-S3a-C2): every ack lateral joins its snapshot AND requires the
            //   snapshot's projection to carry validation evidence (validated_model_version IS NOT
            //   NULL) — the SAME immutable visibility invariant manifest/parts enforce. A pre-existing
            //   unsafe legacy ack (of a hidden/quarantined snapshot the consumer can never read) is
            //   thus excluded from installed/effective/last-contact status: it never counts as an
            //   install, and li.finalized_at (the freshness source) comes from that same validated-
            //   visible snapshot, so it can never be NULL for an included INSTALLED ack (no NPE/500).
            //   If a subscription has ONLY unsafe legacy acks, every lateral is empty -> NEVER_INSTALLED.
            //   A validated RECLAIMED tombstone stays visible (RLS filters by evidence, not state) so a
            //   late tombstone ack still yields FRESH/STALE from the retained finalized_at.
            var sql = """
                    SELECT s.id, s.consumer_id, s.entity_type, s.target_freshness_seconds,
                           li.snapshot_id AS last_installed_snapshot_id,
                           li.snapshot_generation AS last_installed_generation,
                           li.acknowledged_at AS last_installed_at,
                           li.finalized_at AS snapshot_finalized_at,
                           la.acknowledged_at AS last_ack_at,
                           eff.outcome AS effective_outcome,
                           eff.snapshot_generation AS effective_generation,
                           eff.error_code AS last_error_code,
                           eff.error_message AS last_error_message,
                           eff.acknowledged_at AS last_error_at
                      FROM mdm_delivery.delivery_subscription s
                      LEFT JOIN LATERAL (
                            SELECT a.snapshot_id, a.snapshot_generation, a.acknowledged_at, sn.finalized_at
                              FROM mdm_delivery.delivery_ack a
                              JOIN mdm_delivery.delivery_snapshot sn ON sn.tenant_id = a.tenant_id AND sn.id = a.snapshot_id
                              JOIN mdm_delivery.delivery_projection pj
                                   ON pj.tenant_id = sn.tenant_id AND pj.id = sn.projection_id
                                  AND pj.validated_model_version IS NOT NULL
                             WHERE a.subscription_id = s.id AND a.outcome = 'INSTALLED'
                             ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1
                      ) li ON true
                      LEFT JOIN LATERAL (
                            SELECT a.outcome, a.snapshot_generation, a.error_code, a.error_message, a.acknowledged_at
                              FROM mdm_delivery.delivery_ack a
                              JOIN mdm_delivery.delivery_snapshot sn ON sn.tenant_id = a.tenant_id AND sn.id = a.snapshot_id
                              JOIN mdm_delivery.delivery_projection pj
                                   ON pj.tenant_id = sn.tenant_id AND pj.id = sn.projection_id
                                  AND pj.validated_model_version IS NOT NULL
                             WHERE a.subscription_id = s.id
                             ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1
                      ) eff ON true
                      LEFT JOIN LATERAL (
                            SELECT a.acknowledged_at
                              FROM mdm_delivery.delivery_ack a
                              JOIN mdm_delivery.delivery_snapshot sn ON sn.tenant_id = a.tenant_id AND sn.id = a.snapshot_id
                              JOIN mdm_delivery.delivery_projection pj
                                   ON pj.tenant_id = sn.tenant_id AND pj.id = sn.projection_id
                                  AND pj.validated_model_version IS NOT NULL
                             WHERE a.subscription_id = s.id
                             ORDER BY a.acknowledged_at DESC, a.id DESC LIMIT 1
                      ) la ON true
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
    public Optional<DeliveryReadPort.ChannelView> deliveryChannel(TenantId tenantId, UUID subscriptionId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, channel_type, transport_config::text, format, active,
                           last_generation, last_status, last_error_code, last_error_message, last_pushed_at
                      FROM mdm_delivery.delivery_channel
                     WHERE subscription_id = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, subscriptionId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) {
                        return Optional.<DeliveryReadPort.ChannelView>empty();
                    }
                    var pushedAt = resultSet.getObject("last_pushed_at", OffsetDateTime.class);
                    return Optional.of(new DeliveryReadPort.ChannelView(
                            resultSet.getObject("id", UUID.class),
                            resultSet.getString("channel_type"),
                            JsonCodec.parseObject(resultSet.getString("transport_config")),
                            resultSet.getString("format"),
                            resultSet.getBoolean("active"),
                            resultSet.getObject("last_generation", Long.class),
                            resultSet.getString("last_status"),
                            resultSet.getString("last_error_code"),
                            resultSet.getString("last_error_message"),
                            pushedAt == null ? null : pushedAt.toInstant()
                    ));
                }
            }
        });
    }

    @Override
    public List<DeliveryReadPort.PushAttemptView> pushAttempts(TenantId tenantId, UUID subscriptionId, int limit) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, snapshot_id, generation, status, error_code, error_message, bytes_written, pushed_at
                      FROM mdm_delivery.delivery_push_attempt
                     WHERE subscription_id = ?
                     ORDER BY pushed_at DESC, id DESC
                     LIMIT ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, subscriptionId);
                statement.setInt(2, limit);
                try (var resultSet = statement.executeQuery()) {
                    var rows = new ArrayList<DeliveryReadPort.PushAttemptView>();
                    while (resultSet.next()) {
                        rows.add(new DeliveryReadPort.PushAttemptView(
                                resultSet.getObject("id", UUID.class),
                                resultSet.getObject("snapshot_id", UUID.class),
                                resultSet.getLong("generation"),
                                resultSet.getString("status"),
                                resultSet.getString("error_code"),
                                resultSet.getString("error_message"),
                                resultSet.getObject("bytes_written", Long.class),
                                resultSet.getObject("pushed_at", OffsetDateTime.class).toInstant()
                        ));
                    }
                    return rows;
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

    private static String adminSubscriptionSql() {
        return """
                SELECT s.id, s.consumer_id, s.entity_type, s.active, s.target_freshness_seconds,
                       pr.revision AS projection_revision,
                       pr.contract_revision AS contract_revision,
                       CASE
                         WHEN pr.id IS NULL THEN 'MISSING'
                         WHEN pr.validated_model_version IS NULL THEN 'QUARANTINED'
                         ELSE 'VALID'
                       END AS projection_state,
                       pr.field_allowlist
                  FROM mdm_delivery.delivery_subscription s
                  LEFT JOIN LATERAL (
                        SELECT p.id, p.revision, p.contract_revision, p.field_allowlist, p.validated_model_version
                          FROM mdm_delivery.delivery_projection p
                         WHERE p.subscription_id = s.id
                         ORDER BY p.revision DESC LIMIT 1
                  ) pr ON true
                 ORDER BY s.created_at
                """;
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
                       sn.contract_revision, sn.entity_type, sn.media_type, sn.finalized_at,
                       sn.retained_at_least_until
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

    static AdminSubscriptionView readAdminSubscription(ResultSet rs) throws SQLException {
        return new AdminSubscriptionView(
                rs.getObject("id", UUID.class),
                rs.getObject("consumer_id", UUID.class),
                rs.getString("entity_type"),
                rs.getBoolean("active"),
                rs.getInt("target_freshness_seconds"),
                rs.getObject("projection_revision", Integer.class),
                rs.getObject("contract_revision", Integer.class),
                rs.getString("projection_state"),
                readAllowlist(rs.getString("field_allowlist")));
    }

    static List<String> readAllowlist(String json) {
        if (json == null) return null;
        if (json.isBlank()) throw new IllegalStateException("delivery projection allowlist is blank");
        var parsed = JsonCodec.parse(json);
        if (!(parsed instanceof List<?> list)) throw new IllegalStateException("delivery projection allowlist is not an array");
        var result = new ArrayList<String>(list.size());
        for (var value : list) {
            if (!(value instanceof String path)) throw new IllegalStateException("delivery projection allowlist contains a non-string path");
            result.add(path);
        }
        return List.copyOf(result);
    }

    private static SnapshotView readSnapshot(ResultSet rs) throws SQLException {
        var finalizedAt = rs.getObject("finalized_at", OffsetDateTime.class);
        var retainedAtLeastUntil = rs.getObject("retained_at_least_until", OffsetDateTime.class);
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
                finalizedAt == null ? null : finalizedAt.toInstant(),
                retainedAtLeastUntil == null ? null : retainedAtLeastUntil.toInstant());
    }

    // Generation-aware state machine. state ALWAYS refers to the EFFECTIVE ack (eff = highest
    // snapshot_generation, ties by acknowledged_at then id): no ack -> NEVER_INSTALLED; an effective
    // FAILED -> FAILED; an effective INSTALLED -> FRESH/STALE by that snapshot's finalizedAt vs
    // target. A late FAILED of an OLDER generation stays history (eff is still the newer INSTALLED),
    // and a later INSTALLED of the same-or-newer generation clears a prior FAILED. lastError* is
    // surfaced ONLY when eff is FAILED, so state and lastError share ONE effective generation;
    // lastInstalledGeneration (li) is the highest INSTALLED generation and never regresses.
    private static DeliveryStatusView readStatus(ResultSet rs) throws SQLException {
        var subscriptionId = rs.getObject("id", UUID.class);
        var consumerId = rs.getObject("consumer_id", UUID.class);
        var entityType = rs.getString("entity_type");
        var targetFreshnessSeconds = rs.getInt("target_freshness_seconds");
        var lastInstalledSnapshotId = rs.getObject("last_installed_snapshot_id", UUID.class);
        Long lastInstalledGeneration = toLong(rs, "last_installed_generation");
        var lastInstalledAt = toInstant(rs, "last_installed_at");
        var snapshotFinalizedAt = toInstant(rs, "snapshot_finalized_at");
        var lastAckAt = toInstant(rs, "last_ack_at");
        var effectiveOutcome = rs.getString("effective_outcome");
        Long effectiveGeneration = toLong(rs, "effective_generation");

        String state;
        Long ageSeconds = null;
        String lastErrorCode = null;
        String lastErrorMessage = null;
        Long lastErrorGeneration = null;
        Instant lastErrorAt = null;
        if (effectiveOutcome == null) {
            // No acknowledgement of ANY DELIVERABLE-snapshot outcome has ever been recorded (an unsafe
            // legacy ack of a hidden/quarantined snapshot is excluded by the laterals above).
            state = "NEVER_INSTALLED";
        } else if ("INSTALLED".equals(effectiveOutcome) && snapshotFinalizedAt == null) {
            // Defensive (must be unreachable after the deliverability join): an effective INSTALLED ack
            // whose validated-visible snapshot yielded no finalized_at cannot have its freshness computed,
            // so treat it as not-installed rather than NPE into an HTTP 500. Fail safe, never fail loud-500.
            state = "NEVER_INSTALLED";
        } else if ("FAILED".equals(effectiveOutcome)) {
            // The effective (highest-generation) ack is a failure: headline FAILED, error bound to
            // that SAME effective generation.
            state = "FAILED";
            lastErrorCode = rs.getString("last_error_code");
            lastErrorMessage = rs.getString("last_error_message");
            lastErrorGeneration = effectiveGeneration;
            lastErrorAt = toInstant(rs, "last_error_at");
        } else {
            // The effective ack is a successful install (== the highest INSTALLED generation, li):
            // freshness from that snapshot's own finalizedAt; any prior FAILED is history, not active.
            ageSeconds = Duration.between(snapshotFinalizedAt, Instant.now()).getSeconds();
            state = ageSeconds <= targetFreshnessSeconds ? "FRESH" : "STALE";
        }
        return new DeliveryStatusView(subscriptionId, consumerId, entityType, targetFreshnessSeconds, state,
                lastInstalledSnapshotId, lastInstalledGeneration, lastInstalledAt, snapshotFinalizedAt, ageSeconds,
                lastAckAt, lastErrorCode, lastErrorMessage, lastErrorGeneration, lastErrorAt);
    }

    private static Long toLong(ResultSet rs, String column) throws SQLException {
        var raw = rs.getObject(column);
        return raw == null ? null : ((Number) raw).longValue();
    }

    private static Instant toInstant(ResultSet rs, String column) throws SQLException {
        var value = rs.getObject(column, OffsetDateTime.class);
        return value == null ? null : value.toInstant();
    }
}
