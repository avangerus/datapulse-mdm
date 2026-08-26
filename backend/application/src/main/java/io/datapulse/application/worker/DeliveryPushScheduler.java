package io.datapulse.application.worker;

import io.datapulse.application.service.DeliveryService;
import io.datapulse.kernel.CommandContext;
import io.datapulse.persistence.api.DeliveryPushPort;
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
 * In-process managed push scheduler. Each tick asks the database for (channel, latest validated
 * READY snapshot) pairs that still need a push and enqueues one idempotent
 * {@code delivery.push.due.v1} per snapshot attempt window. The database owns the due predicate
 * and the unfinished-event guard; a failed attempt becomes due again with a new attempt key, so
 * the push is automatically redriven until the pipeline budget dead-letters it.
 */
@Component
@ConditionalOnProperty(name = "datapulse.connectors.enabled", havingValue = "true", matchIfMissing = true)
public class DeliveryPushScheduler {

    private static final Logger log = LoggerFactory.getLogger(DeliveryPushScheduler.class);

    private final DeliveryPushPort due;
    private final DeliveryService delivery;
    private final MeterRegistry meters;

    public DeliveryPushScheduler(DeliveryPushPort due, DeliveryService delivery, MeterRegistry meters) {
        this.due = due;
        this.delivery = delivery;
        this.meters = meters;
    }

    @Scheduled(fixedDelayString = "${datapulse.connectors.poll-interval-ms}")
    public void poll() {
        for (var item : due.listDue()) {
            var key = UUID.nameUUIDFromBytes((item.subscriptionId() + "|" + item.snapshotId() + "|" + item.attemptCount())
                    .getBytes(StandardCharsets.UTF_8));
            var context = new CommandContext(
                    item.tenantId(),
                    "delivery-push-scheduler",
                    UUID.randomUUID(),
                    UUID.randomUUID(),
                    Instant.now()
            );
            try {
                delivery.enqueuePush(context, key, item.subscriptionId(), "scheduled delivery push");
                meters.counter("datapulse.delivery.push.scheduled.enqueued").increment();
            } catch (RuntimeException exception) {
                log.warn("delivery push scheduler failed to enqueue subscription {}: {}",
                        item.subscriptionId(), exception.getMessage());
                meters.counter("datapulse.delivery.push.scheduled.failures").increment();
            }
        }
    }
}
