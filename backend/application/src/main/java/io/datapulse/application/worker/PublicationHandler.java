package io.datapulse.application.worker;

import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.DeliveryDecision;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.delivery.api.OutboxReadPort;
import io.datapulse.delivery.api.RetryPolicy;
import io.datapulse.integrations.api.WebhookPublisher;
import java.time.Duration;
import java.util.List;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class PublicationHandler {

    public enum Outcome { DELIVERED, RETRY, DEAD_LETTER }

    private final WebhookPublisher publisher;
    private final OutboxReadPort outbox;
    private final List<String> webhookUrls;
    private final RetryPolicy retryPolicy;

    public PublicationHandler(
            WebhookPublisher publisher,
            OutboxReadPort outbox,
            @Value("${datapulse.publication.webhook-urls}") List<String> webhookUrls,
            @Value("${datapulse.publication.max-attempts}") int maxAttempts
    ) {
        this.publisher = publisher;
        this.outbox = outbox;
        this.webhookUrls = List.copyOf(webhookUrls);
        this.retryPolicy = new RetryPolicy(maxAttempts, Duration.ofSeconds(1), 2.0);
    }

    public Outcome handle(EventEnvelope event) {
        if (webhookUrls.isEmpty()) {
            return Outcome.DELIVERED;
        }
        try {
            for (var url : webhookUrls) {
                publisher.publish(url, event);
            }
            return Outcome.DELIVERED;
        } catch (WebhookPublisher.PublicationFailedException exception) {
            var failedAttempts = outbox.failedAttemptCount(event.tenantId(), event.eventId(), ConsumerNames.PUBLICATION) + 1;
            if (DeliveryDecision.next(retryPolicy, failedAttempts) instanceof DeliveryDecision.DeadLetter) {
                return Outcome.DEAD_LETTER;
            }
            return Outcome.RETRY;
        }
    }
}
