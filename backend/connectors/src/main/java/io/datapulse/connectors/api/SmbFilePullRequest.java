package io.datapulse.connectors.api;

import java.util.Objects;

/**
 * One read-only SMB/CIFS file pull: host, share, relative remote path, credentials reference
 * value and content description (format/dialect). The password is resolved by the caller from a
 * protected secret reference and never stored.
 */
public record SmbFilePullRequest(
        String host,
        int port,
        String share,
        String remotePath,
        String username,
        String password,
        FileContent content
) {
    public SmbFilePullRequest {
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
    }
}
