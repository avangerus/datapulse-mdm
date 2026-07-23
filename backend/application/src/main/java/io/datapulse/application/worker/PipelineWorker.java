package io.datapulse.application.worker;

import io.datapulse.application.ops.WorkerHeartbeat;
import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.delivery.api.OutboxReadPort;
import io.datapulse.persistence.api.DeliveryReadPort;
import io.datapulse.persistence.api.OverrideReadPort;
import io.micrometer.core.instrument.MeterRegistry;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name = "datapulse.pipeline.enabled", havingValue = "true")
public class PipelineWorker {

    private static final Logger log = LoggerFactory.getLogger(PipelineWorker.class);

    private final OutboxReadPort outbox;
    private final OverrideReadPort overrides;
    private final DeliveryReadPort delivery;
    private final MatchingHandler matching;
    private final GoldenHandler golden;
    private final PublicationHandler publication;
    private final WorkerHeartbeat heartbeat;
    private final MeterRegistry meters;
    private final int batchSize;

    public PipelineWorker(
            OutboxReadPort outbox,
            OverrideReadPort overrides,
            DeliveryReadPort delivery,
            MatchingHandler matching,
            GoldenHandler golden,
            PublicationHandler publication,
            WorkerHeartbeat heartbeat,
            MeterRegistry meters,
            @Value("${datapulse.pipeline.batch-size}") int batchSize
    ) {
        this.outbox = outbox;
        this.overrides = overrides;
        this.delivery = delivery;
        this.matching = matching;
        this.golden = golden;
        this.publication = publication;
        this.heartbeat = heartbeat;
        this.meters = meters;
        this.batchSize = batchSize;
    }

    // The whole tick is fenced: an infrastructure failure (claim, acknowledgement, publication
    // outcome recording) marks the heartbeat FAILED — making the previously silent worker death
    // an observable, alertable state — and never poisons the scheduler. Success is recorded only
    // after EVERY stage of the tick completed. (P2-I4)
    @Scheduled(fixedDelayString = "${datapulse.pipeline.poll-interval-ms}")
    public void poll() {
        heartbeat.tickStarted();
        try {
            expireOverrides();
            reclaimSnapshots();
            drain(ConsumerNames.MATCHING, matching::handle);
            drain(ConsumerNames.GOLDEN, golden::handle);
            drainPublication();
            heartbeat.tickSucceeded();
        } catch (RuntimeException exception) {
            heartbeat.tickFailed(exception);
            log.error("pipeline tick failed: {}: {}", exception.getClass().getSimpleName(), exception.getMessage());
        }
    }

    private void expireOverrides() {
        try {
            var expired = overrides.expireOverdueOverrides(batchSize);
            if (expired > 0) {
                log.info("expired {} manual overrides past validUntil", expired);
            }
        } catch (RuntimeException exception) {
            log.warn("manual override expiry sweep failed: {}", exception.getMessage());
        }
    }

    // P3-I3-S3a: bounded retention garbage collection of published delivery snapshots, driven by
    // the SAME existing tick as the override-expiry sweep (no separate scheduler or cadence
    // config). Every protection (current / N previous generations / latest-INSTALLED / published
    // retention guarantee) lives in mdm_api.reclaim_delivery_snapshots itself; a failed sweep is
    // logged and retried on the next tick.
    private void reclaimSnapshots() {
        try {
            var reclaimed = delivery.reclaimEligibleSnapshots(batchSize);
            if (reclaimed > 0) {
                log.info("reclaimed {} delivery snapshot generations past their retention guarantee", reclaimed);
            }
        } catch (RuntimeException exception) {
            log.warn("delivery snapshot retention sweep failed: {}", exception.getMessage());
        }
    }

    private void drain(String consumer, java.util.function.Consumer<EventEnvelope> handler) {
        for (var event : outbox.claim(consumer, batchSize)) {
            eventContext(event, consumer);
            try {
                handler.accept(event);
                acknowledge(event, consumer, "delivered", null);
                countProcessed(consumer, "delivered");
            } catch (RuntimeException exception) {
                log.warn("consumer {} failed on event {}: {}", consumer, event.eventId(), exception.getMessage());
                acknowledge(event, consumer, "retryable-failure", exception.getClass().getSimpleName());
                countProcessed(consumer, "retryable-failure");
            } finally {
                clearEventContext();
            }
        }
    }

    private void drainPublication() {
        for (var event : outbox.claim(ConsumerNames.PUBLICATION, batchSize)) {
            eventContext(event, ConsumerNames.PUBLICATION);
            try {
                var outcome = publication.handle(event);
                switch (outcome) {
                    case DELIVERED -> acknowledge(event, ConsumerNames.PUBLICATION, "delivered", null);
                    case RETRY -> acknowledge(event, ConsumerNames.PUBLICATION, "retryable-failure", "webhook-failure");
                    case DEAD_LETTER -> acknowledge(event, ConsumerNames.PUBLICATION, "dead-lettered", "retry-budget-exhausted");
                }
                meters.counter("datapulse.publication.outcomes", "outcome", outcome.name().toLowerCase()).increment();
            } finally {
                clearEventContext();
            }
        }
    }

    private void countProcessed(String consumer, String status) {
        meters.counter("datapulse.pipeline.processed", "consumer", consumer, "status", status).increment();
    }

    // Worker-side diagnostic context: log lines emitted while handling an event carry the same
    // correlationId the originating HTTP request logged, plus the event/consumer identity, so an
    // operator can follow one business change end to end across HTTP, worker and audit. MDC only —
    // identifiers never become metric labels.
    private static void eventContext(EventEnvelope event, String consumer) {
        MDC.put("correlationId", String.valueOf(event.correlationId()));
        MDC.put("tenantId", event.tenantId().value().toString());
        MDC.put("eventId", event.eventId().toString());
        MDC.put("consumer", consumer);
    }

    private static void clearEventContext() {
        MDC.remove("correlationId");
        MDC.remove("tenantId");
        MDC.remove("eventId");
        MDC.remove("consumer");
    }

    private void acknowledge(EventEnvelope event, String consumer, String status, String errorCode) {
        try {
            outbox.recordAttempt(event.tenantId(), event.eventId(), consumer, 0, status, errorCode);
        } catch (RuntimeException exception) {
            log.error("cannot record delivery attempt for event {}: {}", event.eventId(), exception.getMessage());
        }
    }
}
