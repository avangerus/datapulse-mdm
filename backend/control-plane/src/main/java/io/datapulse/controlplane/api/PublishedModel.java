package io.datapulse.controlplane.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.Map;
import java.util.Objects;

public record PublishedModel(
        TenantId tenantId,
        String modelId,
        long version,
        String checksum,
        Instant publishedAt,
        Map<String, Object> definition
) {
    public PublishedModel {
        Objects.requireNonNull(tenantId, "tenantId");
        if (modelId == null || modelId.isBlank()) throw new IllegalArgumentException("modelId is required");
        if (version < 1) throw new IllegalArgumentException("Published model version starts at one");
        if (checksum == null || !checksum.matches("[a-f0-9]{64}")) throw new IllegalArgumentException("SHA-256 checksum required");
        Objects.requireNonNull(publishedAt, "publishedAt");
        definition = Map.copyOf(definition);
    }
}

