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
    private final ConnectorPullHandler connectorPull;
    private final DeliveryPushHandler deliveryPush;
    private final PipelineFailureClassifier classifier;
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
            ConnectorPullHandler connectorPull,
            DeliveryPushHandler deliveryPush,
            PipelineFailureClassifier classifier,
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
        this.connectorPull = connectorPull;
        this.deliveryPush = deliveryPush;
        this.classifier = classifier;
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
            drain(ConsumerNames.CONNECTOR_PULL, connectorPull::handle);
            drain(ConsumerNames.DELIVERY_PUSH, deliveryPush::handle);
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
                try {
                    handler.accept(event);
                } catch (RuntimeException exception) {
                    var classification = classifier.classify(exception);
                    log.warn("consumer {} failed on event {} ({}): {}",
                            consumer, event.eventId(), classification.errorCode(), exception.getMessage());
                    // Only the handler belongs in the event-failure classifier. A successful
                    // handler followed by a failed ACK must not be turned into a retryable event
                    // attempt: the business side effect may already be committed. The ACK error
                    // propagates to poll(), which marks the worker unhealthy and retries safely
                    // through the deterministic command idempotency key.
                    acknowledge(event, consumer, "retryable-failure", classification.errorCode(),
                            classification.failureClass().wireName());
                    countProcessed(consumer, "retryable-failure");
                    countFailure(consumer, classification);
                    continue;
                }
                acknowledge(event, consumer, "delivered", null, null);
                countProcessed(consumer, "delivered");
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
                    case DELIVERED -> acknowledge(event, ConsumerNames.PUBLICATION, "delivered", null, null);
                    // A webhook that refuses THIS event is event-class: that is what preserves
                    // publication's certified budget of 8 followed by a dead-letter. Calling it
                    // infrastructure would exempt it from the budget and make publication retry
                    // for ever — a regression of already-accepted P3-I3 behaviour.
                    case RETRY -> acknowledge(event, ConsumerNames.PUBLICATION, "retryable-failure", "webhook-failure",
                            PipelineFailureClassifier.FailureClass.EVENT.wireName());
                }
                meters.counter("datapulse.publication.outcomes", "outcome", outcome.name().toLowerCase()).increment();
            } finally {
                clearEventContext();
            }
        }
    }

    // The status here is what the WORKER reported, not what the database derived: whether a
    // reported failure became a quarantine is answered by datapulse.pipeline.quarantined.events,
    // which is read straight from the log of record instead of from the worker's intent.
    private void countProcessed(String consumer, String status) {
        meters.counter("datapulse.pipeline.processed", "consumer", consumer, "status", status).increment();
    }

    // Fixed, low-cardinality labels only: consumer (3 values) x classification (2 values).
    private void countFailure(String consumer, PipelineFailureClassifier.Classification classification) {
        meters.counter("datapulse.pipeline.failures",
                "consumer", consumer,
                "classification", classification.failureClass().wireName()).increment();
        if (!classification.recognised()) {
            // The classifier's ignorance must be an alertable signal, never silence: an
            // unrecognised failure defaults to infrastructure, which does not spend the event
            // budget, so without this counter a new exception type could quietly restore the very
            // unbounded-retry behaviour this correction removes.
            meters.counter("datapulse.pipeline.unclassified.failures").increment();
        }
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

    // A failure to RECORD the attempt is no longer swallowed. Once the retry budget is derived
    // from the attempt log, an acknowledgement that silently disappears means the budget never
    // advances and the poison event survives the whole correction. Letting it propagate reaches
    // poll()'s fence, which marks the heartbeat FAILED — an observable, alertable state — and the
    // next tick retries; the deterministic idempotency key makes re-running the handler safe.
    private void acknowledge(EventEnvelope event, String consumer, String status, String errorCode, String failureClass) {
        outbox.recordAttempt(event.tenantId(), event.eventId(), consumer, status, errorCode, event.claimId(), failureClass);
    }
}
