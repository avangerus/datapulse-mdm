package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

public interface ApprovalReadPort {

    List<ApprovalView> approvals(TenantId tenantId, UUID masterEntityId, String event, long baseVersion);

    record ApprovalView(
            UUID approvalId,
            String approvedBy,
            String approverRole,
            String reason,
            Instant approvedAt
    ) {
    }
}
