package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.Optional;
import java.util.UUID;

public interface IngestionReadPort {

    Optional<BatchView> batch(TenantId tenantId, UUID batchId);

    // Server-authoritative count of source records actually accepted into a batch (never trusts a
    // client-supplied count). Used to close the batch with consistent accepted/rejected totals.
    long acceptedRecordCount(TenantId tenantId, UUID batchId);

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
