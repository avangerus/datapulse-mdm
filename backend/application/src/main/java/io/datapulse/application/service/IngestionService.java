package io.datapulse.application.service;

import io.datapulse.kernel.CanonicalJson;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.Digests;
import io.datapulse.kernel.JsonValueDomain;
import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.sourcedata.api.NormalizationPipeline;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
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
        // Reject values PostgreSQL jsonb cannot store (NUL in strings, out-of-range numbers) before any
        // side effect, so an unstorable source fact is never accepted-then-corrupted.
        JsonValueDomain.assertStorable(payload);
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

    public record LoadRecord(String sourceEntityType, String externalId, long schemaVersion, Map<String, Object> payload, String checksum) {
    }

    public record LoadRejection(String sourceEntityType, String externalId, String errorCode, String errorMessage) {
    }

    /**
     * Load a whole batch atomically: the DB function registers, appends, records rejections and closes
     * the batch in a single transaction, so a partial failure leaves no trace and the load is idempotent
     * on one key. Normalization and checksum verification stay here (per record), mirroring
     * {@link #appendSourceRecord}, and the prepared rows are handed to the DB as one command.
     */
    public UUID loadBatch(
            CommandContext context,
            UUID idempotencyKey,
            String sourceSystem,
            List<LoadRecord> records,
            List<LoadRejection> rejections,
            String reason
    ) {
        var preparedRecords = new ArrayList<Map<String, Object>>();
        // N+1 remediation (audit B5): one published-model lookup per distinct entity type per batch,
        // not one per record.
        var modelCache = new HashMap<String, Optional<EntityModel>>();
        for (var record : records) {
            // All records are validated (and checksum-verified) before the single atomic command is issued,
            // so one unstorable record aborts the whole load with zero DB side effects.
            JsonValueDomain.assertStorable(record.payload());
            var canonicalChecksum = Digests.sha256Hex(CanonicalJson.write(record.payload()));
            if (!canonicalChecksum.equals(record.checksum())) {
                throw new IllegalArgumentException(
                        "checksum mismatch: client sent " + record.checksum() + " but the canonical payload hashes to " + canonicalChecksum);
            }
            var canonicalEntityType = record.sourceEntityType();
            var model = modelCache.computeIfAbsent(
                    canonicalEntityType, type -> models.publishedModel(context.tenantId(), type));
            var normalizedPayload = model
                    .map(entityModel -> NormalizationPipeline.normalize(entityModel, record.payload()).normalizedPayload())
                    .orElse(record.payload());
            var prepared = new HashMap<String, Object>();
            prepared.put("sourceEntityType", record.sourceEntityType());
            prepared.put("externalId", record.externalId());
            prepared.put("canonicalEntityType", canonicalEntityType);
            prepared.put("schemaVersion", record.schemaVersion());
            prepared.put("originalPayload", record.payload());
            prepared.put("normalizedPayload", normalizedPayload);
            prepared.put("checksum", record.checksum());
            preparedRecords.add(prepared);
        }
        var preparedRejections = new ArrayList<Map<String, Object>>();
        for (var rejection : rejections) {
            var prepared = new HashMap<String, Object>();
            prepared.put("sourceEntityType", rejection.sourceEntityType());
            if (rejection.externalId() != null) {
                prepared.put("externalId", rejection.externalId());
            }
            prepared.put("errorCode", rejection.errorCode());
            prepared.put("errorMessage", rejection.errorMessage());
            preparedRejections.add(prepared);
        }
        var command = new HashMap<String, Object>();
        command.put("sourceSystem", sourceSystem);
        command.put("records", preparedRecords);
        command.put("rejections", preparedRejections);
        command.put("reason", reason);
        return gateway.execute(new CommandGateway.Command(
                context,
                "load-ingestion-batch",
                "ingestion-batch",
                UUID.randomUUID(),
                "ingestion.batch-closed.v1",
                idempotencyKey,
                0,
                reason,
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
