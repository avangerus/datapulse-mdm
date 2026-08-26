package io.datapulse.connectors.api;

import io.datapulse.connectors.internal.JdbcWriteTransportImpl;

public final class JdbcWriteTransports {

    private JdbcWriteTransports() {
    }

    public static JdbcWriteTransport jdbc() {
        return new JdbcWriteTransportImpl();
    }
}
