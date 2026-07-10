package io.datapulse.application.worker;

import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.kernel.CommandContext;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.UUID;

final class WorkerCommandContexts {

    private WorkerCommandContexts() {
    }

    static CommandContext contextFor(EventEnvelope event, String consumer) {
        return new CommandContext(
                event.tenantId(),
                consumer + "-worker",
                UUID.randomUUID(),
                event.correlationId(),
                Instant.now()
        );
    }

    static UUID deterministicKey(EventEnvelope event, String operation) {
        return UUID.nameUUIDFromBytes((event.eventId() + "|" + operation).getBytes(StandardCharsets.UTF_8));
    }
}
