package io.datapulse.persistence.api;

/**
 * Borrowing a pooled connection timed out because every connection is in use. This is an
 * infrastructure saturation state, not a business rejection: the web layer maps it to
 * 503 Service Unavailable (never 422), and the pool counts it in its exhaustion metric,
 * so operators can tell "pool too small / requests stuck" apart from a rejected command.
 */
public class PoolExhaustedException extends PersistenceException {

    private static final long serialVersionUID = 1L;

    private final String pool;

    public PoolExhaustedException(String pool) {
        super("Timed out waiting for a database connection from the '" + pool + "' pool", "", null);
        this.pool = pool;
    }

    public String pool() {
        return pool;
    }
}
