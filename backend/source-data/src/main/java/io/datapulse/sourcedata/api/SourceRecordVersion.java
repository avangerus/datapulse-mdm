package io.datapulse.sourcedata.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

public record SourceRecordVersion(
        UUID versionId,
        TenantId tenantId,
        String sourceSystem,
        String sourceEntityType,
        String externalId,
        long version,
        long schemaVersion,
        String checksum,
        Instant receivedAt,
        Map<String, Object> originalPayload,
        Map<String, Object> normalizedPayload
) {
    public SourceRecordVersion {
        Objects.requireNonNull(versionId, "versionId");
        Objects.requireNonNull(tenantId, "tenantId");
        requireText(sourceSystem, "sourceSystem");
        requireText(sourceEntityType, "sourceEntityType");
        requireText(externalId, "externalId");
        if (version < 1 || schemaVersion < 1) throw new IllegalArgumentException("Versions start at one");
        if (checksum == null || !checksum.matches("[a-f0-9]{64}")) throw new IllegalArgumentException("SHA-256 checksum required");
        Objects.requireNonNull(receivedAt, "receivedAt");
        originalPayload = Map.copyOf(originalPayload);
        normalizedPayload = Map.copyOf(normalizedPayload);
    }

    private static void requireText(String value, String name) {
        if (value == null || value.isBlank()) throw new IllegalArgumentException(name + " is required");
    }
}

