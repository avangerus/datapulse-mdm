package io.datapulse.connectors.api;

import io.datapulse.connectors.internal.SftpFilePushTransport;

public final class FilePushTransports {

    private FilePushTransports() {
    }

    public static FilePushTransport sftp() {
        return new SftpFilePushTransport();
    }
}
