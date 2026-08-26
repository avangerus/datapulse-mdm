package io.datapulse.connectors.api;

import java.util.Objects;

/**
 * Immutable credentials-and-target description for one read-only pull from a JDBC source.
 *
 * <p>The password is resolved by the caller from a protected secret reference and is never stored,
 * logged or returned by any API.
 */
public record PullRequest(
        String jdbcUrl,
        String username,
        String password,
        String query
) {
    public PullRequest {
        Objects.requireNonNull(jdbcUrl, "jdbcUrl");
        Objects.requireNonNull(username, "username");
        Objects.requireNonNull(password, "password");
        Objects.requireNonNull(query, "query");
        if (jdbcUrl.isBlank() || username.isBlank() || password.isEmpty() || query.isBlank()) {
            throw new IllegalArgumentException("jdbcUrl, username, password and query are required");
        }
        if (query.contains(";")) {
            throw new IllegalArgumentException("multi-statement queries are forbidden");
        }
    }
}
