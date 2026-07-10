package io.datapulse.kernel;

import java.util.Map;
import java.util.Objects;
import java.util.UUID;

public record AtomicMutation(
        CommandContext context,
        NonEmptyList<DomainChange> changes,
        NonEmptyList<AuditFact> auditFacts,
        NonEmptyList<OutboxFact> outboxFacts,
        ExpectedVersion expectedVersion
) {
    public AtomicMutation {
        Objects.requireNonNull(context, "context");
        Objects.requireNonNull(changes, "changes");
        Objects.requireNonNull(auditFacts, "auditFacts");
        Objects.requireNonNull(outboxFacts, "outboxFacts");
        Objects.requireNonNull(expectedVersion, "expectedVersion");
    }

    public record DomainChange(String aggregateType, EntityId aggregateId, String operation, Map<String, Object> payload) {
        public DomainChange {
            requireText(aggregateType, "aggregateType");
            Objects.requireNonNull(aggregateId, "aggregateId");
            requireText(operation, "operation");
            payload = Map.copyOf(payload);
        }
    }

    public record AuditFact(UUID eventId, String action, String reason, Map<String, Object> details) {
        public AuditFact {
            Objects.requireNonNull(eventId, "eventId");
            requireText(action, "action");
            requireText(reason, "reason");
            details = Map.copyOf(details);
        }
    }

    public record OutboxFact(UUID eventId, String eventType, EntityId aggregateId, Map<String, Object> payload) {
        public OutboxFact {
            Objects.requireNonNull(eventId, "eventId");
            if (eventType == null || !eventType.matches("[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+\\.v[1-9][0-9]*")) {
                throw new IllegalArgumentException("eventType must be a versioned dotted name");
            }
            Objects.requireNonNull(aggregateId, "aggregateId");
            payload = Map.copyOf(payload);
        }
    }

    private static void requireText(String value, String field) {
        if (value == null || value.isBlank()) throw new IllegalArgumentException(field + " is required");
    }
}

