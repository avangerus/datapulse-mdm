package io.datapulse.application.service;

import io.datapulse.kernel.AtomicMutation;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.ExpectedVersion;
import io.datapulse.kernel.NonEmptyList;
import io.datapulse.persistence.api.AtomicMutationStore;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class CommandGateway {

    private final AtomicMutationStore mutations;

    public CommandGateway(AtomicMutationStore mutations) {
        this.mutations = mutations;
    }

    public UUID execute(Command command) {
        var payload = new HashMap<String, Object>(command.payload());
        payload.put("idempotencyKey", command.idempotencyKey());
        var change = new AtomicMutation.DomainChange(
                command.aggregateType(),
                new EntityId(command.aggregateId()),
                command.operation(),
                payload
        );
        var audit = new AtomicMutation.AuditFact(
                UUID.randomUUID(),
                command.operation(),
                command.reason(),
                Map.of("aggregateId", command.aggregateId().toString())
        );
        var outbox = new AtomicMutation.OutboxFact(
                UUID.randomUUID(),
                command.eventType(),
                new EntityId(command.aggregateId()),
                Map.of()
        );
        var mutation = new AtomicMutation(
                command.context(),
                NonEmptyList.of(change, List.of()),
                NonEmptyList.of(audit, List.of()),
                NonEmptyList.of(outbox, List.of()),
                new ExpectedVersion(command.expectedVersion())
        );
        var receipt = mutations.commit(mutation);
        return receipt.resultIds().isEmpty() ? command.aggregateId() : receipt.resultIds().getFirst();
    }

    public record Command(
            CommandContext context,
            String operation,
            String aggregateType,
            UUID aggregateId,
            String eventType,
            UUID idempotencyKey,
            long expectedVersion,
            String reason,
            Map<String, Object> payload
    ) {
        public Command {
            payload = Map.copyOf(payload);
        }
    }
}
