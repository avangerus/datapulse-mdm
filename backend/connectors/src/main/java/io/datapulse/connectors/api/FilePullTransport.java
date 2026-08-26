package io.datapulse.connectors.api;

/**
 * Transport SPI for read-only file pulls (currently SFTP/CSV). Streaming and bounded memory are
 * the same contract as {@link PullTransport}.
 */
public interface FilePullTransport {

    PullResult pull(FilePullRequest request) throws PullException;
}
