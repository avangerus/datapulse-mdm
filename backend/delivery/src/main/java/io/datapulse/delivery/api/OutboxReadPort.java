package io.datapulse.delivery.api;

import io.datapulse.kernel.TenantId;
import java.util.List;
import java.util.UUID;

public interface OutboxReadPort {

    List<EventEnvelope> claim(String consumer, int limit);

    void recordAttempt(TenantId tenantId, UUID eventId, String consumer, int attempt, String status, String errorCode);

    int failedAttemptCount(TenantId tenantId, UUID eventId, String consumer);
}
