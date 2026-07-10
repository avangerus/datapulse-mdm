package io.datapulse.sourcedata.api;

@FunctionalInterface
public interface Normalizer {
    Object normalize(Object value);
}
