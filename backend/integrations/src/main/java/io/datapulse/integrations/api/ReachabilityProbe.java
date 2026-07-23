package io.datapulse.integrations.api;

/**
 * Boolean liveness probe of an external HTTP dependency (P2-I4 observability). Network I/O is
 * an integrations capability, so the probe lives here; the application layer only consumes
 * the answer (e.g. the identity-provider health gauge).
 */
@FunctionalInterface
public interface ReachabilityProbe {

    /** True when the URL answers a successful (2xx/3xx) response within the probe's timeout. */
    boolean isReachable(String url);
}
