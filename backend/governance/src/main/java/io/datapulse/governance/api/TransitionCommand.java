package io.datapulse.governance.api;

import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.ExpectedVersion;
import java.util.List;
import java.util.Objects;
import java.util.Set;

public record TransitionCommand(
        String definitionId,
        String currentState,
        String event,
        String requestedBy,
        CommandContext context,
        ExpectedVersion expectedVersion,
        Set<String> satisfiedGuards,
        List<Approval> approvals
) {
    public TransitionCommand {
        requireText(definitionId, "definitionId");
        requireText(currentState, "currentState");
        requireText(event, "event");
        requireText(requestedBy, "requestedBy");
        Objects.requireNonNull(context, "context");
        Objects.requireNonNull(expectedVersion, "expectedVersion");
        satisfiedGuards = Set.copyOf(satisfiedGuards);
        approvals = List.copyOf(approvals);
    }

    public record Approval(String approver, String role) {
        public Approval {
            requireText(approver, "approver");
            requireText(role, "role");
        }
    }

    private static void requireText(String value, String name) {
        if (value == null || value.isBlank()) throw new IllegalArgumentException(name + " is required");
    }
}
