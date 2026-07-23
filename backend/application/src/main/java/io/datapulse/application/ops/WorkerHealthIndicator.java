package io.datapulse.application.ops;

import java.time.Clock;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.health.contributor.Health;
import org.springframework.boot.health.contributor.HealthIndicator;
import org.springframework.stereotype.Component;

/**
 * Detects the silent death or hang of the scheduled pipeline worker (P2-I4). Liveness of the
 * JVM says nothing about the worker: a poisoned scheduler thread or a persistently failing
 * tick leaves the API perfectly healthy while the backlog rots. DOWN when the last tick
 * ATTEMPT is stale (scheduler dead/hung) or the last fully successful tick is stale
 * (persistent infrastructure failure). Deliberately NOT part of the liveness group: a worker
 * outage must page an operator, not put the container into a restart loop.
 */
@Component("worker")
public class WorkerHealthIndicator implements HealthIndicator {

    private final WorkerHeartbeat heartbeat;
    private final boolean pipelineEnabled;
    private final long staleAfterMs;
    private final Clock clock;
    private final long bootEpochMs;

    public WorkerHealthIndicator(
            WorkerHeartbeat heartbeat,
            @Value("${datapulse.pipeline.enabled}") boolean pipelineEnabled,
            @Value("${datapulse.pipeline.poll-interval-ms}") long pollIntervalMs,
            @Value("${datapulse.ops.worker-stale-multiplier:10}") long staleMultiplier,
            @Value("${datapulse.ops.worker-stale-floor-ms:30000}") long staleFloorMs) {
        this.heartbeat = heartbeat;
        this.pipelineEnabled = pipelineEnabled;
        this.staleAfterMs = Math.max(staleFloorMs, pollIntervalMs * staleMultiplier);
        this.clock = Clock.systemUTC();
        this.bootEpochMs = clock.millis();
    }

    @Override
    public Health health() {
        if (!pipelineEnabled) {
            // Explicitly disabled by configuration is an operator decision, not a fault; the
            // backlog alerts still fire if the pipeline should have been running.
            return Health.up().withDetail("state", "disabled").build();
        }
        var now = clock.millis();
        var lastAttempt = heartbeat.lastAttemptEpochMs();
        var lastSuccess = heartbeat.lastSuccessEpochMs();
        if (lastAttempt == 0) {
            // Never ticked: grace during startup, DOWN once the first tick is overdue.
            return now - bootEpochMs <= staleAfterMs
                    ? Health.up().withDetail("state", "starting").build()
                    : down("never-ticked", now, lastAttempt, lastSuccess);
        }
        if (now - lastAttempt > staleAfterMs) {
            return down("scheduler-stalled", now, lastAttempt, lastSuccess);
        }
        if (lastSuccess == 0 || now - lastSuccess > staleAfterMs) {
            return down("ticks-failing", now, lastAttempt, lastSuccess);
        }
        return Health.up()
                .withDetail("state", "running")
                .withDetail("lastAttemptAgeMs", now - lastAttempt)
                .withDetail("lastSuccessAgeMs", now - lastSuccess)
                .withDetail("tickFailures", heartbeat.tickFailureCount())
                .build();
    }

    private Health down(String reason, long now, long lastAttempt, long lastSuccess) {
        return Health.down()
                .withDetail("state", reason)
                .withDetail("staleAfterMs", staleAfterMs)
                .withDetail("lastAttemptAgeMs", lastAttempt == 0 ? -1 : now - lastAttempt)
                .withDetail("lastSuccessAgeMs", lastSuccess == 0 ? -1 : now - lastSuccess)
                .withDetail("tickFailures", heartbeat.tickFailureCount())
                .withDetail("lastFailureKind", heartbeat.lastFailureKind())
                .build();
    }
}
