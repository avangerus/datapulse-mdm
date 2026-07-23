package io.datapulse.integrations.api;

import io.datapulse.integrations.internal.HttpReachabilityProbe;
import java.time.Duration;

public final class ReachabilityProbes {

    private ReachabilityProbes() {
    }

    public static ReachabilityProbe http(Duration timeout) {
        return new HttpReachabilityProbe(timeout);
    }
}
