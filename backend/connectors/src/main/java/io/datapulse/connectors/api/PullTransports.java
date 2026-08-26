package io.datapulse.connectors.api;

import io.datapulse.connectors.internal.JdbcPullTransport;

/**
 * Public factories for the Community connector transports. Application code must depend on the
 * {@link PullTransport} SPI, never on transport internals, so Enterprise transports can be added
 * behind the same port.
 */
public final class PullTransports {

    private PullTransports() {
    }

    public static PullTransport jdbc() {
        return new JdbcPullTransport();
    }
}
