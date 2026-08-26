package io.datapulse.connectors.api;

/**
 * Transport SPI for universal REST poll pulls (JSON array of objects).
 */
public interface RestPullTransport {

    PullResult pull(RestPullRequest request) throws PullException;
}
