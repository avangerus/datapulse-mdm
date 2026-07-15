package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

/**
 * Read side of Consumer Delivery. Every method is tenant-scoped by the row-level-security
 * GUC set in {@code db.inTransaction(tenantId, ...)}; the consumer-scoped methods additionally
 * bind results to a single verified consumer so one consumer can never read another's snapshots
 * within the same tenant.
 */
public interface DeliveryReadPort {

    Optional<ConsumerView> consumerByIdentity(TenantId tenantId, String iss, String sub);

    List<ConsumerView> listConsumers(TenantId tenantId);

    List<SubscriptionView> subscriptionsForConsumer(TenantId tenantId, UUID consumerId);

    Optional<SubscriptionView> subscriptionForConsumer(TenantId tenantId, UUID consumerId, UUID subscriptionId);

    Optional<SnapshotView> currentSnapshot(TenantId tenantId, UUID consumerId, UUID subscriptionId);

    Optional<SnapshotView> snapshot(TenantId tenantId, UUID consumerId, UUID snapshotId);

    List<PartView> parts(TenantId tenantId, UUID consumerId, UUID snapshotId);

    Optional<PartBytes> partBytes(TenantId tenantId, UUID consumerId, UUID snapshotId, int partNumber);

    /**
     * Delivery health for one subscription (P3-I3-S2). Tenant-scoped only (no consumer filter):
     * the caller (controller) enforces consumer ownership for a non-admin caller BEFORE calling
     * this, via {@link #subscriptionForConsumer}; a tenant-bound delivery-admin may look up any
     * subscription in its own tenant directly. Side-effect-free (a plain SELECT).
     */
    Optional<DeliveryStatusView> deliveryStatus(TenantId tenantId, UUID subscriptionId);

    /**
     * Masters quarantined from delivery (an unauthorized/legacy WITHDRAW is their true latest
     * decision) — wraps the existing V0026 {@code mdm_api.list_delivery_quarantine}, which asserts
     * the caller identity itself, so the actor must be passed and match the session GUC.
     * Side-effect-free.
     */
    List<QuarantineEntryView> listQuarantine(TenantId tenantId, String actorId);

    record ConsumerView(UUID consumerId, String iss, String sub, String displayName, boolean active) {
    }

    record SubscriptionView(
            UUID subscriptionId,
            UUID consumerId,
            String entityType,
            boolean active,
            int targetFreshnessSeconds,
            int projectionRevision,
            int contractRevision
    ) {
    }

    record SnapshotView(
            UUID snapshotId,
            UUID subscriptionId,
            String state,
            long generation,
            Instant cutAt,
            long itemCount,
            int partCount,
            long byteCount,
            String streamSha256,
            int projectionRevision,
            int contractRevision,
            String entityType,
            String mediaType,
            Instant finalizedAt
    ) {
    }

    record PartView(int partNumber, int itemCount, long byteCount, String sha256) {
    }

    record PartBytes(int partNumber, byte[] content, String sha256, long byteCount, String mediaType) {
    }

    /**
     * {@code state} is one of NEVER_INSTALLED / FRESH / STALE / FAILED. FRESH/STALE is derived
     * from {@code snapshotFinalizedAt} (the currently-installed snapshot's own cut/finalize time)
     * against {@code targetFreshnessSeconds}; FAILED overrides that headline whenever the MOST
     * RECENT acknowledgement of any kind is a FAILED one (a failure more recent than the last
     * successful install). {@code lastInstalledGeneration} is the highest snapshot generation ever
     * successfully acknowledged (never regressed by a later, lower-generation ack — see
     * V0028 {@code mdm_api.record_delivery_ack}), independent of {@code lastAckAt}.
     */
    record DeliveryStatusView(
            UUID subscriptionId,
            UUID consumerId,
            String entityType,
            int targetFreshnessSeconds,
            String state,
            UUID lastInstalledSnapshotId,
            Long lastInstalledGeneration,
            Instant lastInstalledAt,
            Instant snapshotFinalizedAt,
            Long ageSeconds,
            Instant lastAckAt,
            String lastErrorCode,
            String lastErrorMessage,
            Instant lastErrorAt
    ) {
    }

    record QuarantineEntryView(UUID masterEntityId, UUID publicationDecisionId, String decidedBy, Instant decidedAt) {
    }
}
