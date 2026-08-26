package io.datapulse.identity.api;

import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Local, deterministic character n-gram tokenizer used as the Community semantic-recall model
 * (model version {@value #MODEL_VERSION}). It needs no network, no model file and no external
 * data: transliteration/typo-tolerant recall comes from shared character n-grams. A future ONNX
 * embedding provider can replace this behind the same recall port without changing callers.
 */
public final class NgramTokens {

    public static final String MODEL_VERSION = "ngram-v1";
    private static final int DEFAULT_N = 3;

    private NgramTokens() {
    }

    public static List<String> tokensOf(Map<String, Object> payload) {
        return tokensOf(payload, DEFAULT_N);
    }

    public static List<String> tokensOf(Map<String, Object> payload, int n) {
        if (n < 2 || n > 8) {
            throw new IllegalArgumentException("n must be between 2 and 8");
        }
        var tokens = new LinkedHashSet<String>();
        for (var value : payload.values()) {
            if (value == null) {
                continue;
            }
            tokens.addAll(tokensOf(String.valueOf(value), n));
        }
        return List.copyOf(tokens);
    }

    public static Set<String> tokensOf(String raw, int n) {
        var normalized = raw
                .toLowerCase(Locale.ROOT)
                .replaceAll("[^\\p{L}\\p{N}]+", " ");
        var tokens = new LinkedHashSet<String>();
        var words = normalized.trim().split("\\s+");
        for (var word : words) {
            if (word.isEmpty()) {
                continue;
            }
            if (word.length() <= n) {
                tokens.add(word);
                continue;
            }
            for (int index = 0; index + n <= word.length(); index++) {
                tokens.add(word.substring(index, index + n));
            }
        }
        return tokens;
    }
}
