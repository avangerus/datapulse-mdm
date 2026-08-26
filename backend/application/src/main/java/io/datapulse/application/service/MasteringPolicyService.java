package io.datapulse.application.service;

import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.MasteringPolicyReadPort;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class MasteringPolicyService {

    private final CommandGateway gateway;
    private final MasteringPolicyReadPort policies;

    public MasteringPolicyService(CommandGateway gateway, MasteringPolicyReadPort policies) {
        this.gateway = gateway;
        this.policies = policies;
    }

    public UUID createDraft(CommandContext context, UUID idempotencyKey, String domain, String entityType,
                            Map<String, Object> componentVersions, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("domain", domain);
        payload.put("entityType", entityType);
        payload.put("componentVersions", componentVersions);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context,
                "create-mastering-policy-draft",
                "mastering-policy",
                UUID.randomUUID(),
                "mastering-policy.drafted.v1",
                idempotencyKey,
                0,
                reason,
                payload
        ));
    }

    public UUID publish(CommandContext context, UUID idempotencyKey, UUID policyId, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("policyId", policyId);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context,
                "publish-mastering-policy-version",
                "mastering-policy",
                policyId,
                "mastering-policy.published.v1",
                idempotencyKey,
                0,
                reason,
                payload
        ));
    }

    public UUID reapply(CommandContext context, UUID idempotencyKey, UUID policyId, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("policyId", policyId);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context,
                "reapply-mastering-policy",
                "mastering-policy",
                policyId,
                "mastering-policy.reapply-requested.v1",
                idempotencyKey,
                0,
                reason,
                payload
        ));
    }

    public List<String> diff(TenantId tenantId, UUID leftId, UUID rightId) {
        var left = policies.policy(tenantId, leftId)
                .orElseThrow(() -> new IllegalArgumentException("policy not found: " + leftId));
        var right = policies.policy(tenantId, rightId)
                .orElseThrow(() -> new IllegalArgumentException("policy not found: " + rightId));
        var changes = new ArrayList<String>();
        compare("", left.componentVersions(), right.componentVersions(), changes);
        return List.copyOf(changes);
    }

    @SuppressWarnings("unchecked")
    private static void compare(String path, Object left, Object right, List<String> changes) {
        if (left == null && right == null) return;
        if (left == null || right == null || !left.getClass().equals(right.getClass())) {
            changes.add((path.isEmpty() ? "/" : path) + ": " + left + " -> " + right);
            return;
        }
        if (left instanceof Map<?, ?> leftMap && right instanceof Map<?, ?> rightMap) {
            var keys = new java.util.LinkedHashSet<Object>();
            keys.addAll(leftMap.keySet());
            keys.addAll(rightMap.keySet());
            for (var key : keys) {
                compare(path + "/" + key, leftMap.get(key), rightMap.get(key), changes);
            }
            return;
        }
        if (!left.equals(right)) {
            changes.add((path.isEmpty() ? "/" : path) + ": " + left + " -> " + right);
        }
    }
}
