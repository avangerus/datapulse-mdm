package io.datapulse.connectors.api;

import java.util.Arrays;
import java.util.Objects;

/**
 * One outbound SFTP file push: host, credentials reference value, remote path and exact bytes.
 * The password is resolved by the caller from a protected secret reference and never stored.
 */
public record FilePushRequest(
        String host,
        int port,
        String username,
        String password,
        String remotePath,
        byte[] content
) {
    public FilePushRequest {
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
        if (content.length == 0) {
            throw new IllegalArgumentException("content must not be empty");
        }
    }

    public byte[] content() {
        return Arrays.copyOf(content, content.length);
    }
}
