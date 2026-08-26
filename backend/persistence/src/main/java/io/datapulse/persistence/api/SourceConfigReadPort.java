package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

/**
 * Read side of the source-onboarding Control Plane configuration (V0018): source systems, their
 * discovered objects (columns), and versioned column-to-attribute mappings. All queries run inside a
 * tenant transaction, so row-level security scopes every result to the caller's tenant.
 */
public interface SourceConfigReadPort {

    List<SourceSystemView> listSourceSystems(TenantId tenantId);

    Optional<SourceSystemView> sourceSystem(TenantId tenantId, UUID id);

    List<SourceObjectView> listSourceObjects(TenantId tenantId, UUID sourceSystemId);

    Optional<SourceObjectView> sourceObject(TenantId tenantId, UUID id);

    List<MappingView> listMappings(TenantId tenantId);

    Optional<MappingVersionView> mappingVersion(TenantId tenantId, UUID mappingVersionId);

    Optional<MappingVersionView> activeMappingVersion(TenantId tenantId, UUID sourceObjectId, String targetEntityType);

    /**
     * Append-only connector-run log for one source object (JDBC pull). Rows are ordered newest
     * first so the UI can show the latest run without paging.
     */
    List<ConnectorRunView> listConnectorRuns(TenantId tenantId, UUID sourceObjectId);

    /**
     * Absence issues produced by the full-snapshot policy for one source object. Returns the
     * LATEST issue per external id (ordered by external id) so the operator sees one open
     * issue per record; the append-only journal keeps the full history.
     */
    List<ConnectorAbsenceView> listConnectorAbsences(TenantId tenantId, UUID sourceObjectId);

    Optional<ConnectorProfileView> latestProfile(TenantId tenantId, UUID sourceObjectId);

    List<SliceManifestView> listSliceManifests(TenantId tenantId, UUID sourceObjectId, int limit);

    record SourceSystemView(
            UUID id,
            String code,
            String name,
            String description,
            String connectionType,
            String status,
            Instant createdAt,
            String createdBy,
            Object transportConfig,
            Integer scheduleSeconds,
            Integer freshnessExpectedSeconds,
            Instant lastRunAt,
            String lastRunStatus,
            String lastRunError,
            UUID lastRunBatchId
    ) {
    }

    record SourceObjectView(
            UUID id,
            UUID sourceSystemId,
            String code,
            String name,
            Object columns,
            Instant createdAt
    ) {
    }

    record ConnectorRunView(
            UUID id,
            UUID sourceObjectId,
            String eventType,
            UUID batchId,
            String errorCode,
            String errorMessage,
            Instant occurredAt,
            String actor,
            String reason
    ) {
    }

    record ConnectorAbsenceView(
            UUID id,
            String externalId,
            UUID runId,
            String status,
            String message,
            Instant createdAt
    ) {
    }

    record ConnectorProfileView(
            UUID id,
            long version,
            Object profile,
            Object drift,
            Instant createdAt
    ) {
    }

    record SliceManifestView(
            UUID id,
            UUID runId,
            Object externalIds,
            Instant createdAt
    ) {
    }

    record MappingView(
            UUID mappingDefinitionId,
            UUID sourceObjectId,
            String targetEntityType,
            Long activeVersion,
            UUID activeVersionId
    ) {
    }

    record MappingVersionView(
            UUID id,
            UUID mappingDefinitionId,
            long version,
            Object mappings,
            String checksum,
            String status,
            Instant createdAt
    ) {
    }
}
