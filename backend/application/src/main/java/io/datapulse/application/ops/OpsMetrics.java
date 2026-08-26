package io.datapulse.application.ops;

import io.datapulse.integrations.api.ReachabilityProbe;
import io.datapulse.integrations.api.ReachabilityProbes;
import io.datapulse.persistence.api.OpsReadPort;
import io.datapulse.persistence.api.Persistence;
import io.datapulse.persistence.api.PoolExhaustedException;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import java.io.File;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Materialises the operational signal surface (P2-I4 outcome A) as Prometheus gauges/counters:
 * worker heartbeat, pipeline backlog, delivery freshness/GC aggregates, DB pool saturation,
 * dependency reachability (database / worker credentials / identity provider) and scratch-disk
 * headroom. DB-backed aggregates come from the read-only V0039 functions on the worker pool.
 *
 * Runs on its OWN small daemon scheduler, deliberately NOT on the shared Spring scheduler:
 * a hung pipeline tick must not stop dependency probes, and vice versa. Every refresh failure
 * is itself observable (counter + last-success epoch), so a silently dying refresher cannot
 * fake a healthy dashboard.
 *
 * Label discipline: only fixed low-cardinality labels (consumer, pool, dependency, outcome).
 * Tenant, consumer-identity, subscription and entity identifiers never become labels.
 */
@Component
public class OpsMetrics implements AutoCloseable {

    private static final Logger log = LoggerFactory.getLogger(OpsMetrics.class);
    private static final List<String> CONSUMERS = List.of("matching", "golden", "publication");

    private final Persistence persistence;
    private final OpsReadPort ops;
    private final WorkerHeartbeat heartbeat;
    private final MeterRegistry registry;
    private final ReachabilityProbe identityProbe;
    private final String identityProbeUrl;
    private final File scratchPath;
    private final long scratchMinFreeBytes;
    private final ScheduledExecutorService scheduler;
    private final Counter refreshFailures;

    private final Map<String, AtomicLong> backlogCount = new ConcurrentHashMap<>();
    private final Map<String, AtomicLong> backlogOldestSeconds = new ConcurrentHashMap<>();
    private final Map<String, AtomicLong> quarantinedEvents = new ConcurrentHashMap<>();
    private final Map<String, AtomicLong> quarantinedOldestSeconds = new ConcurrentHashMap<>();
    private final Map<String, AtomicLong> retryingEvents = new ConcurrentHashMap<>();
    private final AtomicLong subscriptionsActive = new AtomicLong();
    private final AtomicLong freshnessStale = new AtomicLong();
    private final AtomicLong ackFailed = new AtomicLong();
    private final AtomicLong neverInstalled = new AtomicLong();
    private final AtomicLong snapshotsBuilding = new AtomicLong();
    private final AtomicLong buildingOldestSeconds = new AtomicLong();
    private final AtomicLong snapshotsFailed = new AtomicLong();
    private final AtomicLong reclaimedPending = new AtomicLong();
    private final AtomicLong deadLetterEvents = new AtomicLong();
    private final AtomicLong dbSizeBytes = new AtomicLong();
    private final AtomicLong sourceFreshnessTotal = new AtomicLong();
    private final AtomicLong sourceFreshnessStale = new AtomicLong();
    private final AtomicLong sourceFreshnessOldestSeconds = new AtomicLong();
    private final AtomicLong refreshLastSuccessEpoch = new AtomicLong();

    private final AtomicLong databaseUp = new AtomicLong();
    private final AtomicLong workerDatabaseUp = new AtomicLong();
    private final AtomicLong keycloakUp = new AtomicLong();

    public OpsMetrics(
            Persistence persistence,
            OpsReadPort ops,
            WorkerHeartbeat heartbeat,
            WorkerHealthIndicator workerHealth,
            MeterRegistry registry,
            @Value("${datapulse.ops.refresh-interval-ms:15000}") long refreshIntervalMs,
            @Value("${datapulse.ops.dependency-probe-interval-ms:10000}") long dependencyProbeIntervalMs,
            @Value("${spring.security.oauth2.resourceserver.jwt.jwk-set-uri:}") String jwkSetUri,
            @Value("${spring.security.oauth2.resourceserver.jwt.issuer-uri:}") String issuerUri,
            @Value("${datapulse.ops.scratch-path:/tmp}") String scratchPath,
            @Value("${datapulse.ops.scratch-min-free-bytes:16777216}") long scratchMinFreeBytes) {
        this.persistence = persistence;
        this.ops = ops;
        this.heartbeat = heartbeat;
        this.registry = registry;
        this.identityProbe = ReachabilityProbes.http(Duration.ofSeconds(3));
        this.identityProbeUrl = !jwkSetUri.isBlank() ? jwkSetUri
                : (!issuerUri.isBlank() ? issuerUri.replaceAll("/$", "") + "/.well-known/openid-configuration" : "");
        this.scratchPath = new File(scratchPath);
        this.scratchMinFreeBytes = scratchMinFreeBytes;
        this.refreshFailures = Counter.builder("datapulse.ops.refresh.failures")
                .description("Failed observability refresh sweeps (the refresher itself is observable)")
                .register(registry);
        // Numeric mirror of the "worker" health contributor: the alert rule and the health
        // endpoint can never disagree, because both evaluate the SAME indicator.
        Gauge.builder("datapulse.worker.healthy", workerHealth,
                        indicator -> {
                            var health = indicator.health();
                            return health != null && "UP".equals(health.getStatus().getCode()) ? 1 : 0;
                        })
                .description("1 while the pipeline worker heartbeat is healthy (mirrors the worker health contributor)")
                .register(registry);
        registerGauges();
        this.scheduler = Executors.newScheduledThreadPool(2, runnable -> {
            var thread = new Thread(runnable, "datapulse-ops-metrics");
            thread.setDaemon(true);
            return thread;
        });
        scheduler.scheduleWithFixedDelay(this::refreshSafely, 2000, refreshIntervalMs, TimeUnit.MILLISECONDS);
        scheduler.scheduleWithFixedDelay(this::probeDependencies, 1000, dependencyProbeIntervalMs, TimeUnit.MILLISECONDS);
    }

    private void registerGauges() {
        Gauge.builder("datapulse.worker.last.attempt.epoch.seconds", heartbeat, h -> h.lastAttemptEpochMs() / 1000.0)
                .description("Epoch seconds of the last pipeline tick attempt (0 = never)").register(registry);
        Gauge.builder("datapulse.worker.last.success.epoch.seconds", heartbeat, h -> h.lastSuccessEpochMs() / 1000.0)
                .description("Epoch seconds of the last fully successful pipeline tick (0 = never)").register(registry);
        Gauge.builder("datapulse.worker.tick.failures", heartbeat, WorkerHeartbeat::tickFailureCount)
                .description("Total failed pipeline ticks since start").register(registry);
        for (var consumer : CONSUMERS) {
            var count = backlogCount.computeIfAbsent(consumer, key -> new AtomicLong());
            var oldest = backlogOldestSeconds.computeIfAbsent(consumer, key -> new AtomicLong());
            Gauge.builder("datapulse.pipeline.backlog.events", count, AtomicLong::get)
                    .tag("consumer", consumer)
                    .description("Outbox events not yet delivered or dead-lettered for this consumer").register(registry);
            Gauge.builder("datapulse.pipeline.backlog.oldest.seconds", oldest, AtomicLong::get)
                    .tag("consumer", consumer)
                    .description("Age of the oldest actionable backlog event for this consumer").register(registry);
            // V0040 terminal quarantine. Cardinality stays fixed at 3 consumers; the event and
            // tenant identifiers behind these counts are reachable only through the tenant-bound
            // operator inventory, never as a label.
            var quarantined = quarantinedEvents.computeIfAbsent(consumer, key -> new AtomicLong());
            var quarantinedOldest = quarantinedOldestSeconds.computeIfAbsent(consumer, key -> new AtomicLong());
            var retrying = retryingEvents.computeIfAbsent(consumer, key -> new AtomicLong());
            Gauge.builder("datapulse.pipeline.quarantined.events", quarantined, AtomicLong::get)
                    .tag("consumer", consumer)
                    .description("Events held in terminal quarantine after spending their retry budget — awaiting an operator redrive")
                    .register(registry);
            Gauge.builder("datapulse.pipeline.quarantined.oldest.seconds", quarantinedOldest, AtomicLong::get)
                    .tag("consumer", consumer)
                    .description("Age of the oldest quarantined event; a rising value means nobody is triaging")
                    .register(registry);
            Gauge.builder("datapulse.pipeline.retrying.events", retrying, AtomicLong::get)
                    .tag("consumer", consumer)
                    .description("Actionable events that have already failed at least once — the signal that precedes a quarantine")
                    .register(registry);
        }
        Gauge.builder("datapulse.delivery.subscriptions.active", subscriptionsActive, AtomicLong::get).register(registry);
        Gauge.builder("datapulse.delivery.freshness.stale", freshnessStale, AtomicLong::get)
                .description("Active subscriptions whose effective installed snapshot is older than its freshness target").register(registry);
        Gauge.builder("datapulse.delivery.ack.failed", ackFailed, AtomicLong::get)
                .description("Active subscriptions whose effective acknowledgement is FAILED").register(registry);
        Gauge.builder("datapulse.delivery.never.installed", neverInstalled, AtomicLong::get).register(registry);
        Gauge.builder("datapulse.delivery.snapshots.building", snapshotsBuilding, AtomicLong::get).register(registry);
        Gauge.builder("datapulse.delivery.snapshots.building.oldest.seconds", buildingOldestSeconds, AtomicLong::get)
                .description("Age of the oldest snapshot still BUILDING (a stuck build keeps growing)").register(registry);
        Gauge.builder("datapulse.delivery.snapshots.failed", snapshotsFailed, AtomicLong::get).register(registry);
        Gauge.builder("datapulse.delivery.reclaimed.pending.cleanup", reclaimedPending, AtomicLong::get)
                .description("RECLAIMED snapshots with residual payload (bounded-GC work queue depth)").register(registry);
        // This legacy gauge is intentionally publication-only. Matching and golden quarantine
        // use datapulse.pipeline.quarantined.events{consumer}; keeping the old gauge narrow avoids
        // making a non-publication failure page the publication SLO.
        Gauge.builder("datapulse.delivery.dead.letter.events", deadLetterEvents, AtomicLong::get)
                .description("Distinct currently-quarantined publication triples — must stay 0").register(registry);
        Gauge.builder("datapulse.db.size.bytes", dbSizeBytes, AtomicLong::get).register(registry);
        Gauge.builder("datapulse.connectors.source.freshness.total", sourceFreshnessTotal, AtomicLong::get)
                .description("Active JDBC-pull sources with a freshness expectation").register(registry);
        Gauge.builder("datapulse.connectors.source.freshness.stale", sourceFreshnessStale, AtomicLong::get)
                .description("Sources whose data is older than the operator's freshness expectation — must stay 0")
                .register(registry);
        Gauge.builder("datapulse.connectors.source.freshness.oldest.seconds", sourceFreshnessOldestSeconds, AtomicLong::get)
                .description("Age of the oldest stale source; a rising value means nobody is triaging")
                .register(registry);
        Gauge.builder("datapulse.ops.refresh.last.success.epoch.seconds", refreshLastSuccessEpoch, AtomicLong::get)
                .description("Epoch seconds of the last successful observability refresh sweep").register(registry);

        for (var stats : persistence.poolStats()) {
            var pool = stats.pool();
            Gauge.builder("datapulse.db.pool.capacity", persistence,
                            p -> poolStat(p, pool).capacity()).tag("pool", pool).register(registry);
            Gauge.builder("datapulse.db.pool.available", persistence,
                            p -> poolStat(p, pool).available()).tag("pool", pool).register(registry);
            io.micrometer.core.instrument.FunctionCounter.builder("datapulse.db.pool.exhausted", persistence,
                            p -> poolStat(p, pool).exhaustedTimeouts()).tag("pool", pool)
                    .description("Borrow attempts that timed out with the pool saturated").register(registry);
        }

        Gauge.builder("datapulse.dependency.up", databaseUp, AtomicLong::get)
                .tag("dependency", "database").register(registry);
        Gauge.builder("datapulse.dependency.up", workerDatabaseUp, AtomicLong::get)
                .tag("dependency", "database-worker").register(registry);
        Gauge.builder("datapulse.dependency.up", keycloakUp, AtomicLong::get)
                .tag("dependency", "keycloak").register(registry);

        Gauge.builder("datapulse.scratch.disk.free.bytes", scratchPath, File::getUsableSpace).register(registry);
        Gauge.builder("datapulse.scratch.disk.total.bytes", scratchPath, File::getTotalSpace).register(registry);
    }

    private static io.datapulse.persistence.api.PoolStats poolStat(Persistence persistence, String pool) {
        for (var stats : persistence.poolStats()) {
            if (stats.pool().equals(pool)) {
                return stats;
            }
        }
        return new io.datapulse.persistence.api.PoolStats(pool, 0, 0, 0);
    }

    private void refreshSafely() {
        try {
            for (var entry : ops.pipelineBacklog()) {
                backlogCount.computeIfAbsent(entry.consumer(), key -> new AtomicLong()).set(entry.backlogCount());
                backlogOldestSeconds.computeIfAbsent(entry.consumer(), key -> new AtomicLong())
                        .set(Math.round(entry.oldestAgeSeconds()));
            }
            for (var entry : ops.pipelineQuarantine()) {
                quarantinedEvents.computeIfAbsent(entry.consumer(), key -> new AtomicLong()).set(entry.quarantinedEvents());
                quarantinedOldestSeconds.computeIfAbsent(entry.consumer(), key -> new AtomicLong())
                        .set(Math.round(entry.oldestQuarantinedSeconds()));
                retryingEvents.computeIfAbsent(entry.consumer(), key -> new AtomicLong()).set(entry.retryingEvents());
            }
            var summary = ops.deliverySummary();
            subscriptionsActive.set(summary.subscriptionsActive());
            freshnessStale.set(summary.freshnessStale());
            ackFailed.set(summary.ackFailed());
            neverInstalled.set(summary.neverInstalled());
            snapshotsBuilding.set(summary.snapshotsBuilding());
            buildingOldestSeconds.set(Math.round(summary.buildingOldestAgeSeconds()));
            snapshotsFailed.set(summary.snapshotsFailed());
            reclaimedPending.set(summary.reclaimedPendingCleanup());
            deadLetterEvents.set(summary.deadLetterEvents());
            dbSizeBytes.set(summary.dbSizeBytes());
            var freshness = ops.sourceFreshness();
            sourceFreshnessTotal.set(freshness.sourcesTotal());
            sourceFreshnessStale.set(freshness.staleSources());
            sourceFreshnessOldestSeconds.set(Math.round(freshness.oldestStaleSeconds()));
            refreshLastSuccessEpoch.set(System.currentTimeMillis() / 1000);
        } catch (RuntimeException exception) {
            refreshFailures.increment();
            log.warn("observability refresh sweep failed: {}", exception.getClass().getSimpleName());
        }
    }

    private void probeDependencies() {
        databaseUp.set(probeDatabase(persistence::probeRuntimeDatabase));
        workerDatabaseUp.set(probeDatabase(persistence::probeWorkerDatabase));
        keycloakUp.set(probeIdentityProvider());
    }

    private long probeDatabase(Runnable probe) {
        try {
            probe.run();
            return 1;
        } catch (PoolExhaustedException exception) {
            // Unreachable by design (probes bypass the pools) but classified defensively:
            // saturation is not "database down".
            return 1;
        } catch (RuntimeException exception) {
            return 0;
        }
    }

    private long probeIdentityProvider() {
        if (identityProbeUrl.isBlank()) {
            return 0;
        }
        return identityProbe.isReachable(identityProbeUrl) ? 1 : 0;
    }

    public boolean databaseHealthy() {
        return databaseUp.get() == 1 && workerDatabaseUp.get() == 1;
    }

    public boolean keycloakHealthy() {
        return keycloakUp.get() == 1;
    }

    public String identityProbeUrl() {
        return identityProbeUrl;
    }

    public File scratchPath() {
        return scratchPath;
    }

    public long scratchMinFreeBytes() {
        return scratchMinFreeBytes;
    }

    @Override
    public void close() {
        scheduler.shutdownNow();
    }
}
