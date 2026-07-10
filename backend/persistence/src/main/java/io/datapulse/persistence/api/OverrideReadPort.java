package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

public interface OverrideReadPort {

    List<OverrideView> activeOverrides(TenantId tenantId, UUID masterEntityId);

    int expireOverdueOverrides(int limit);

    record OverrideView(
            UUID overrideId,
            UUID masterEntityId,
            String attributePath,
            Object value,
            String lockedBy,
            String reason,
            Instant lockedAt,
            Instant validUntil
    ) {
    }
}
