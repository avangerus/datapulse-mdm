package io.datapulse.application.service;

import io.datapulse.kernel.CommandContext;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;

/**
 * Command side of the connector contour. All operations go through {@link CommandGateway} to
 * SECURITY DEFINER functions that assert identity, write audit/outbox and are idempotent on the
 * request key, exactly like the rest of the product.
 */
@Service
public class ConnectorService {

    private final CommandGateway gateway;

    public ConnectorService(CommandGateway gateway) {
        this.gateway = gateway;
    }

    public UUID saveTransport(
            CommandContext context,
            UUID idempotencyKey,
            UUID sourceSystemId,
            Map<String, Object> transportConfig,
            Integer scheduleSeconds,
            Integer freshnessExpectedSeconds,
            String reason
    ) {
        var payload = new HashMap<String, Object>();
        payload.put("sourceSystemId", sourceSystemId);
        payload.put("transportConfig", transportConfig);
        if (scheduleSeconds != null) {
            payload.put("scheduleSeconds", scheduleSeconds);
        }
        if (freshnessExpectedSeconds != null) {
            payload.put("freshnessExpectedSeconds", freshnessExpectedSeconds);
        }
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context,
                "save-source-transport",
                "source-system",
                sourceSystemId,
                "source-system.transport-updated.v1",
                idempotencyKey,
                0,
                reason,
                payload
        ));
    }

    public UUID enqueueRun(CommandContext context, UUID idempotencyKey, UUID sourceObjectId, String reason) {
        var payload = new HashMap<String, Object>();
        payload.put("sourceObjectId", sourceObjectId);
        payload.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context,
                "enqueue-connector-run",
                "source-object",
                sourceObjectId,
                "connector.run.due.v1",
                idempotencyKey,
                0,
                reason,
                payload
        ));
    }
}
