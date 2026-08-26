package io.datapulse.connectors.api;

import java.util.Objects;

/**
 * One read-only REST poll: URL, secret value (Bearer token), an optional dotted JSON path to the
 * array of objects, and an optional dotted JSON path to a next-page URL (string) in the same
 * response. The secret is resolved by the caller from a protected secret reference and never
 * stored.
 */
public record RestPullRequest(String url, String secret, String arrayPath, String nextPagePath) {

    public RestPullRequest(String url, String secret, String arrayPath) {
        this(url, secret, arrayPath, null);
    }

    public RestPullRequest {
        Objects.requireNonNull(url, "url");
        Objects.requireNonNull(secret, "secret");
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            throw new IllegalArgumentException("url must start with http:// or https://");
        }
        if (secret.isEmpty()) {
            throw new IllegalArgumentException("secret is required");
        }
        if (arrayPath != null && arrayPath.isBlank()) {
            arrayPath = null;
        }
        if (arrayPath != null && !arrayPath.matches("[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)*")) {
            throw new IllegalArgumentException("arrayPath must be a dotted object path");
        }
        if (nextPagePath != null && nextPagePath.isBlank()) {
            nextPagePath = null;
        }
        if (nextPagePath != null && !nextPagePath.matches("[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)*")) {
            throw new IllegalArgumentException("nextPagePath must be a dotted object path");
        }
    }
}
