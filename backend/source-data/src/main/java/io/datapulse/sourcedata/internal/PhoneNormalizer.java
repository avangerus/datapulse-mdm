package io.datapulse.sourcedata.internal;

import io.datapulse.sourcedata.api.Normalizer;

public final class PhoneNormalizer implements Normalizer {

    @Override
    public Object normalize(Object value) {
        if (!(value instanceof String text)) return value;
        var digits = text.replaceAll("[^0-9]", "");
        if (digits.length() == 11 && digits.charAt(0) == '8') {
            digits = "7" + digits.substring(1);
        }
        if (digits.length() < 5) return null;
        return "+" + digits;
    }
}
