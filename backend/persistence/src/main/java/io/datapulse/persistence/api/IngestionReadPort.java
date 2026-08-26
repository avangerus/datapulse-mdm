package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

public interface IngestionReadPort {

    Optional<BatchView> batch(TenantId tenantId, UUID batchId);

    // Server-authoritative counts of records actually accepted (persisted source-record versions) and
    // rejected (persisted rejections) for a batch. Never trusts a client-supplied count; the batch is
    // closed with submitted = accepted + rejected computed here.
    long acceptedRecordCount(TenantId tenantId, UUID batchId);

    long rejectedRecordCount(TenantId tenantId, UUID batchId);

    /**
     * Latest accepted source-version checksum for one (source system, entity type, external id).
     * The application uses this to implement the content-delta rule: an unchanged row does not
     * create a new immutable version.
     */
    Optional<SourceVersionSnapshot> latestSourceVersion(TenantId tenantId, String sourceSystem, String sourceEntityType, String externalId);

    /** One round-trip for a whole chunk (N+1 remediation, audit B5). */
    Map<String, SourceVersionSnapshot> latestSourceVersions(
            TenantId tenantId, String sourceSystem, String sourceEntityType, Collection<String> externalIds);

    record SourceVersionSnapshot(UUID sourceRecordId, String checksum, Instant receivedAt) {
    }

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
