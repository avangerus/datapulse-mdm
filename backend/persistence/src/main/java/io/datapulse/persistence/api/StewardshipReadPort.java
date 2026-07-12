package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

public interface StewardshipReadPort {

    Page<MatchCaseSummary> listMatchCases(TenantId tenantId, MatchCaseFilter filter, int pageSize, int offset);

    Optional<MatchCaseDetail> matchCase(TenantId tenantId, UUID matchCaseId);

    record MatchCaseFilter(
            Optional<String> entityType,
            Optional<UUID> entityId,
            Optional<String> status,
            Optional<BigDecimal> minScore
    ) {
    }

    record MatchCaseSummary(
            UUID matchCaseId,
            String entityType,
            String status,
            String decision,
            BigDecimal score,
            Instant createdAt,
            Instant resolvedAt,
            String resolvedBy
    ) {
    }

    record MatchCaseDetail(
            MatchCaseSummary summary,
            RecordPreview left,
            RecordPreview right,
            List<Map<String, Object>> explanations
    ) {
    }

    record RecordPreview(
            UUID sourceRecordId,
            String sourceSystem,
            String sourceEntityType,
            String externalId,
            Map<String, Object> payload
    ) {
    }
}
