package io.datapulse.masterdata.api;

import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.NonEmptyList;
import java.util.Map;
import java.util.Objects;

public record GoldenRecordDraft(
        EntityId masterEntityId,
        long schemaVersion,
        Map<String, Object> payload,
        NonEmptyList<GoldenAttribute> provenance
) {
    public GoldenRecordDraft {
        Objects.requireNonNull(masterEntityId, "masterEntityId");
        if (schemaVersion < 1) throw new IllegalArgumentException("schemaVersion starts at one");
        payload = Map.copyOf(payload);
        Objects.requireNonNull(provenance, "provenance");
    }
}

