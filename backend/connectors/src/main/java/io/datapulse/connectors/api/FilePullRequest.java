package io.datapulse.connectors.api;

import java.util.Objects;

/**
 * One read-only SFTP file pull: host, credentials reference value, remote path and content
 * description (format/dialect). The password is resolved by the caller from a protected secret
 * reference and never stored.
 */
public record FilePullRequest(
        String host,
        int port,
        String username,
        String password,
        String remotePath,
        FileContent content
) {
    public FilePullRequest {
        Objects.requireNonNull(host, "host");
        Objects.requireNonNull(username, "username");
        Objects.requireNonNull(password, "password");
        Objects.requireNonNull(remotePath, "remotePath");
        Objects.requireNonNull(content, "content");
        if (host.isBlank() || username.isBlank() || password.isEmpty() || remotePath.isBlank()) {
            throw new IllegalArgumentException("host, username, password and remotePath are required");
        }
        if (port < 1 || port > 65535) {
            throw new IllegalArgumentException("invalid port");
        }
    }
}
