package io.datapulse.kernel;

import java.time.Instant;
import java.util.Objects;
import java.util.UUID;

public record CommandContext(
        TenantId tenantId,
        String actorId,
        UUID requestId,
        UUID correlationId,
        Instant occurredAt
) {
    public CommandContext {
        Objects.requireNonNull(tenantId, "tenantId");
        if (actorId == null || actorId.isBlank()) throw new IllegalArgumentException("actorId is required");
        Objects.requireNonNull(requestId, "requestId");
        Objects.requireNonNull(correlationId, "correlationId");
        Objects.requireNonNull(occurredAt, "occurredAt");
    }
}

