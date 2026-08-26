package io.datapulse.connectors.api;

import io.datapulse.connectors.internal.SmbFilePushTransport;

public final class SmbPushTransports {

    private SmbPushTransports() {
    }

    public static SmbPushTransport smb() {
        return new SmbFilePushTransport();
    }
}
