package io.datapulse.application.service;

import io.datapulse.kernel.CanonicalJson;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.Digests;
import io.datapulse.sourcedata.api.NormalizationPipeline;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class IngestionService {

    private final CommandGateway gateway;
    private final ModelService models;

    public IngestionService(CommandGateway gateway, ModelService models) {
        this.gateway = gateway;
        this.models = models;
    }

    public UUID appendSourceRecord(
            CommandContext context,
            UUID idempotencyKey,
            UUID batchId,
            String sourceSystem,
            String sourceEntityType,
            String externalId,
            long schemaVersion,
            Map<String, Object> payload,
            String checksum
    ) {
        var canonicalChecksum = Digests.sha256Hex(CanonicalJson.write(payload));
        if (!canonicalChecksum.equals(checksum)) {
            throw new IllegalArgumentException(
                    "checksum mismatch: client sent " + checksum + " but the canonical payload hashes to " + canonicalChecksum);
        }
        var canonicalEntityType = sourceEntityType;
        var model = models.publishedModel(context.tenantId(), canonicalEntityType);
        var normalizedPayload = model
                .map(entityModel -> NormalizationPipeline.normalize(entityModel, payload).normalizedPayload())
                .orElse(payload);
        var command = new HashMap<String, Object>();
        if (batchId != null) {
            command.put("batchId", batchId);
        }
        command.put("sourceSystem", sourceSystem);
        command.put("sourceEntityType", sourceEntityType);
        command.put("externalId", externalId);
        command.put("canonicalEntityType", canonicalEntityType);
        command.put("schemaVersion", schemaVersion);
        command.put("originalPayload", payload);
        command.put("normalizedPayload", normalizedPayload);
        command.put("checksum", checksum);
        command.put("reason", "source record ingestion");
        return gateway.execute(new CommandGateway.Command(
                context,
                batchId == null ? "append-source-record" : "append-source-record-batched",
                "source-record",
                UUID.randomUUID(),
                "source-record.received.v1",
                idempotencyKey,
                0,
                "source record ingestion",
                command
        ));
    }

    public UUID rejectSourceRecord(
            CommandContext context,
            UUID idempotencyKey,
            UUID batchId,
            String sourceSystem,
            String sourceEntityType,
            String externalId,
            String errorCode,
            String errorMessage
    ) {
        var command = new HashMap<String, Object>();
        if (batchId != null) {
            command.put("batchId", batchId);
        }
        if (externalId != null) {
            command.put("externalId", externalId);
        }
        command.put("sourceSystem", sourceSystem);
        command.put("sourceEntityType", sourceEntityType);
        command.put("errorCode", errorCode);
        command.put("errorMessage", errorMessage);
        command.put("reason", "source record quarantined");
        return gateway.execute(new CommandGateway.Command(
                context,
                "reject-source-record",
                "source-record-rejection",
                UUID.randomUUID(),
                "source-record.rejected.v1",
                idempotencyKey,
                0,
                "source record quarantined",
                command
        ));
    }

    public String checksumOf(Map<String, Object> payload) {
        return Digests.sha256Hex(CanonicalJson.write(payload));
    }
}
