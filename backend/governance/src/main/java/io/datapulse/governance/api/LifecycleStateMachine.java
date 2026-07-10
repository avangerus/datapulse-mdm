package io.datapulse.governance.api;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.kernel.NonEmptyList;

public final class LifecycleStateMachine {

    private LifecycleStateMachine() {
    }

    public static AuthorizedTransition authorize(EntityModel.LifecycleConfig lifecycle, TransitionCommand command) {
        var transition = lifecycle.transitions().stream()
                .filter(candidate -> candidate.event().equals(command.event()) && candidate.from().equals(command.currentState()))
                .findFirst()
                .orElseThrow(() -> new TransitionRejectedException(
                        "No transition for event '" + command.event() + "' from state '" + command.currentState() + "'"));
        var missingGuards = transition.guards().stream()
                .filter(guard -> !command.satisfiedGuards().contains(guard))
                .toList();
        if (!missingGuards.isEmpty()) {
            throw new TransitionRejectedException("Unsatisfied guards: " + String.join(", ", missingGuards));
        }
        var independentApprovers = command.approvals().stream()
                .map(TransitionCommand.Approval::approver)
                .filter(approver -> !approver.equals(command.requestedBy()))
                .toList();
        if (independentApprovers.isEmpty()) {
            throw new TransitionRejectedException(
                    "Approval policy '" + transition.approvalPolicy() + "' requires an approver other than the requester");
        }
        return new AuthorizedTransition(
                command.definitionId(),
                transition.from(),
                transition.event(),
                transition.to(),
                command.context(),
                command.expectedVersion(),
                NonEmptyList.copyOf(transition.guards()),
                NonEmptyList.copyOf(independentApprovers)
        );
    }
}
