package io.datapulse.application.worker;

import io.datapulse.application.service.ConnectorService;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ConnectorSchedulerPort;
import io.micrometer.core.instrument.MeterRegistry;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/**
 * In-process connector scheduler. Each tick asks the database for due JDBC-pull source objects and
 * enqueues one idempotent {@code connector.run.due.v1} per schedule window. The database owns the
 * due predicate and the unfinished-event guard; the application never decides "due" itself.
 */
@Component
@ConditionalOnProperty(name = "datapulse.connectors.enabled", havingValue = "true", matchIfMissing = true)
public class ConnectorScheduler {

    private static final Logger log = LoggerFactory.getLogger(ConnectorScheduler.class);

    private final ConnectorSchedulerPort due;
    private final ConnectorService connectors;
    private final MeterRegistry meters;

    public ConnectorScheduler(ConnectorSchedulerPort due, ConnectorService connectors, MeterRegistry meters) {
        this.due = due;
        this.connectors = connectors;
        this.meters = meters;
    }

    @Scheduled(fixedDelayString = "${datapulse.connectors.poll-interval-ms}")
    public void poll() {
        var now = Instant.now();
        for (var source : due.listDue()) {
            var window = Math.max(1, source.scheduleSeconds());
            var tick = now.getEpochSecond() / window;
            var key = UUID.nameUUIDFromBytes(
                    (source.sourceObjectId() + "|" + tick).getBytes(StandardCharsets.UTF_8));
            var context = new CommandContext(
                    source.tenantId(),
                    "connector-scheduler",
                    UUID.randomUUID(),
                    UUID.randomUUID(),
                    now
            );
            try {
                connectors.enqueueRun(context, key, source.sourceObjectId(), "scheduled connector pull");
                meters.counter("datapulse.connectors.scheduled.enqueued").increment();
            } catch (RuntimeException exception) {
                log.warn("connector scheduler failed to enqueue source object {}: {}",
                        source.sourceObjectId(), exception.getMessage());
                meters.counter("datapulse.connectors.scheduled.failures").increment();
            }
        }
    }
}
