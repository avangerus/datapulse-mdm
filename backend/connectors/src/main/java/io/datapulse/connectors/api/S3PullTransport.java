package io.datapulse.connectors.api;

/**
 * Transport SPI for read-only S3-compatible object pulls. Streaming and bounded memory are the
 * same contract as {@link PullTransport}.
 */
public interface S3PullTransport {

    PullResult pull(S3FilePullRequest request) throws PullException;
}
