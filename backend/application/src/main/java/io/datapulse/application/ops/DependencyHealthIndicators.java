package io.datapulse.application.ops;

import org.springframework.boot.health.contributor.Health;
import org.springframework.boot.health.contributor.HealthIndicator;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * Health views over the cached dependency probes of {@link OpsMetrics} (P2-I4). The probes
 * run out-of-pool on their own scheduler, so these indicators answer instantly and a
 * saturated connection pool can never masquerade as "database down". A real database or
 * identity-provider outage flips the matching indicator (and its Prometheus gauge) within
 * one probe interval — two distinct, alertable signals.
 */
@Configuration(proxyBeanMethods = false)
class DependencyHealthIndicators {

    @Bean
    HealthIndicator database(OpsMetrics opsMetrics) {
        return () -> opsMetrics.databaseHealthy()
                ? Health.up().build()
                : Health.down().withDetail("probe", "out-of-pool SELECT 1 failed").build();
    }

    @Bean
    HealthIndicator keycloak(OpsMetrics opsMetrics) {
        return () -> opsMetrics.keycloakHealthy()
                ? Health.up().withDetail("probe", opsMetrics.identityProbeUrl()).build()
                : Health.down().withDetail("probe", opsMetrics.identityProbeUrl()).build();
    }

    @Bean
    HealthIndicator scratchDisk(OpsMetrics opsMetrics) {
        return () -> {
            var scratch = opsMetrics.scratchPath();
            var free = scratch.getUsableSpace();
            var health = free >= opsMetrics.scratchMinFreeBytes() ? Health.up() : Health.down();
            return health
                    .withDetail("path", scratch.getPath())
                    .withDetail("freeBytes", free)
                    .withDetail("totalBytes", scratch.getTotalSpace())
                    .withDetail("minFreeBytes", opsMetrics.scratchMinFreeBytes())
                    .build();
        };
    }
}
