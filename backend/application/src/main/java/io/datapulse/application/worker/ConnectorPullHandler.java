package io.datapulse.application.worker;

import io.datapulse.application.service.ConnectorConfigurationException;
import io.datapulse.application.service.ConnectorRecordMapper;
import io.datapulse.application.service.ConnectorSourceOpener;
import io.datapulse.application.service.IngestionService;
import io.datapulse.connectors.api.PullResult;
import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.persistence.api.ConnectorRunStore;
import io.datapulse.persistence.api.ConnectorAbsenceStore;
import io.datapulse.persistence.api.ConnectorManifestStore;
import io.datapulse.persistence.api.IngestionReadPort;
import io.datapulse.persistence.api.SourceConfigReadPort;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * Pipeline consumer for {@code connector.run.due.v1}. It streams a JDBC, SFTP or S3 source
 * through the connector transports, applies the active mapping server-side and hands every chunk
 * to the same atomic ingestion batch contract as the CSV wizard. Retries are idempotent on
 * per-chunk keys, so a crash after a partial load never duplicates rows.
 */
@Component
public class ConnectorPullHandler {

    private static final Logger log = LoggerFactory.getLogger(ConnectorPullHandler.class);
    private static final int CHUNK_SIZE = 500;
    private static final String RUN_SUCCEEDED = "run.succeeded";
    private static final String RUN_FAILED = "run.failed";

    private final SourceConfigReadPort sources;
    private final IngestionReadPort ingestionRead;
    private final IngestionService ingestion;
    private final ConnectorRunStore runs;
    private final ConnectorAbsenceStore absenceStore;
    private final ConnectorManifestStore manifestStore;
    private final ConnectorSourceOpener opener;
    private final ConnectorRecordMapper mapper;

    public ConnectorPullHandler(
            SourceConfigReadPort sources,
            IngestionReadPort ingestionRead,
            IngestionService ingestion,
            ConnectorRunStore runs,
            ConnectorAbsenceStore absenceStore,
            ConnectorManifestStore manifestStore,
            ConnectorSourceOpener opener,
            ConnectorRecordMapper mapper
    ) {
        this.sources = sources;
        this.ingestionRead = ingestionRead;
        this.ingestion = ingestion;
        this.runs = runs;
        this.absenceStore = absenceStore;
        this.manifestStore = manifestStore;
        this.opener = opener;
        this.mapper = mapper;
    }

    public void handle(EventEnvelope event) {
        var tenant = event.tenantId();
        var sourceObjectId = parseUuid(event.payload().get("sourceObjectId"), "sourceObjectId");
        var sourceObject = sources.sourceObject(tenant, sourceObjectId)
                .orElseThrow(() -> new ConnectorConfigurationException("source object not found: " + sourceObjectId));
        var sourceSystem = sources.sourceSystem(tenant, sourceObject.sourceSystemId())
                .orElseThrow(() -> new ConnectorConfigurationException("source system not found: " + sourceObject.sourceSystemId()));
        if (!"active".equals(sourceSystem.status())) {
            throw new ConnectorConfigurationException("source is not active");
        }
        if (!"jdbc-pull".equals(sourceSystem.connectionType())
                && !"file-sftp".equals(sourceSystem.connectionType())
                && !"file-s3".equals(sourceSystem.connectionType())
                && !"file-smb".equals(sourceSystem.connectionType())
                && !"rest-api".equals(sourceSystem.connectionType())) {
            throw new ConnectorConfigurationException("source is not a supported connector type");
        }
        var config = sourceSystem.transportConfig();
        if (!(config instanceof Map<?, ?> rawConfig)) {
            throw new ConnectorConfigurationException("transport config is missing for source " + sourceSystem.code());
        }
        var mapping = activeMapping(tenant, sourceObjectId);
        var context = WorkerCommandContexts.contextFor(event, ConsumerNames.CONNECTOR_PULL);
        var actor = context.actorId();
        var runId = parseUuid(event.payload().get("runId"), "runId");
        UUID lastBatchId = null;
        try (var result = opener.open(sourceSystem.connectionType(), rawConfig)) {
            var processed = processResult(result, tenant, sourceObjectId, sourceSystem, mapping, context, event, actor);
            lastBatchId = processed.lastBatchId();
            absenceStore.syncSnapshotSeen(tenant, actor, sourceObjectId, runId, processed.externalIds());
            manifestStore.record(tenant, actor, sourceObjectId, runId, processed.externalIds(),
                    "connector pull full snapshot manifest");
            runs.record(tenant, sourceObjectId, RUN_SUCCEEDED, lastBatchId, null, null, actor, "connector pull succeeded");
        } catch (RuntimeException failure) {
            runs.record(tenant, sourceObjectId, RUN_FAILED, lastBatchId, failure.getClass().getSimpleName(),
                    failure.getMessage(), actor, "connector pull failed");
            if (failure instanceof ConnectorConfigurationException) {
                throw failure;
            }
            throw new ConnectorConfigurationException("connector pull failed: " + failure.getMessage(), failure);
        } catch (Exception failure) {
            runs.record(tenant, sourceObjectId, RUN_FAILED, lastBatchId, failure.getClass().getSimpleName(),
                    failure.getMessage(), actor, "connector pull failed");
            throw new ConnectorConfigurationException("connector pull failed: " + failure.getMessage(), failure);
        }
    }

    private Processed processResult(
            PullResult result,
            io.datapulse.kernel.TenantId tenant,
            UUID sourceObjectId,
            SourceConfigReadPort.SourceSystemView sourceSystem,
            ActiveMapping mapping,
            io.datapulse.kernel.CommandContext context,
            EventEnvelope event,
            String actor
    ) throws Exception {
        UUID lastBatchId = null;
        var externalIds = new ArrayList<String>();
        var chunk = 0;
        var pending = new ArrayList<PendingRow>();
        var rejections = new ArrayList<IngestionService.LoadRejection>();
        while (result.next()) {
            var row = result.current();
            var mapped = mapper.map(mapping.mappings(), row.values());
            if (mapped.error() != null) {
                rejections.add(new IngestionService.LoadRejection(
                        mapping.targetEntityType(),
                        null,
                        "mapping-rejected",
                        mapped.error()
                ));
                continue;
            }
            var payload = mapped.payload();
            externalIds.add(mapped.externalId());
            pending.add(new PendingRow(mapped.externalId(), payload, ingestion.checksumOf(payload)));
            if (pending.size() >= CHUNK_SIZE) {
                lastBatchId = flushPending(context, tenant, sourceSystem.code(), mapping.targetEntityType(), pending, rejections, event, chunk);
                pending.clear();
                rejections.clear();
                chunk++;
            }
        }
        if (!pending.isEmpty() || !rejections.isEmpty()) {
            lastBatchId = flushPending(context, tenant, sourceSystem.code(), mapping.targetEntityType(), pending, rejections, event, chunk);
        }
        return new Processed(lastBatchId, List.copyOf(externalIds));
    }

    private UUID flushPending(
            io.datapulse.kernel.CommandContext context,
            io.datapulse.kernel.TenantId tenant,
            String sourceSystemCode,
            String entityType,
            List<PendingRow> pending,
            List<IngestionService.LoadRejection> rejections,
            EventEnvelope event,
            int chunk
    ) {
        // Content-diff as one round-trip per chunk instead of one query per row (audit B5).
        var latest = ingestionRead.latestSourceVersions(
                tenant,
                sourceSystemCode,
                entityType,
                pending.stream().map(PendingRow::externalId).toList()
        );
        var records = new ArrayList<IngestionService.LoadRecord>();
        for (var row : pending) {
            var snapshot = latest.get(row.externalId());
            if (snapshot != null && snapshot.checksum().equals(row.checksum())) {
                continue;
            }
            records.add(new IngestionService.LoadRecord(entityType, row.externalId(), 1, row.payload(), row.checksum()));
        }
        return loadChunk(context, sourceSystemCode, entityType, records, rejections, event, chunk);
    }

    private record PendingRow(String externalId, java.util.Map<String, Object> payload, String checksum) {
    }

    private record Processed(UUID lastBatchId, List<String> externalIds) {
    }

    private UUID loadChunk(
            io.datapulse.kernel.CommandContext context,
            String sourceSystemCode,
            String entityType,
            List<IngestionService.LoadRecord> records,
            List<IngestionService.LoadRejection> rejections,
            EventEnvelope event,
            int chunk
    ) {
        var key = UUID.nameUUIDFromBytes((event.eventId() + "|load|" + chunk).getBytes(StandardCharsets.UTF_8));
        return ingestion.loadBatch(context, key, sourceSystemCode, List.copyOf(records), List.copyOf(rejections),
                "connector pull chunk " + chunk);
    }

    private ActiveMapping activeMapping(io.datapulse.kernel.TenantId tenant, UUID sourceObjectId) {
        var mapping = sources.listMappings(tenant).stream()
                .filter(item -> item.sourceObjectId().equals(sourceObjectId) && item.activeVersionId() != null)
                .findFirst()
                .orElseThrow(() -> new ConnectorConfigurationException("no active mapping for source object " + sourceObjectId));
        var version = sources.mappingVersion(tenant, mapping.activeVersionId())
                .orElseThrow(() -> new ConnectorConfigurationException("active mapping version not found"));
        return new ActiveMapping(mapping.targetEntityType(), version.mappings());
    }

    private record ActiveMapping(String targetEntityType, Object mappings) {
    }

    private static UUID parseUuid(Object value, String field) {
        if (value instanceof UUID uuid) {
            return uuid;
        }
        if (value instanceof String text) {
            try {
                return UUID.fromString(text);
            } catch (IllegalArgumentException exception) {
                throw new ConnectorConfigurationException(field + " is not a UUID");
            }
        }
        throw new ConnectorConfigurationException(field + " is missing");
    }

}
