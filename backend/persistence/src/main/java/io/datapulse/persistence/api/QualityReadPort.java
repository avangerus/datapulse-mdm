package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public interface QualityReadPort {

    List<IssueView> issues(TenantId tenantId, UUID masterEntityId, Optional<String> status);

    boolean hasBlockingIssues(TenantId tenantId, UUID masterEntityId);

    Optional<Instant> lastQualityEvaluationAt(TenantId tenantId, UUID masterEntityId);

    record IssueView(
            UUID issueId,
            UUID masterEntityId,
            String ruleId,
            String attributePath,
            String severity,
            String message,
            Object actualValue,
            String status,
            String assignedTo,
            String resolvedBy,
            String resolutionReason,
            Instant createdAt,
            Instant resolvedAt
    ) {
    }
}
