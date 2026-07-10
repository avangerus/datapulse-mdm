package io.datapulse.governance;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.governance.api.LifecycleStateMachine;
import io.datapulse.governance.api.TransitionCommand;
import io.datapulse.governance.api.TransitionRejectedException;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.ExpectedVersion;
import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;

final class LifecycleStateMachineTest {

    private static EntityModel.LifecycleConfig lifecycle() {
        return new EntityModel.LifecycleConfig(
                "draft",
                Set.of("draft", "review", "approved", "published", "rejected"),
                List.of(
                        new EntityModel.TransitionDef("submit", "draft", "review", List.of("qualityPassed"), "supplierReview"),
                        new EntityModel.TransitionDef("approve", "review", "approved", List.of("separationOfDuties"), "supplierApproval"),
                        new EntityModel.TransitionDef("publish", "approved", "published", List.of("noCriticalIssues"), "supplierPublication"),
                        new EntityModel.TransitionDef("reject", "review", "rejected", List.of("reasonRequired"), "supplierReview")
                )
        );
    }

    private static TransitionCommand command(String state, String event, Set<String> guards, List<TransitionCommand.Approval> approvals) {
        return new TransitionCommand(
                "supplier",
                state,
                event,
                "editor-1",
                new CommandContext(new TenantId(UUID.randomUUID()), "editor-1", UUID.randomUUID(), UUID.randomUUID(), Instant.parse("2026-07-10T12:00:00Z")),
                new ExpectedVersion(17),
                guards,
                approvals
        );
    }

    @Test
    void authorizesGuardedApprovedTransition() {
        var authorized = LifecycleStateMachine.authorize(lifecycle(), command(
                "review", "approve",
                Set.of("separationOfDuties"),
                List.of(new TransitionCommand.Approval("steward-2", "data_steward"))
        ));
        assertEquals("approved", authorized.toState());
        assertEquals("review", authorized.fromState());
        assertEquals(List.of("steward-2"), authorized.completedApprovals().values());
    }

    @Test
    void rejectsUnknownTransition() {
        var exception = assertThrows(TransitionRejectedException.class, () ->
                LifecycleStateMachine.authorize(lifecycle(), command(
                        "draft", "publish",
                        Set.of("noCriticalIssues"),
                        List.of(new TransitionCommand.Approval("steward-2", "data_steward"))
                )));
        assertTrue(exception.getMessage().contains("publish"));
    }

    @Test
    void rejectsMissingGuard() {
        var exception = assertThrows(TransitionRejectedException.class, () ->
                LifecycleStateMachine.authorize(lifecycle(), command(
                        "draft", "submit",
                        Set.of(),
                        List.of(new TransitionCommand.Approval("system", "platform"))
                )));
        assertTrue(exception.getMessage().contains("qualityPassed"));
    }

    @Test
    void rejectsSelfApproval() {
        var exception = assertThrows(TransitionRejectedException.class, () ->
                LifecycleStateMachine.authorize(lifecycle(), command(
                        "review", "approve",
                        Set.of("separationOfDuties"),
                        List.of(new TransitionCommand.Approval("editor-1", "data_steward"))
                )));
        assertTrue(exception.getMessage().contains("other than the requester"));
    }

    @Test
    void ignoresRequesterAmongMixedApprovals() {
        var authorized = LifecycleStateMachine.authorize(lifecycle(), command(
                "review", "approve",
                Set.of("separationOfDuties"),
                List.of(
                        new TransitionCommand.Approval("editor-1", "data_steward"),
                        new TransitionCommand.Approval("steward-2", "data_steward")
                )
        ));
        assertEquals(List.of("steward-2"), authorized.completedApprovals().values());
    }
}
