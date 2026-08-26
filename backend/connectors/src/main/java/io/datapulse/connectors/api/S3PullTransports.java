package io.datapulse.connectors.api;

import io.datapulse.connectors.internal.S3FilePullTransport;

public final class S3PullTransports {

    private S3PullTransports() {
    }

    public static S3PullTransport s3() {
        return new S3FilePullTransport();
    }
}
