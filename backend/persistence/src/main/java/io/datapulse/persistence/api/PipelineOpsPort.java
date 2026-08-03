package io.datapulse.persistence.api;

import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * The operator's view of, and only lever on, pipeline events that exhausted their bounded retry
 * budget on a deterministic handler failure.
 *
 * <p>Deliberately separate from {@link DeliveryReadPort}'s quarantine, which is a different
 * concept: masters withheld from delivery. Sharing a type between the two would invite exactly the
 * conflation this naming avoids.
 */
public interface PipelineOpsPort {

    /** Stable key of the last row in a page, used for keyset pagination. */
    record QuarantineCursor(Instant quarantinedAt, UUID eventId, String consumer) {
    }

    /**
     * @param eventId       the outbox event held in quarantine
     * @param consumer      the ONE consumer that abandoned it; the others may have completed it
     * @param attempts      the attempt number at which the budget was spent
     * @param lastErrorCode classified diagnostic (e.g. {@code event:55000}), null if never recorded
     * @param redriveCount  how many times an operator has already returned this event
     */
    record QuarantinedEvent(
            UUID eventId,
            String consumer,
            String eventType,
            String aggregateType,
            UUID aggregateId,
            UUID correlationId,
            Instant occurredAt,
            Instant quarantinedAt,
            int attempts,
            String lastErrorCode,
            String failureClass,
            int redriveCount,
            BusinessReference businessReference
    ) {
        public QuarantinedEvent(
                UUID eventId,
                String consumer,
                String eventType,
                String aggregateType,
                UUID aggregateId,
                UUID correlationId,
                Instant occurredAt,
                Instant quarantinedAt,
                int attempts,
                String lastErrorCode,
                String failureClass,
                int redriveCount
        ) {
            this(eventId, consumer, eventType, aggregateType, aggregateId, correlationId, occurredAt,
                    quarantinedAt, attempts, lastErrorCode, failureClass, redriveCount, null);
        }
    }

    /**
     * A presentation-safe reference to the business object affected by a quarantined event.
     * UUIDs remain technical details; a target is present only when the UI has an explicit route
     * for that resource family.
     */
    record BusinessReference(String label, String context, Target target) {
        public record Target(String resourceType, UUID resourceId, String entityType) {
        }
    }

    record QuarantinePage(List<QuarantinedEvent> items, QuarantineCursor nextCursor) {
    }

    QuarantinePage listQuarantine(
            TenantId tenantId, String actorId, int limit, QuarantineCursor cursor);

    /**
     * Same stable inventory, optionally enriched with business references. Callers without the
     * raw read scope must use the non-enriched shape so administrative access cannot disclose
     * master/source identities.
     */
    default QuarantinePage listQuarantine(
            TenantId tenantId, String actorId, int limit, QuarantineCursor cursor, boolean includeBusinessReference) {
        return listQuarantine(tenantId, actorId, limit, cursor);
    }

    /**
     * Returns one quarantined event to the pipeline for one named consumer.
     *
     * <p>Append-only: the database records a redrive watermark rather than deleting history or
     * mutating a prior attempt, refuses any state other than quarantined, and can never re-run a
     * consumer that already delivered the event. Authority is verified against
     * {@code mdm_security.actor_role_binding}, which the runtime role cannot write, so the OAuth
     * scope alone is never sufficient.
     *
     * @return the redrive id, or the id of the first redrive if this idempotency key was replayed
     */
    UUID redrive(CommandContext context, UUID eventId, String consumer, String role, String reason, UUID idempotencyKey);
}
