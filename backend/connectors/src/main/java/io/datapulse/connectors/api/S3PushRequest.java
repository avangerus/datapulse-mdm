package io.datapulse.connectors.api;

import java.util.Arrays;
import java.util.Objects;

/**
 * One outbound S3-compatible object push: endpoint, bucket, object key, credentials reference
 * value and exact bytes. The secret key is resolved by the caller from a protected secret
 * reference and never stored.
 */
public record S3PushRequest(
        String endpoint,
        String region,
        String bucket,
        String objectKey,
        String accessKey,
        String secretKey,
        byte[] content,
        String contentType
) {
    public S3PushRequest {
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
        if (content.length == 0) {
            throw new IllegalArgumentException("content must not be empty");
        }
        region = region == null || region.isBlank() ? "us-east-1" : region;
        contentType = contentType == null || contentType.isBlank() ? "application/octet-stream" : contentType;
    }

    public byte[] content() {
        return Arrays.copyOf(content, content.length);
    }
}
