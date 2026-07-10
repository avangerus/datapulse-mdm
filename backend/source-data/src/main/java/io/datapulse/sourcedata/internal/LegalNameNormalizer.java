package io.datapulse.sourcedata.internal;

import io.datapulse.sourcedata.api.Normalizer;
import java.text.Normalizer.Form;
import java.util.Locale;
import java.util.Set;

public final class LegalNameNormalizer implements Normalizer {

    private static final Set<String> LEGAL_FORM_TOKENS = Set.of(
            "ооо", "оао", "зао", "пао", "ао", "ип",
            "ltd", "llc", "inc", "gmbh", "sa", "plc", "co"
    );

    @Override
    public Object normalize(Object value) {
        if (!(value instanceof String text)) return value;
        var cleaned = java.text.Normalizer.normalize(text, Form.NFC)
                .toLowerCase(Locale.ROOT)
                .replaceAll("[«»\"'‘’“”`]", "")
                .replaceAll("\\p{Punct}", " ");
        var builder = new StringBuilder();
        for (var token : cleaned.trim().split("\\s+")) {
            if (token.isEmpty() || LEGAL_FORM_TOKENS.contains(token)) continue;
            if (!builder.isEmpty()) builder.append(' ');
            builder.append(token);
        }
        return builder.isEmpty() ? null : builder.toString();
    }
}
