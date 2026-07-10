package io.datapulse.kernel;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

public final class NonEmptyList<T> {
    private final List<T> values;

    private NonEmptyList(List<T> values) {
        this.values = List.copyOf(values);
    }

    public static <T> NonEmptyList<T> of(T first, List<T> rest) {
        Objects.requireNonNull(first, "first");
        Objects.requireNonNull(rest, "rest");
        var values = new ArrayList<T>(rest.size() + 1);
        values.add(first);
        values.addAll(rest);
        if (values.stream().anyMatch(Objects::isNull)) {
            throw new IllegalArgumentException("Null elements are forbidden");
        }
        return new NonEmptyList<>(values);
    }

    public static <T> NonEmptyList<T> copyOf(List<T> values) {
        Objects.requireNonNull(values, "values");
        if (values.isEmpty()) throw new IllegalArgumentException("At least one element is required");
        return of(values.getFirst(), values.subList(1, values.size()));
    }

    public List<T> values() {
        return values;
    }
}

