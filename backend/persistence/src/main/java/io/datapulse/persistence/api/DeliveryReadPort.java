package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Map;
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

    /** Tenant-scoped delivery-admin inventory, including the effective projection allowlist. */
    List<AdminSubscriptionView> listAdminSubscriptions(TenantId tenantId);

    Optional<SubscriptionView> subscriptionForConsumer(TenantId tenantId, UUID consumerId, UUID subscriptionId);

    Optional<SnapshotView> currentSnapshot(TenantId tenantId, UUID consumerId, UUID subscriptionId);

    Optional<SnapshotView> snapshot(TenantId tenantId, UUID consumerId, UUID snapshotId);

    /**
     * True iff a snapshot with this id exists, belongs to the caller's exact consumer
     * (same ownership predicate as {@link #snapshot}), and has been reclaimed (state
     * RECLAIMED). Used to answer a reclaimed snapshot to its OWNER with 410 Gone while a
     * foreign tenant/consumer keeps the existing 404 (no existence leak). Side-effect-free.
     */
    boolean isReclaimedForConsumer(TenantId tenantId, UUID consumerId, UUID snapshotId);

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
     * The operator-configured push channel of one subscription (nullable in status responses).
     * Tenant-scoped; side-effect-free.
     */
    Optional<ChannelView> deliveryChannel(TenantId tenantId, UUID subscriptionId);

    /**
     * Latest push attempts of one subscription (append-only journal), most recent first.
     */
    List<PushAttemptView> pushAttempts(TenantId tenantId, UUID subscriptionId, int limit);

    /**
     * Masters quarantined from delivery (an unauthorized/legacy WITHDRAW is their true latest
     * decision) — wraps the existing V0026 {@code mdm_api.list_delivery_quarantine}, which asserts
     * the caller identity itself, so the actor must be passed and match the session GUC.
     * Side-effect-free.
     */
    List<QuarantineEntryView> listQuarantine(TenantId tenantId, String actorId);

    /**
     * Bounded retention garbage collection (P3-I3-S3a): tombstones up to {@code limit} snapshot
     * generations that are past their published retention guarantee and not protected
     * (current, the N most recent previous generations, the latest-INSTALLED snapshot), deleting
     * only their derived item/part payload. Global and cross-tenant like
     * {@link OverrideReadPort#expireOverdueOverrides}: runs {@code mdm_api.reclaim_delivery_snapshots}
     * under the least-privilege app_worker pool (app_runtime has no EXECUTE on it). Returns the
     * number of generations reclaimed in this sweep.
     */
    int reclaimEligibleSnapshots(int limit);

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

    record AdminSubscriptionView(
            UUID subscriptionId,
            UUID consumerId,
            String entityType,
            boolean active,
            int targetFreshnessSeconds,
            Integer projectionRevision,
            Integer contractRevision,
            String projectionState,
            List<String> fieldAllowlist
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
            Instant finalizedAt,
            Instant retainedAtLeastUntil
    ) {
    }

    record PartView(int partNumber, int itemCount, long byteCount, String sha256) {
    }

    record PartBytes(int partNumber, byte[] content, String sha256, long byteCount, String mediaType) {
    }

    /**
     * {@code state} is one of NEVER_INSTALLED / FRESH / STALE / FAILED, and it always refers to the
     * EFFECTIVE acknowledgement: the ack with the highest {@code snapshot_generation} (ties broken
     * deterministically by {@code acknowledged_at} then a stable tie-breaker). No ack at all is
     * NEVER_INSTALLED; an effective FAILED ack is FAILED; an effective INSTALLED ack is FRESH/STALE,
     * derived from that snapshot's own {@code snapshotFinalizedAt} against {@code targetFreshnessSeconds}.
     * A FAILED ack of a generation LOWER than an already-installed higher generation is history only
     * and never moves the headline to FAILED; a later INSTALLED of the same-or-newer generation
     * clears the FAILED headline. {@code lastError*} (including {@code lastErrorGeneration}) is
     * populated ONLY when the effective ack is FAILED, so {@code state} and {@code lastError} always
     * refer to the SAME effective generation. {@code lastInstalledGeneration} is the highest
     * generation ever successfully INSTALLED and never regresses, independent of the headline.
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
            Long lastErrorGeneration,
            Instant lastErrorAt
    ) {
    }

    record ChannelView(
            UUID channelId,
            String channelType,
            Map<String, Object> transportConfig,
            String format,
            boolean active,
            Long lastGeneration,
            String lastStatus,
            String lastErrorCode,
            String lastErrorMessage,
            Instant lastPushedAt
    ) {
    }

    record PushAttemptView(
            UUID attemptId,
            UUID snapshotId,
            long generation,
            String status,
            String errorCode,
            String errorMessage,
            Long bytesWritten,
            Instant pushedAt
    ) {
    }

    record QuarantineEntryView(UUID masterEntityId, UUID publicationDecisionId, String decidedBy, Instant decidedAt) {
    }
}
