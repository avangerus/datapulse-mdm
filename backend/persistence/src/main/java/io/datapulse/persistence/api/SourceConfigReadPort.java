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

    record SourceSystemView(
            UUID id,
            String code,
            String name,
            String description,
            String connectionType,
            String status,
            Instant createdAt,
            String createdBy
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
