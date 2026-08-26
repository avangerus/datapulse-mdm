package io.datapulse.connectors.api;

/**
 * Transport SPI for outbound SMB/CIFS file pushes.
 */
public interface SmbPushTransport {

    void push(SmbFilePushRequest request) throws PullException;
}
