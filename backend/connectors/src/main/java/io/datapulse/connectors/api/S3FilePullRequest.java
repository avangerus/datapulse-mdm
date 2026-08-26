package io.datapulse.connectors.api;

import java.util.Objects;

/**
 * One read-only S3-compatible object pull: endpoint, bucket, object key, credentials reference
 * value and content description. The secret key is resolved by the caller from a protected secret
 * reference and never stored.
 */
public record S3FilePullRequest(
        String endpoint,
        String region,
        String bucket,
        String objectKey,
        String accessKey,
        String secretKey,
        FileContent content
) {
    public S3FilePullRequest {
        Objects.requireNonNull(endpoint, "endpoint");
        Objects.requireNonNull(bucket, "bucket");
        Objects.requireNonNull(objectKey, "objectKey");
        Objects.requireNonNull(accessKey, "accessKey");
        Objects.requireNonNull(secretKey, "secretKey");
        Objects.requireNonNull(content, "content");
        if (endpoint.isBlank() || bucket.isBlank() || objectKey.isBlank()
                || accessKey.isBlank() || secretKey.isEmpty()) {
            throw new IllegalArgumentException("endpoint, bucket, objectKey, accessKey and secretKey are required");
        }
        region = region == null || region.isBlank() ? "us-east-1" : region;
    }
}
