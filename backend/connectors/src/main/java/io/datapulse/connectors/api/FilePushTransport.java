package io.datapulse.connectors.api;

/**
 * Transport SPI for outbound SFTP file pushes.
 */
public interface FilePushTransport {

    void push(FilePushRequest request) throws PullException;
}
