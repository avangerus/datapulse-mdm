package io.datapulse.sourcedata.internal;

import io.datapulse.sourcedata.api.Normalizer;
import java.text.Normalizer.Form;
import java.util.Locale;

public final class PersonNameNormalizer implements Normalizer {

    @Override
    public Object normalize(Object value) {
        if (!(value instanceof String text)) return value;
        var normalized = java.text.Normalizer.normalize(text, Form.NFC)
                .toLowerCase(Locale.ROOT)
                .replace('.', ' ')
                .replace(',', ' ')
                .replaceAll("\\s+", " ")
                .trim();
        return normalized.isEmpty() ? null : normalized;
    }
}
