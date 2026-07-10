package io.datapulse.masterdata.api;

import java.time.Instant;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

public record MemberFact(
        UUID sourceRecordVersionId,
        String sourceSystem,
        int sourceRank,
        Instant receivedAt,
        boolean verified,
        Map<String, Object> normalizedPayload
) {
    public MemberFact {
        Objects.requireNonNull(sourceRecordVersionId, "sourceRecordVersionId");
        if (sourceSystem == null || sourceSystem.isBlank()) throw new IllegalArgumentException("sourceSystem is required");
        if (sourceRank < 0) throw new IllegalArgumentException("sourceRank cannot be negative");
        Objects.requireNonNull(receivedAt, "receivedAt");
        normalizedPayload = Map.copyOf(normalizedPayload);
    }
}
