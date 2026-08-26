package io.datapulse.connectors.api;

import io.datapulse.connectors.internal.S3FilePushTransport;

public final class S3PushTransports {

    private S3PushTransports() {
    }

    public static S3PushTransport s3() {
        return new S3FilePushTransport();
    }
}
