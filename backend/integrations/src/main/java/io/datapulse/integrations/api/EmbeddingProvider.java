package io.datapulse.integrations.api;

/**
 * Local embedding port (W5, T10). Community default is an in-JVM deterministic
 * n-gram hash embedding; a heavier ONNX model is a second implementation of the
 * same port. Implementations must never make external network calls.
 */
public interface EmbeddingProvider {

    float[] embed(String text);

    int dimensions();
}
