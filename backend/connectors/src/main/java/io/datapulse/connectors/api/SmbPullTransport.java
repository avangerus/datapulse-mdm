package io.datapulse.connectors.api;

/**
 * Transport SPI for read-only SMB/CIFS file pulls. Streaming and bounded memory are the same
 * contract as {@link PullTransport}.
 */
public interface SmbPullTransport {

    PullResult pull(SmbFilePullRequest request) throws PullException;
}
