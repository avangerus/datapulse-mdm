package io.datapulse.connectors.api;

import io.datapulse.connectors.internal.RestPullTransportImpl;

public final class RestPullTransports {

    private RestPullTransports() {
    }

    public static RestPullTransport rest() {
        return new RestPullTransportImpl();
    }
}
