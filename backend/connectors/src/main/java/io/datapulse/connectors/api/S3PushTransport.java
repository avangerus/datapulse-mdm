package io.datapulse.connectors.api;

/**
 * Transport SPI for outbound S3-compatible object pushes.
 */
public interface S3PushTransport {

    void push(S3PushRequest request) throws PullException;
}
