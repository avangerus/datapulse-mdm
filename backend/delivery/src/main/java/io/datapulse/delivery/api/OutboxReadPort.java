package io.datapulse.delivery.api;

import io.datapulse.kernel.TenantId;
import java.util.List;
import java.util.UUID;

public interface OutboxReadPort {

    List<EventEnvelope> claim(String consumer, int limit);

    /**
     * Records what happened to one (tenant, event, consumer) attempt.
     *
     * <p>{@code failureClass} tells the database whether the failure belongs to this event or to
     * the infrastructure underneath it; only the former spends the event's bounded retry budget.
     * It is null for a success.
     *
     * <p>The caller reports the outcome, it does not decide terminality: V0040 derives whether the
     * attempt is {@code retryable-failure} or {@code dead-lettered} inside
     * {@code mdm_api.record_delivery_attempt}, the sole write path. A caller asking to dead-letter
     * before the budget is spent is downgraded, which is what keeps a redrive safe against a stale
     * in-flight worker.
     */
    default void recordAttempt(TenantId tenantId, UUID eventId, String consumer, String status, String errorCode, String failureClass) {
        recordAttempt(tenantId, eventId, consumer, status, errorCode, null, failureClass);
    }

    void recordAttempt(TenantId tenantId, UUID eventId, String consumer, String status, String errorCode, UUID claimId, String failureClass);
}
