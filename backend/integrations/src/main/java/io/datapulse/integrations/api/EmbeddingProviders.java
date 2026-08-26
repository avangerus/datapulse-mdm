package io.datapulse.integrations.api;

import io.datapulse.integrations.internal.NgramHashEmbedding;

/** Public factories for {@link EmbeddingProvider} implementations (W5). */
public final class EmbeddingProviders {

    private EmbeddingProviders() {
    }

    /** Community-local deterministic n-gram hash embedding (no network, in-JVM). */
    public static EmbeddingProvider ngramHash() {
        return new NgramHashEmbedding();
    }
}
