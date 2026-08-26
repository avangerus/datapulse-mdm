package io.datapulse.connectors.api;

/**
 * Signals a connector-side failure: unreachable source, bad credentials, malformed query or an
 * unreadable value. It is intentionally a checked exception so transport code cannot swallow the
 * failure into a stream close.
 */
public class PullException extends Exception {

    private static final long serialVersionUID = 1L;

    public PullException(String message) {
        super(message);
    }

    public PullException(String message, Throwable cause) {
        super(message, cause);
    }
}
