package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import io.datapulse.application.service.CommandGateway;
import io.datapulse.kernel.AtomicMutation;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.AtomicMutationStore;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

final class CommandGatewayTest {

    private static CommandContext context() {
        return new CommandContext(new TenantId(UUID.randomUUID()), "tester", UUID.randomUUID(), UUID.randomUUID(), Instant.now());
    }

    @Test
    void commitsSingleChangeWithAuditAndOutboxAndReturnsResultId() {
        var captured = new AtomicReference<AtomicMutation>();
        var resultId = UUID.randomUUID();
        var gateway = new CommandGateway(mutation -> {
            captured.set(mutation);
            return new AtomicMutationStore.CommitReceipt(1, 1, 1, 1, List.of(resultId));
        });
        var idempotencyKey = UUID.randomUUID();
        var returned = gateway.execute(new CommandGateway.Command(
                context(), "record-cannot-link", "cannot-link", UUID.randomUUID(),
                "cannot-link.recorded.v1", idempotencyKey, 0, "unit test",
                Map.of("leftSourceRecordId", UUID.randomUUID())
        ));
        assertEquals(resultId, returned);
        var mutation = captured.get();
        assertEquals(1, mutation.changes().values().size());
        assertEquals("record-cannot-link", mutation.changes().values().getFirst().operation());
        assertEquals(idempotencyKey, mutation.changes().values().getFirst().payload().get("idempotencyKey"));
        assertEquals("cannot-link.recorded.v1", mutation.outboxFacts().values().getFirst().eventType());
        assertEquals("unit test", mutation.auditFacts().values().getFirst().reason());
    }

    @Test
    void rejectsUnversionedEventType() {
        var gateway = new CommandGateway(mutation -> new AtomicMutationStore.CommitReceipt(1, 1, 1, 1, List.of()));
        assertThrows(IllegalArgumentException.class, () -> gateway.execute(new CommandGateway.Command(
                context(), "record-cannot-link", "cannot-link", UUID.randomUUID(),
                "not-a-versioned-event", UUID.randomUUID(), 0, "unit test", Map.of()
        )));
    }
}
