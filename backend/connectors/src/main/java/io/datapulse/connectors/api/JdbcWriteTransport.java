package io.datapulse.connectors.api;

/**
 * Transport SPI for outbound JDBC-write batches into a consumer-owned local replica.
 */
public interface JdbcWriteTransport {

    void write(JdbcWriteRequest request) throws PullException;
}
