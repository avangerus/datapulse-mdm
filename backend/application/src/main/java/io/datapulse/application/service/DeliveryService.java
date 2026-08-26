package io.datapulse.application.service;

import io.datapulse.kernel.CommandContext;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;

/**
 * Command side of Consumer Delivery. Every method routes through the {@link CommandGateway}
 * to a postgres-owned SECURITY DEFINER function (V0024) that asserts the caller identity and
 * is idempotent by the request's Idempotency-Key. Nullable arguments are OMITTED from the
 * payload (the gateway's {@code Map.copyOf} rejects null values); an absent key binds to SQL
 * NULL, which each function coalesces to its documented default.
 */
@Service
public class DeliveryService {

    private final CommandGateway gateway;

    public DeliveryService(CommandGateway gateway) {
        this.gateway = gateway;
    }

    public UUID registerConsumer(CommandContext context, UUID idempotencyKey, String iss, String sub, String azp, String displayName) {
        var payload = new HashMap<String, Object>();
        payload.put("iss", iss);
        payload.put("sub", sub);
        putIfPresent(payload, "azp", azp);
        payload.put("displayName", displayName);
        return gateway.execute(new CommandGateway.Command(context, "register-consumer", "delivery-consumer",
                UUID.randomUUID(), "delivery-consumer.registered.v1", idempotencyKey, 0, "register consumer", payload));
    }

    public UUID rebindConsumer(CommandContext context, UUID idempotencyKey, UUID consumerId, String iss, String sub, String azp) {
        var payload = new HashMap<String, Object>();
        payload.put("consumerId", consumerId);
        payload.put("iss", iss);
        payload.put("sub", sub);
        putIfPresent(payload, "azp", azp);
        return gateway.execute(new CommandGateway.Command(context, "rebind-consumer", "delivery-consumer",
                consumerId, "delivery-consumer.rebound.v1", idempotencyKey, 0, "rebind consumer identity", payload));
    }

    public UUID registerSubscription(CommandContext context, UUID idempotencyKey, UUID consumerId, String entityType,
                                     Integer targetFreshnessSeconds, List<String> fieldAllowlist) {
        var payload = new HashMap<String, Object>();
        payload.put("consumerId", consumerId);
        payload.put("entityType", entityType);
        putIfPresent(payload, "targetFreshnessSeconds", targetFreshnessSeconds);
        // fieldAllowlist is required (an empty list means deny-all); it is never omitted.
        payload.put("fieldAllowlist", fieldAllowlist);
        return gateway.execute(new CommandGateway.Command(context, "register-subscription", "delivery-subscription",
                consumerId, "delivery-subscription.registered.v1", idempotencyKey, 0, "register subscription", payload));
    }

    public UUID setProjection(CommandContext context, UUID idempotencyKey, UUID subscriptionId, List<String> fieldAllowlist, Integer contractRevision) {
        var payload = new HashMap<String, Object>();
        payload.put("subscriptionId", subscriptionId);
        payload.put("fieldAllowlist", fieldAllowlist);
        putIfPresent(payload, "contractRevision", contractRevision);
        return gateway.execute(new CommandGateway.Command(context, "set-projection", "delivery-subscription",
                subscriptionId, "delivery-projection.revised.v1", idempotencyKey, 0, "set projection", payload));
    }

    public UUID approveWithdrawal(CommandContext context, UUID idempotencyKey, UUID masterEntityId, String approverRole, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("masterEntityId", masterEntityId);
        payload.put("approverRole", approverRole);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(context, "approve-withdrawal", "master-entity",
                masterEntityId, "delivery-withdrawal.approved.v1", idempotencyKey, 0, reason, payload));
    }

    public UUID executeWithdrawal(CommandContext context, UUID idempotencyKey, UUID masterEntityId, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("masterEntityId", masterEntityId);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(context, "execute-withdrawal", "master-entity",
                masterEntityId, "master.withdrawn.v1", idempotencyKey, 0, reason, payload));
    }

    public UUID buildSnapshot(CommandContext context, UUID idempotencyKey, UUID consumerId, UUID subscriptionId) {
        var payload = new HashMap<String, Object>();
        payload.put("consumerId", consumerId);
        payload.put("subscriptionId", subscriptionId);
        return gateway.execute(new CommandGateway.Command(context, "build-delivery-snapshot", "delivery-snapshot",
                subscriptionId, "delivery-snapshot.built.v1", idempotencyKey, 0, "build consumer snapshot", payload));
    }

    public UUID acknowledgeSnapshot(CommandContext context, UUID idempotencyKey, UUID consumerId, UUID snapshotId,
                                    String outcome, String errorCode, String errorMessage) {
        var payload = new HashMap<String, Object>();
        // The caller's CANONICAL consumer id (resolved by the controller from the verified iss+sub)
        // is the authorization principal the DB checks against the snapshot's subscription owner.
        payload.put("consumerId", consumerId);
        payload.put("snapshotId", snapshotId);
        payload.put("outcome", outcome);
        putIfPresent(payload, "errorCode", errorCode);
        putIfPresent(payload, "errorMessage", errorMessage);
        return gateway.execute(new CommandGateway.Command(context, "record-delivery-ack", "delivery-ack",
                snapshotId, "delivery-ack.recorded.v1", idempotencyKey, 0, "consumer acknowledgement", payload));
    }

    public UUID saveChannel(CommandContext context, UUID idempotencyKey, UUID subscriptionId,
                            String channelType, Map<String, Object> transportConfig, String format, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("subscriptionId", subscriptionId);
        payload.put("channelType", channelType);
        payload.put("transportConfig", transportConfig);
        putIfPresent(payload, "format", format);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(context, "save-delivery-channel", "delivery-subscription",
                subscriptionId, "delivery-channel.updated.v1", idempotencyKey, 0, reason, payload));
    }

    public UUID enqueuePush(CommandContext context, UUID idempotencyKey, UUID subscriptionId, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("subscriptionId", subscriptionId);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(context, "enqueue-delivery-push", "delivery-subscription",
                subscriptionId, "delivery.push.due.v1", idempotencyKey, 0, reason, payload));
    }

    private static void putIfPresent(Map<String, Object> payload, String key, Object value) {
        if (value != null) {
            payload.put(key, value);
        }
    }
}
