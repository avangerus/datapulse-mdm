package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.Optional;
import java.util.UUID;

public interface IngestionReadPort {

    Optional<BatchView> batch(TenantId tenantId, UUID batchId);

    // Server-authoritative counts of records actually accepted (persisted source-record versions) and
    // rejected (persisted rejections) for a batch. Never trusts a client-supplied count; the batch is
    // closed with submitted = accepted + rejected computed here.
    long acceptedRecordCount(TenantId tenantId, UUID batchId);

    long rejectedRecordCount(TenantId tenantId, UUID batchId);

    record BatchView(
            UUID batchId,
            String sourceSystem,
            String status,
            long submittedCount,
            long acceptedCount,
            long rejectedCount,
            Instant createdAt,
            Instant closedAt
    ) {
    }
}
