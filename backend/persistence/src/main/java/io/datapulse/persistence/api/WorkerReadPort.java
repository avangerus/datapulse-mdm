package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

public interface WorkerReadPort {

    Optional<SourceVersionRow> latestSourceVersion(TenantId tenantId, UUID sourceRecordId);

    Optional<SourceVersionRow> sourceVersionById(TenantId tenantId, UUID sourceRecordVersionId);

    List<CandidateRow> candidatesByEqualities(TenantId tenantId, String entityType, Map<String, String> equalities, UUID excludeSourceRecordId, int limit);

    Optional<UUID> masterOf(TenantId tenantId, UUID sourceRecordId);

    List<MemberRow> activeMembers(TenantId tenantId, UUID masterEntityId);

    List<LinkPair> cannotLinks(TenantId tenantId, UUID sourceRecordId);

    Optional<Long> latestGoldenVersion(TenantId tenantId, UUID masterEntityId);

    record SourceVersionRow(
            UUID sourceRecordVersionId,
            UUID sourceRecordId,
            String sourceSystem,
            String canonicalEntityType,
            long version,
            long schemaVersion,
            Instant receivedAt,
            Map<String, Object> originalPayload,
            Map<String, Object> normalizedPayload
    ) {
    }

    record CandidateRow(
            UUID sourceRecordId,
            UUID sourceRecordVersionId,
            String sourceSystem,
            Map<String, Object> normalizedPayload
    ) {
    }

    record MemberRow(
            UUID sourceRecordId,
            UUID sourceRecordVersionId,
            String sourceSystem,
            Instant receivedAt,
            Map<String, Object> originalPayload,
            Map<String, Object> normalizedPayload
    ) {
    }

    record LinkPair(UUID leftSourceRecordId, UUID rightSourceRecordId) {
    }
}
