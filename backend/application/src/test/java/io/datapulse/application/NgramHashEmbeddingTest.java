package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.integrations.api.EmbeddingProviders;
import org.junit.jupiter.api.Test;

final class NgramHashEmbeddingTest {

    private final io.datapulse.integrations.api.EmbeddingProvider embedding = EmbeddingProviders.ngramHash();

    private static double cosine(float[] left, float[] right) {
        double dot = 0d;
        for (int i = 0; i < left.length; i++) dot += (double) left[i] * right[i];
        return dot;
    }

    @Test
    void isDeterministicAndNormalized() {
        var first = embedding.embed("ООО Альфа Трейд, Москва");
        var second = embedding.embed("ООО Альфа Трейд, Москва");

        assertArrayEquals(first, second, 0f);
        assertEquals(384, first.length);
        double norm = 0d;
        for (float value : first) norm += (double) value * value;
        assertEquals(1d, Math.sqrt(norm), 1e-6);
    }

    @Test
    void typoIsCloserThanUnrelatedText() {
        var typo = embedding.embed("ООО Алфа Трейд");
        var original = embedding.embed("ООО Альфа Трейд");
        var unrelated = embedding.embed("АО Гамма Снаб");

        assertTrue(cosine(typo, original) > cosine(typo, unrelated),
                "a typo must be closer than an unrelated legal name");
    }

    @Test
    void emptyTextProducesUnitVector() {
        var vector = embedding.embed("");
        assertEquals(1f, vector[0]);
    }
}
