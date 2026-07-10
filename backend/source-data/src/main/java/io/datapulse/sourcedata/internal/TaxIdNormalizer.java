package io.datapulse.sourcedata.internal;

import io.datapulse.sourcedata.api.Normalizer;

public final class TaxIdNormalizer implements Normalizer {

    @Override
    public Object normalize(Object value) {
        if (!(value instanceof String text)) return value;
        var digits = text.replaceAll("[^0-9]", "");
        return digits.isEmpty() ? null : digits;
    }
}
