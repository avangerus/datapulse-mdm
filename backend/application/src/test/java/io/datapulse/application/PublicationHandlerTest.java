package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import io.datapulse.application.worker.PublicationNotConfiguredException;
import io.datapulse.application.worker.PublicationHandler;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.integrations.api.WebhookPublisher;
import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

/**
 * V0040 moved the retry budget out of this handler and into
 * {@code mdm_api.record_delivery_attempt}, so that all three consumers share ONE definition of
 * "budget spent" instead of publication owning a private one that counted every
 * {@code retryable-failure} ever recorded (which, after a redrive, would have dead-lettered
 * immediately and disagreed with the log).
 *
 * <p>What is left to unit-test here is exactly what the handler still decides: whether the webhook
 * call succeeded. The budget itself is proven where it now lives — against a real database, by
 * {@code tools/delivery-v0040-upgrade.mjs} and the poison-event chaos scenario.
 */
final class PublicationHandlerTest {

    private static EventEnvelope event() {
        return new EventEnvelope(
                UUID.randomUUID(),
                "golden-record.published.v1",
                new TenantId(UUID.randomUUID()),
                "master-entity",
                new EntityId(UUID.randomUUID()),
                1,
                Instant.parse("2026-07-10T12:00:00Z"),
                UUID.randomUUID(),
                UUID.randomUUID(),
                Map.of()
        );
    }

    @Test
    void failsLoudWhenNoWebhooksConfigured() {
        var handler = new PublicationHandler((url, published) -> {
            throw new WebhookPublisher.PublicationFailedException("must not be called");
        }, List.of());

        assertThrows(PublicationNotConfiguredException.class, () -> handler.handle(event()));
    }

    @Test
    void deliversToEveryConfiguredWebhook() {
        var calls = new AtomicInteger();
        var handler = new PublicationHandler(
                (url, published) -> calls.incrementAndGet(),
                List.of("https://a.invalid", "https://b.invalid"));

        assertEquals(PublicationHandler.Outcome.DELIVERED, handler.handle(event()));
        assertEquals(2, calls.get());
    }

    @Test
    void webhookFailureIsReportedAsRetryWithoutCountingAttempts() {
        var handler = new PublicationHandler((url, published) -> {
            throw new WebhookPublisher.PublicationFailedException("down");
        }, List.of("https://a.invalid"));

        // No persisted counter is consulted: the handler is stateless about budget, which is why a
        // fresh instance after a process restart behaves identically to a long-lived one.
        assertEquals(PublicationHandler.Outcome.RETRY, handler.handle(event()));
    }

    @Test
    void oneFailingWebhookMakesTheWholeAttemptRetryable() {
        var calls = new AtomicInteger();
        var handler = new PublicationHandler((url, published) -> {
            if (calls.incrementAndGet() == 2) {
                throw new WebhookPublisher.PublicationFailedException("second endpoint down");
            }
        }, List.of("https://a.invalid", "https://b.invalid"));

        assertEquals(PublicationHandler.Outcome.RETRY, handler.handle(event()));
    }
}
