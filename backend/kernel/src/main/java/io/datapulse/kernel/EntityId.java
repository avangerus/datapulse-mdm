package io.datapulse.kernel;

import java.util.Objects;
import java.util.UUID;

public record EntityId(UUID value) {
    public EntityId {
        Objects.requireNonNull(value, "value");
    }
}

