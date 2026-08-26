package io.datapulse.connectors.api;

import io.datapulse.connectors.internal.SmbFilePullTransport;

public final class SmbPullTransports {

    private SmbPullTransports() {
    }

    public static SmbPullTransport smb() {
        return new SmbFilePullTransport();
    }
}
