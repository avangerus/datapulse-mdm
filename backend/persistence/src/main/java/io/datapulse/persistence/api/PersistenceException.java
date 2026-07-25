package io.datapulse.persistence.api;

public class PersistenceException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    private final String sqlState;

    public PersistenceException(String message, String sqlState, Throwable cause) {
        super(message, cause);
        this.sqlState = sqlState == null ? "" : sqlState;
    }

    public String sqlState() {
        return sqlState;
    }

    public boolean isConflict() {
        return "23505".equals(sqlState) || "40001".equals(sqlState);
    }

    public boolean isForbidden() {
        return "42501".equals(sqlState);
    }

    // P2-I5: a database that is DOWN, shutting down, unreachable or refusing new sessions is an
    // infrastructure state, not a business rejection. Without this distinction such a failure fell
    // through to the generic handler and was answered as 422 "Command rejected" — an operator
    // reading that would look for a data problem while the database was simply gone, and a client
    // would treat a retryable outage as a permanent rejection of its command.
    //
    // The classification is by SQLSTATE, which the driver sets deterministically:
    //   class 08  — connection exception (refused, broken mid-statement, unable to establish);
    //   57P01/02/03 — admin shutdown, crash shutdown, cannot connect now (server going away);
    //   53300     — too many connections (the server, not our pool, is out of capacity).
    // Pool saturation keeps its own dedicated type and is deliberately NOT folded in here.
    public boolean isUnavailable() {
        return sqlState.startsWith("08")
                || "57P01".equals(sqlState) || "57P02".equals(sqlState) || "57P03".equals(sqlState)
                || "53300".equals(sqlState);
    }
}
