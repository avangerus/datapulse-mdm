package io.datapulse.connectors.api;

import io.datapulse.connectors.internal.SftpFilePullTransport;

public final class FilePullTransports {

    private FilePullTransports() {
    }

    public static FilePullTransport sftp() {
        return new SftpFilePullTransport();
    }
}
