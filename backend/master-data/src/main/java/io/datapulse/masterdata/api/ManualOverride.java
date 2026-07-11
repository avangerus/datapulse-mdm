package io.datapulse.masterdata.api;

import java.time.Instant;
import java.util.Objects;
import java.util.UUID;

public record ManualOverride(
        UUID overrideId,
        String attributePath,
        Object value,
        String lockedBy,
        String reason,
        Instant lockedAt
) {
    public ManualOverride {
        Objects.requireNonNull(overrideId, "overrideId");
        if (attributePath == null || !attributePath.startsWith("/")) {
            throw new IllegalArgumentException("JSON pointer attributePath required");
        }
        Objects.requireNonNull(value, "value");
        if (lockedBy == null || lockedBy.isBlank()) throw new IllegalArgumentException("lockedBy is required");
        if (reason == null || reason.isBlank()) throw new IllegalArgumentException("reason is required");
        Objects.requireNonNull(lockedAt, "lockedAt");
    }
}
