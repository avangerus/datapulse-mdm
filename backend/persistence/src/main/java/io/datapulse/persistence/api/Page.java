package io.datapulse.persistence.api;

import java.util.List;
import java.util.Optional;

public record Page<T>(List<T> items, Optional<String> nextPageToken) {
    public Page {
        items = List.copyOf(items);
        if (nextPageToken == null) throw new IllegalArgumentException("nextPageToken container is required");
    }
}
