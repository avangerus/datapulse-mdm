package io.datapulse.delivery.api;

import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

public record EventEnvelope(
        UUID eventId,
        String eventType,
        TenantId tenantId,
        String aggregateType,
        EntityId aggregateId,
        long aggregateVersion,
        Instant occurredAt,
        UUID correlationId,
        UUID causationId,
        Map<String, Object> payload,
        UUID claimId
) {
    public EventEnvelope(
            UUID eventId,
            String eventType,
            TenantId tenantId,
            String aggregateType,
            EntityId aggregateId,
            long aggregateVersion,
            Instant occurredAt,
            UUID correlationId,
            UUID causationId,
            Map<String, Object> payload
    ) {
        this(eventId, eventType, tenantId, aggregateType, aggregateId, aggregateVersion,
                occurredAt, correlationId, causationId, payload, null);
    }

    public EventEnvelope {
        Objects.requireNonNull(eventId, "eventId");
        if (eventType == null || !eventType.matches("[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+\\.v[1-9][0-9]*")) throw new IllegalArgumentException("Versioned eventType required");
        Objects.requireNonNull(tenantId, "tenantId");
        if (aggregateType == null || aggregateType.isBlank()) throw new IllegalArgumentException("aggregateType is required");
        Objects.requireNonNull(aggregateId, "aggregateId");
        if (aggregateVersion < 1) throw new IllegalArgumentException("aggregateVersion starts at one");
        Objects.requireNonNull(occurredAt, "occurredAt");
        Objects.requireNonNull(correlationId, "correlationId");
        Objects.requireNonNull(causationId, "causationId");
        payload = Map.copyOf(payload);
    }
}
