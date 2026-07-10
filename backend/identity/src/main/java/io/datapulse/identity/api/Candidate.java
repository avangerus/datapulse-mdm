package io.datapulse.identity.api;

import io.datapulse.kernel.EntityId;
import java.util.Map;
import java.util.Objects;

public record Candidate(EntityId recordId, Map<String, Object> normalizedPayload) {
    public Candidate {
        Objects.requireNonNull(recordId, "recordId");
        normalizedPayload = Map.copyOf(normalizedPayload);
    }

    public String textValue(String attribute) {
        var value = normalizedPayload.get(attribute);
        return value == null ? null : String.valueOf(value);
    }
}
