package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

public interface ChangeReadPort {

    Page<ChangeRequestView> listChangeRequests(TenantId tenantId, Optional<UUID> entityId, Optional<String> status, int pageSize, int offset);

    Optional<ChangeRequestView> changeRequest(TenantId tenantId, UUID changeRequestId);

    record ChangeRequestView(
            UUID changeRequestId,
            UUID masterEntityId,
            String entityType,
            String status,
            long baseVersion,
            String reason,
            String requestedBy,
            Instant createdAt,
            String decidedBy,
            Instant decidedAt,
            List<Map<String, Object>> changes
    ) {
    }
}
