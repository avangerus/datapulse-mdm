package io.datapulse.governance.api;

import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.ExpectedVersion;
import io.datapulse.kernel.NonEmptyList;
import java.util.Objects;

public record AuthorizedTransition(
        String definitionId,
        String fromState,
        String event,
        String toState,
        CommandContext context,
        ExpectedVersion expectedVersion,
        NonEmptyList<String> satisfiedGuards,
        NonEmptyList<String> completedApprovals
) {
    public AuthorizedTransition {
        requireText(definitionId, "definitionId");
        requireText(fromState, "fromState");
        requireText(event, "event");
        requireText(toState, "toState");
        if (fromState.equals(toState)) throw new IllegalArgumentException("A transition must change state");
        Objects.requireNonNull(context, "context");
        Objects.requireNonNull(expectedVersion, "expectedVersion");
        Objects.requireNonNull(satisfiedGuards, "satisfiedGuards");
        Objects.requireNonNull(completedApprovals, "completedApprovals");
    }

    private static void requireText(String value, String name) {
        if (value == null || value.isBlank()) throw new IllegalArgumentException(name + " is required");
    }
}

