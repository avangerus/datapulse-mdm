package io.datapulse.integrations.internal;

import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.integrations.api.WebhookPublisher;
import io.datapulse.kernel.CanonicalJson;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;

public final class HttpWebhookPublisher implements WebhookPublisher {

    private final HttpClient client;
    private final Duration timeout;

    public HttpWebhookPublisher(Duration timeout) {
        this.timeout = timeout;
        this.client = HttpClient.newBuilder().connectTimeout(timeout).build();
    }

    @Override
    public void publish(String url, EventEnvelope event) {
        var body = CanonicalJson.write(toJson(event));
        var request = HttpRequest.newBuilder(URI.create(url))
                .timeout(timeout)
                .header("Content-Type", "application/json")
                .header("X-DataPulse-Event", event.eventType())
                .header("X-DataPulse-Event-Id", event.eventId().toString())
                .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                .build();
        try {
            var response = client.send(request, HttpResponse.BodyHandlers.discarding());
            if (response.statusCode() < 200 || response.statusCode() >= 300) {
                throw new PublicationFailedException("Webhook " + url + " answered " + response.statusCode());
            }
        } catch (java.io.IOException exception) {
            throw new PublicationFailedException("Webhook " + url + " is unreachable", exception);
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            throw new PublicationFailedException("Webhook publication interrupted", exception);
        }
    }

    private static LinkedHashMap<String, Object> toJson(EventEnvelope event) {
        var json = new LinkedHashMap<String, Object>();
        json.put("eventId", event.eventId().toString());
        json.put("eventType", event.eventType());
        json.put("tenantId", event.tenantId().value().toString());
        json.put("aggregateId", event.aggregateId().value().toString());
        json.put("aggregateVersion", event.aggregateVersion());
        json.put("occurredAt", event.occurredAt().toString());
        json.put("correlationId", event.correlationId().toString());
        json.put("causationId", event.causationId().toString());
        json.put("payload", event.payload());
        return json;
    }
}
