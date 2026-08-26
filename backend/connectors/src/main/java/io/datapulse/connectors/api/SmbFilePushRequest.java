package io.datapulse.connectors.api;

import java.util.Arrays;
import java.util.Objects;

/**
 * One outbound SMB/CIFS file push: server, share, remote path, credentials reference value and
 * exact bytes. The password is resolved by the caller from a protected secret reference and
 * never stored.
 */
public record SmbFilePushRequest(
        String host,
        int port,
        String share,
        String remotePath,
        String username,
        String password,
        byte[] content
) {
    public SmbFilePushRequest {
        Objects.requireNonNull(host, "host");
        Objects.requireNonNull(share, "share");
        Objects.requireNonNull(remotePath, "remotePath");
        Objects.requireNonNull(username, "username");
        Objects.requireNonNull(password, "password");
        Objects.requireNonNull(content, "content");
        if (host.isBlank() || share.isBlank() || remotePath.isBlank()
                || username.isBlank() || password.isEmpty()) {
            throw new IllegalArgumentException("host, share, remotePath, username and password are required");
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
