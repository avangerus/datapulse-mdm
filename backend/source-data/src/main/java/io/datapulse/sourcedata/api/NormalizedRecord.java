package io.datapulse.sourcedata.api;

import java.util.Map;

public record NormalizedRecord(Map<String, Object> normalizedPayload, String checksum) {
    public NormalizedRecord {
        normalizedPayload = Map.copyOf(normalizedPayload);
        if (checksum == null || !checksum.matches("[a-f0-9]{64}")) {
            throw new IllegalArgumentException("SHA-256 checksum required");
        }
    }
}
