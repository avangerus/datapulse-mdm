package io.datapulse.persistence.api;

public final class PersistenceException extends RuntimeException {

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
}
