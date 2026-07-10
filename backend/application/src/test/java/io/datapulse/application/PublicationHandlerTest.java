package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;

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
    void deliversWhenNoConsumersConfigured() {
        var handler = new PublicationHandler((url, published) -> {
            throw new WebhookPublisher.PublicationFailedException("must not be called");
        }, List.of(), 3);
        assertEquals(PublicationHandler.Outcome.DELIVERED, handler.handle(event()));
    }

    @Test
    void deliversToEveryConfiguredWebhook() {
        var calls = new AtomicInteger();
        var handler = new PublicationHandler((url, published) -> calls.incrementAndGet(), List.of("https://a.invalid", "https://b.invalid"), 3);
        assertEquals(PublicationHandler.Outcome.DELIVERED, handler.handle(event()));
        assertEquals(2, calls.get());
    }

    @Test
    void retriesThenDeadLettersAfterBudget() {
        var handler = new PublicationHandler((url, published) -> {
            throw new WebhookPublisher.PublicationFailedException("down");
        }, List.of("https://a.invalid"), 3);
        var failing = event();
        assertEquals(PublicationHandler.Outcome.RETRY, handler.handle(failing));
        assertEquals(PublicationHandler.Outcome.RETRY, handler.handle(failing));
        assertEquals(PublicationHandler.Outcome.DEAD_LETTER, handler.handle(failing));
    }
}
