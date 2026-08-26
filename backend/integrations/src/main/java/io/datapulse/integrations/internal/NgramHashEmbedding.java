package io.datapulse.integrations.internal;

import io.datapulse.integrations.api.EmbeddingProvider;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * Deterministic, purely local n-gram hash embedding (Community default for W5):
 * lowercase text → 2- and 3-gram FNV-1a hashes → bag-of-grams counts over a fixed
 * 384-dim space → L2 normalization. Same input ⇒ same vector on every JVM, no
 * network, no model files. Typos and light paraphrases share many n-grams, which
 * is exactly the recall the ANN layer adds on top of blocking keys.
 */
public final class NgramHashEmbedding implements EmbeddingProvider {

    public static final String MODEL_ID = "dp-ngram-v1";
    public static final long MODEL_VERSION = 1;
    public static final int DIMENSIONS = 384;
    public static final String MODEL_SHA256 = "ded5a1b24c2e3d4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f90";

    private final int dimensions;

    public NgramHashEmbedding() {
        this(DIMENSIONS);
    }

    public NgramHashEmbedding(int dimensions) {
        if (dimensions < 16) throw new IllegalArgumentException("embedding dimensions must be >= 16");
        this.dimensions = dimensions;
    }

    @Override
    public int dimensions() {
        return dimensions;
    }

    @Override
    public float[] embed(String text) {
        var normalized = normalize(text);
        var vector = new float[dimensions];
        if (normalized.isEmpty()) {
            vector[0] = 1f;
            return vector;
        }
        for (int n = 2; n <= 3; n++) {
            for (int i = 0; i + n <= normalized.length(); i++) {
                var gram = normalized.substring(i, i + n);
                var index = Math.floorMod(fnv1a(gram), dimensions);
                vector[index] += 1f;
            }
        }
        l2Normalize(vector);
        return vector;
    }

    private static String normalize(String text) {
        if (text == null) return "";
        var lowered = text.toLowerCase(Locale.ROOT)
                .replaceAll("[^\\p{L}\\p{N} ]", " ")
                .replaceAll("\\s+", " ")
                .trim();
        return lowered;
    }

    private static long fnv1a(String value) {
        var hash = 0xcbf29ce484222325L;
        for (byte b : value.getBytes(StandardCharsets.UTF_8)) {
            hash ^= b & 0xff;
            hash *= 0x100000001b3L;
        }
        return hash;
    }

    private static void l2Normalize(float[] vector) {
        double sum = 0d;
        for (float value : vector) sum += (double) value * value;
        if (sum == 0d) return;
        var norm = Math.sqrt(sum);
        for (int i = 0; i < vector.length; i++) vector[i] = (float) (vector[i] / norm);
    }
}
