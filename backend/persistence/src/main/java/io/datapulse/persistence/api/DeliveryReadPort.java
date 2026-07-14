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
}
