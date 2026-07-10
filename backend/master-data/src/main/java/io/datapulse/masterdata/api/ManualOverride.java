package io.datapulse.masterdata.api;

import java.time.Instant;
import java.util.Objects;

public record ManualOverride(
        String attributePath,
        Object value,
        String lockedBy,
        String reason,
        Instant lockedAt
) {
    public ManualOverride {
        if (attributePath == null || !attributePath.startsWith("/")) {
            throw new IllegalArgumentException("JSON pointer attributePath required");
        }
        Objects.requireNonNull(value, "value");
        if (lockedBy == null || lockedBy.isBlank()) throw new IllegalArgumentException("lockedBy is required");
        if (reason == null || reason.isBlank()) throw new IllegalArgumentException("reason is required");
        Objects.requireNonNull(lockedAt, "lockedAt");
    }
}
