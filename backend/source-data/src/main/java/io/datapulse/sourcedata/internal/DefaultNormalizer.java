package io.datapulse.sourcedata.internal;

import io.datapulse.sourcedata.api.Normalizer;

public final class DefaultNormalizer implements Normalizer {

    @Override
    public Object normalize(Object value) {
        if (!(value instanceof String text)) return value;
        var trimmed = text.trim();
        if (trimmed.isEmpty()) return null;
        return trimmed.replaceAll("\\s+", " ");
    }
}
