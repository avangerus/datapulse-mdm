package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

public interface MasterDataReadPort {

    Optional<GoldenRecordView> latestGolden(TenantId tenantId, String entityType, UUID entityId);

    Optional<GoldenRecordView> goldenVersion(TenantId tenantId, String entityType, UUID entityId, long version);

    Page<EntitySummary> listEntities(TenantId tenantId, String entityType, EntityFilter filter, int pageSize, int offset);

    List<VersionSummary> versions(TenantId tenantId, UUID entityId, int pageSize, int offset);

    List<MembershipView> sources(TenantId tenantId, UUID entityId, boolean includeRemoved);

    List<LineageEventView> lineage(TenantId tenantId, UUID entityId);

    /**
     * The persisted initiator (real author) of a golden version — the change-request
     * requester or the source-record submitter — used for the lifecycle separation-of-duties
     * check. Empty when the version predates origin tracking.
     */
    Optional<String> goldenInitiator(TenantId tenantId, UUID entityId, long version);

    record EntityFilter(
            Optional<String> query,
            Optional<String> externalId,
            Optional<String> sourceSystem,
            Optional<String> lifecycleState
    ) {
    }

    record GoldenRecordView(
            UUID entityId,
            String entityType,
            long version,
            long schemaVersion,
            Map<String, Object> payload,
            String lifecycleState,
            BigDecimal qualityScore,
            String status,
            Instant calculatedAt,
            List<ProvenanceView> provenance
    ) {
    }

    record ProvenanceView(
            String attributePath,
            Object selectedValue,
            UUID sourceRecordVersionId,
            String selectionRuleId,
            BigDecimal confidence,
            boolean manualOverride,
            Instant selectedAt,
            String sourceSystem,
            String sourceExternalId
    ) {
    }

    record EntitySummary(
            UUID entityId,
            String entityType,
            long version,
            String lifecycleState,
            BigDecimal qualityScore,
            Instant updatedAt,
            String displayName,
            List<SummaryValue> summaryValues,
            String sourceSystems
    ) {
        public EntitySummary {
            summaryValues = List.copyOf(summaryValues);
        }
    }

    /**
     * One column of the generic list projection: a declared list attribute, its human-readable
     * label from the published model, and the record's value (null when the payload has none).
     * The projection is an allowlist — only attributes named in the model's presentation appear.
     */
    record SummaryValue(String attribute, String label, String value) {
    }

    record VersionSummary(
            long version,
            String status,
            String lifecycleState,
            BigDecimal qualityScore,
            Instant calculatedAt,
            Instant publishedAt
    ) {
    }

    record MembershipView(
            UUID sourceRecordId,
            String sourceSystem,
            String sourceEntityType,
            String externalId,
            String membershipType,
            Instant addedAt,
            Instant removedAt
    ) {
    }

    record LineageEventView(
            Instant occurredAt,
            String action,
            String objectType,
            UUID objectId,
            String actor,
            String reason,
            Long newVersion,
            Map<String, Object> details
    ) {
    }
}
