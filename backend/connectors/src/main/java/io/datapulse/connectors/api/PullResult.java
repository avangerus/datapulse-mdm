package io.datapulse.connectors.api;

/**
 * Forward-only, streaming read result of a connector pull. Callers must close it in a
 * try-with-resources; closing releases the underlying statement and connection.
 */
public interface PullResult extends AutoCloseable {

    /**
     * Advances to the next row. Returns {@code false} at end of stream.
     */
    boolean next() throws PullException;

    /**
     * Returns the current row. Valid only after a successful {@link #next()} that returned true.
     */
    PullRow current();

    @Override
    void close() throws PullException;
}
