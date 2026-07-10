package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.Optional;
import java.util.UUID;

public interface IngestionReadPort {

    Optional<BatchView> batch(TenantId tenantId, UUID batchId);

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
