package io.datapulse.connectors.api;

import java.util.List;

/**
 * Transport SPI for read-only connector pulls. Implementations must never write to the source and
 * must stream rows with bounded memory.
 */
public interface PullTransport {

    PullResult pull(PullRequest request) throws PullException;

    /**
     * Reads only the result-set metadata of the configured query and returns the source column
     * names and JDBC type names. No row data is read or retained.
     */
    List<ColumnMetadata> describe(PullRequest request) throws PullException;
}
