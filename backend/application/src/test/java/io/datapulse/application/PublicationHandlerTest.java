package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import io.datapulse.application.worker.PublicationHandler;
import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.delivery.api.OutboxReadPort;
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

    private static final int MAX_ATTEMPTS = 3;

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
    void deliversWhenNoWebhooksConfigured() {
        var outbox = mock(OutboxReadPort.class);
        var handler = new PublicationHandler((url, published) -> {
            throw new WebhookPublisher.PublicationFailedException("must not be called");
        }, outbox, List.of(), MAX_ATTEMPTS);

        assertEquals(PublicationHandler.Outcome.DELIVERED, handler.handle(event()));
    }

    @Test
    void deliversToEveryConfiguredWebhook() {
        var outbox = mock(OutboxReadPort.class);
        var calls = new AtomicInteger();
        var handler = new PublicationHandler(
                (url, published) -> calls.incrementAndGet(),
                outbox,
                List.of("https://a.invalid", "https://b.invalid"),
                MAX_ATTEMPTS);

        assertEquals(PublicationHandler.Outcome.DELIVERED, handler.handle(event()));
        assertEquals(2, calls.get());
    }

    @Test
    void failureConsultsPersistedCounterAndRetriesBelowBudget() {
        var outbox = mock(OutboxReadPort.class);
        var event = event();
        when(outbox.failedAttemptCount(event.tenantId(), event.eventId(), ConsumerNames.PUBLICATION)).thenReturn(0);
        var handler = new PublicationHandler((url, published) -> {
            throw new WebhookPublisher.PublicationFailedException("down");
        }, outbox, List.of("https://a.invalid"), MAX_ATTEMPTS);

        assertEquals(PublicationHandler.Outcome.RETRY, handler.handle(event));
        verify(outbox).failedAttemptCount(eq(event.tenantId()), eq(event.eventId()), eq(ConsumerNames.PUBLICATION));
    }

    @Test
    void restartSurvivableCounterDeadLettersOnceBudgetIsExhausted() {
        // Simulates a fresh handler instance (e.g. after a process restart) that has no
        // in-memory retry state at all; the outbox-backed counter alone must be enough
        // to make the dead-letter decision on the very first call.
        var outbox = mock(OutboxReadPort.class);
        var event = event();
        when(outbox.failedAttemptCount(event.tenantId(), event.eventId(), ConsumerNames.PUBLICATION))
                .thenReturn(MAX_ATTEMPTS - 1);
        var handler = new PublicationHandler((url, published) -> {
            throw new WebhookPublisher.PublicationFailedException("down");
        }, outbox, List.of("https://a.invalid"), MAX_ATTEMPTS);

        assertEquals(PublicationHandler.Outcome.DEAD_LETTER, handler.handle(event));
    }
}
