package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

/**
 * Worker-side read/write port of the managed push delivery contour. The due-set is cross-tenant
 * (app_worker); channel/snapshot/item reads are tenant-scoped under RLS; the attempt journal is
 * written through the SECURITY DEFINER {@code record_delivery_push} (app_worker only).
 */
public interface DeliveryPushPort {

    List<DuePush> listDue();

    Optional<ChannelView> channel(TenantId tenantId, UUID subscriptionId);

    Optional<SnapshotPushView> readySnapshot(TenantId tenantId, UUID subscriptionId);

    List<PushItem> items(TenantId tenantId, UUID snapshotId);

    void record(TenantId tenantId, UUID subscriptionId, UUID snapshotId, String status,
                String errorCode, String errorMessage, Long bytesWritten, String actor, String reason);

    record DuePush(TenantId tenantId, UUID subscriptionId, UUID snapshotId, long generation, long attemptCount) {
    }

    record ChannelView(
            UUID channelId,
            UUID subscriptionId,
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

    record SnapshotPushView(UUID snapshotId, long generation, long itemCount) {
    }

    record PushItem(
            UUID entityId,
            long goldenVersion,
            long schemaVersion,
            String publishedAt,
            String payloadJson
    ) {
    }
}
