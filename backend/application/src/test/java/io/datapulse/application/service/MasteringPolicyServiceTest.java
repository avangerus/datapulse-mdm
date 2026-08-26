package io.datapulse.application.service;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.kernel.AtomicMutation;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.AtomicMutationStore;
import io.datapulse.persistence.api.MasteringPolicyReadPort;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

final class MasteringPolicyServiceTest {

    private static CommandContext context() {
        return new CommandContext(new TenantId(UUID.randomUUID()), "policy-tester",
                UUID.randomUUID(), UUID.randomUUID(), Instant.now());
    }

    private static AtomicMutationStore capturingStore(AtomicReference<AtomicMutation> captured, UUID resultId) {
        return mutation -> {
            captured.set(mutation);
            return new AtomicMutationStore.CommitReceipt(1, 1, 1, 1, List.of(resultId));
        };
    }

    private static MasteringPolicyReadPort emptyReads() {
        return new MasteringPolicyReadPort() {
            @Override
            public List<PolicyView> listPolicies(TenantId tenantId, String domain, String entityType) {
                return List.of();
            }

            @Override
            public Optional<PolicyView> policy(TenantId tenantId, UUID policyId) {
                return Optional.empty();
            }

            @Override
            public Optional<Long> latestPublishedVersion(TenantId tenantId, String domain, String entityType) {
                return Optional.empty();
            }
        };
    }

    @Test
    void createDraftComposesCommandWithComponentVectorAndIdempotencyKey() {
        var captured = new AtomicReference<AtomicMutation>();
        var resultId = UUID.randomUUID();
        var service = new MasteringPolicyService(
                new CommandGateway(capturingStore(captured, resultId)), emptyReads());
        var idempotencyKey = UUID.randomUUID();
        var componentVersions = Map.of("model", 2L, "mapping", 1L, "thresholds", Map.of("autoMatchAt", 100L));

        var returned = service.createDraft(context(), idempotencyKey, "counterparty", "supplier",
                componentVersions, "первая версия");

        assertEquals(resultId, returned);
        var change = captured.get().changes().values().getFirst();
        assertEquals("create-mastering-policy-draft", change.operation());
        assertEquals("mastering-policy", change.aggregateType());
        assertEquals("mastering-policy.drafted.v1", captured.get().outboxFacts().values().getFirst().eventType());
        assertEquals(idempotencyKey, change.payload().get("idempotencyKey"));
        assertEquals("counterparty", change.payload().get("domain"));
        assertEquals("supplier", change.payload().get("entityType"));
        assertEquals(componentVersions, change.payload().get("componentVersions"));
        assertEquals("первая версия", change.payload().get("reason"));
        assertEquals(0L, captured.get().expectedVersion().value());
    }

    @Test
    void publishComposesPublishCommandWithPolicyId() {
        var captured = new AtomicReference<AtomicMutation>();
        var resultId = UUID.randomUUID();
        var service = new MasteringPolicyService(
                new CommandGateway(capturingStore(captured, resultId)), emptyReads());
        var policyId = UUID.randomUUID();

        var returned = service.publish(context(), UUID.randomUUID(), policyId, "согласовано стюардом");

        assertEquals(resultId, returned);
        var change = captured.get().changes().values().getFirst();
        assertEquals("publish-mastering-policy-version", change.operation());
        assertEquals("mastering-policy.published.v1", captured.get().outboxFacts().values().getFirst().eventType());
        assertEquals(policyId, change.payload().get("policyId"));
    }

    @Test
    void reapplyComposesExplicitReapplyCommand() {
        var captured = new AtomicReference<AtomicMutation>();
        var resultId = UUID.randomUUID();
        var service = new MasteringPolicyService(
                new CommandGateway(capturingStore(captured, resultId)), emptyReads());
        var policyId = UUID.randomUUID();

        var returned = service.reapply(context(), UUID.randomUUID(), policyId, "пересчитать по новой политике");

        assertEquals(resultId, returned);
        var change = captured.get().changes().values().getFirst();
        assertEquals("reapply-mastering-policy", change.operation());
        assertEquals("mastering-policy.reapply-requested.v1", captured.get().outboxFacts().values().getFirst().eventType());
        assertEquals(policyId, change.payload().get("policyId"));
    }

    @Test
    void diffReportsNestedComponentChanges() {
        var tenant = new TenantId(UUID.randomUUID());
        var leftId = UUID.randomUUID();
        var rightId = UUID.randomUUID();
        var left = new MasteringPolicyReadPort.PolicyView(leftId, "counterparty", "supplier", 1,
                "published", Map.of("model", Map.of("version", 2L), "thresholds", Map.of("autoMatchAt", 100L)),
                "r1", "author", "approver", Instant.now(), Instant.now());
        var right = new MasteringPolicyReadPort.PolicyView(rightId, "counterparty", "supplier", 2,
                "published", Map.of("model", Map.of("version", 3L), "thresholds", Map.of("autoMatchAt", 150L)),
                "r2", "author", "approver", Instant.now(), Instant.now());
        var reads = new MasteringPolicyReadPort() {
            @Override
            public List<PolicyView> listPolicies(TenantId t, String domain, String entityType) {
                return List.of(left, right);
            }

            @Override
            public Optional<PolicyView> policy(TenantId t, UUID policyId) {
                if (policyId.equals(leftId)) return Optional.of(left);
                if (policyId.equals(rightId)) return Optional.of(right);
                return Optional.empty();
            }

            @Override
            public Optional<Long> latestPublishedVersion(TenantId t, String domain, String entityType) {
                return Optional.of(2L);
            }
        };
        var service = new MasteringPolicyService(new CommandGateway(mutation ->
                new AtomicMutationStore.CommitReceipt(1, 1, 1, 1, List.of())), reads);

        var changes = service.diff(tenant, leftId, rightId);

        assertTrue(changes.contains("/thresholds/autoMatchAt: 100 -> 150"), changes::toString);
        assertTrue(changes.contains("/model/version: 2 -> 3"), changes::toString);
        assertEquals(2, changes.size());
    }

    @Test
    void diffReturnsEmptyForIdenticalComponentVectors() {
        var tenant = new TenantId(UUID.randomUUID());
        var leftId = UUID.randomUUID();
        var rightId = UUID.randomUUID();
        var componentVersions = Map.of("model", 2L, "mapping", 1L);
        var left = new MasteringPolicyReadPort.PolicyView(leftId, "counterparty", "supplier", 1,
                "published", componentVersions, "r1", "author", "approver", Instant.now(), Instant.now());
        var right = new MasteringPolicyReadPort.PolicyView(rightId, "counterparty", "supplier", 2,
                "published", componentVersions, "r2", "author", "approver", Instant.now(), Instant.now());
        var reads = new MasteringPolicyReadPort() {
            @Override
            public List<PolicyView> listPolicies(TenantId t, String domain, String entityType) {
                return List.of(left, right);
            }

            @Override
            public Optional<PolicyView> policy(TenantId t, UUID policyId) {
                if (policyId.equals(leftId)) return Optional.of(left);
                if (policyId.equals(rightId)) return Optional.of(right);
                return Optional.empty();
            }

            @Override
            public Optional<Long> latestPublishedVersion(TenantId t, String domain, String entityType) {
                return Optional.of(2L);
            }
        };
        var service = new MasteringPolicyService(new CommandGateway(mutation ->
                new AtomicMutationStore.CommitReceipt(1, 1, 1, 1, List.of())), reads);

        assertTrue(service.diff(tenant, leftId, rightId).isEmpty());
    }

    @Test
    void diffThrowsWhenPolicyIsMissing() {
        var tenant = new TenantId(UUID.randomUUID());
        var service = new MasteringPolicyService(new CommandGateway(mutation ->
                new AtomicMutationStore.CommitReceipt(1, 1, 1, 1, List.of())), emptyReads());

        assertThrows(IllegalArgumentException.class,
                () -> service.diff(tenant, UUID.randomUUID(), UUID.randomUUID()));
    }
}
