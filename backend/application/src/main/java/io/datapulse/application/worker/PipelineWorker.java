package io.datapulse.application.worker;

import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.delivery.api.OutboxReadPort;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name = "datapulse.pipeline.enabled", havingValue = "true")
public class PipelineWorker {

    private static final Logger log = LoggerFactory.getLogger(PipelineWorker.class);

    private final OutboxReadPort outbox;
    private final MatchingHandler matching;
    private final GoldenHandler golden;
    private final PublicationHandler publication;
    private final int batchSize;

    public PipelineWorker(
            OutboxReadPort outbox,
            MatchingHandler matching,
            GoldenHandler golden,
            PublicationHandler publication,
            @Value("${datapulse.pipeline.batch-size}") int batchSize
    ) {
        this.outbox = outbox;
        this.matching = matching;
        this.golden = golden;
        this.publication = publication;
        this.batchSize = batchSize;
    }

    @Scheduled(fixedDelayString = "${datapulse.pipeline.poll-interval-ms}")
    public void poll() {
        drain(ConsumerNames.MATCHING, matching::handle);
        drain(ConsumerNames.GOLDEN, golden::handle);
        drainPublication();
    }

    private void drain(String consumer, java.util.function.Consumer<EventEnvelope> handler) {
        for (var event : outbox.claim(consumer, batchSize)) {
            try {
                handler.accept(event);
                acknowledge(event, consumer, "delivered", null);
            } catch (RuntimeException exception) {
                log.warn("consumer {} failed on event {}: {}", consumer, event.eventId(), exception.getMessage());
                acknowledge(event, consumer, "retryable-failure", exception.getClass().getSimpleName());
            }
        }
    }

    private void drainPublication() {
        for (var event : outbox.claim(ConsumerNames.PUBLICATION, batchSize)) {
            var outcome = publication.handle(event);
            switch (outcome) {
                case DELIVERED -> acknowledge(event, ConsumerNames.PUBLICATION, "delivered", null);
                case RETRY -> acknowledge(event, ConsumerNames.PUBLICATION, "retryable-failure", "webhook-failure");
                case DEAD_LETTER -> acknowledge(event, ConsumerNames.PUBLICATION, "dead-lettered", "retry-budget-exhausted");
            }
        }
    }

    private void acknowledge(EventEnvelope event, String consumer, String status, String errorCode) {
        try {
            outbox.recordAttempt(event.tenantId(), event.eventId(), consumer, 0, status, errorCode);
        } catch (RuntimeException exception) {
            log.error("cannot record delivery attempt for event {}: {}", event.eventId(), exception.getMessage());
        }
    }
}
