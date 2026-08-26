package io.datapulse.application.worker;

import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.integrations.api.WebhookPublisher;
import java.util.List;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class PublicationHandler {

    public enum Outcome { DELIVERED, RETRY }

    private final WebhookPublisher publisher;
    private final List<String> webhookUrls;

    public PublicationHandler(
            WebhookPublisher publisher,
            @Value("${datapulse.publication.webhook-urls}") List<String> webhookUrls
    ) {
        this.publisher = publisher;
        this.webhookUrls = List.copyOf(webhookUrls);
    }

    // V0040 moved the retry budget into mdm_api.record_delivery_attempt, the sole write path, so
    // that all three consumers share one definition of "spent" instead of publication having a
    // private one. This handler no longer counts attempts: it reports whether the webhook call
    // succeeded, and the database decides when reporting a failure becomes a dead-letter.
    //
    // Publication's OBSERVABLE behaviour is unchanged on purpose — mdm_delivery.pipeline_retry_budget
    // keeps its budget at 8 and pipeline_retry_delay returns zero for this consumer, so its retry
    // cadence stays exactly what the certified P3-I3 delivery evidence measured. Giving publication
    // real backoff would silently re-time that evidence and is a separate, separately-certified
    // change.
    public Outcome handle(EventEnvelope event) {
        if (webhookUrls.isEmpty()) {
            throw new PublicationNotConfiguredException(
                    "publication is not configured: datapulse.publication.webhook-urls is empty");
        }
        try {
            for (var url : webhookUrls) {
                publisher.publish(url, event);
            }
            return Outcome.DELIVERED;
        } catch (WebhookPublisher.PublicationFailedException exception) {
            return Outcome.RETRY;
        }
    }
}
