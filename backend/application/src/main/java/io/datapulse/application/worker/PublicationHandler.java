package io.datapulse.application.worker;

import io.datapulse.delivery.api.DeliveryDecision;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.delivery.api.RetryPolicy;
import io.datapulse.integrations.api.WebhookPublisher;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class PublicationHandler {

    public enum Outcome { DELIVERED, RETRY, DEAD_LETTER }

    private final WebhookPublisher publisher;
    private final List<String> webhookUrls;
    private final RetryPolicy retryPolicy;
    private final Map<UUID, Integer> failures = new ConcurrentHashMap<>();

    public PublicationHandler(
            WebhookPublisher publisher,
            @Value("${datapulse.publication.webhook-urls}") List<String> webhookUrls,
            @Value("${datapulse.publication.max-attempts}") int maxAttempts
    ) {
        this.publisher = publisher;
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
            failures.remove(event.eventId());
            return Outcome.DELIVERED;
        } catch (WebhookPublisher.PublicationFailedException exception) {
            var attempts = failures.merge(event.eventId(), 1, Integer::sum);
            if (DeliveryDecision.next(retryPolicy, attempts) instanceof DeliveryDecision.DeadLetter) {
                failures.remove(event.eventId());
                return Outcome.DEAD_LETTER;
            }
            return Outcome.RETRY;
        }
    }
}
