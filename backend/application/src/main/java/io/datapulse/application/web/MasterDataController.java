package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.persistence.api.MasterDataReadPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Size;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.http.HttpStatus;

@RestController
@RequestMapping("/api/v1/entities")
public class MasterDataController {

    private final MasterDataReadPort masterData;
    private final CommandGateway gateway;
    private final RequestContexts requestContexts;

    public MasterDataController(MasterDataReadPort masterData, CommandGateway gateway, RequestContexts requestContexts) {
        this.masterData = masterData;
        this.gateway = gateway;
        this.requestContexts = requestContexts;
    }

    @GetMapping("/{entityType}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public EntityPageResponse listEntities(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable String entityType,
            @RequestParam(required = false) String q,
            @RequestParam(required = false) String externalId,
            @RequestParam(required = false) String sourceSystem,
            @RequestParam(required = false) String lifecycleState,
            @RequestParam(required = false) Integer pageSize,
            @RequestParam(required = false) String pageToken
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var size = resolvePageSize(pageSize);
        var offset = resolveOffset(pageToken);
        var filter = new MasterDataReadPort.EntityFilter(
                Optional.ofNullable(q),
                Optional.ofNullable(externalId),
                Optional.ofNullable(sourceSystem),
                Optional.ofNullable(lifecycleState)
        );
        var page = masterData.listEntities(tenant, entityType, filter, size, offset);
        var items = page.items().stream().map(MasterDataController::toSummary).toList();
        return new EntityPageResponse(items, page.nextPageToken().orElse(null));
    }

    @GetMapping("/{entityType}/{entityId}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public ResponseEntity<GoldenRecordResponse> getGoldenRecord(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable String entityType,
            @PathVariable UUID entityId
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var view = masterData.latestGolden(tenant, entityType, entityId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Golden record not found: " + entityId));
        var response = toGoldenRecord(view);
        return ResponseEntity.ok().eTag("\"" + view.version() + "\"").body(response);
    }

    @GetMapping("/{entityType}/{entityId}/versions")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public EntityVersionPageResponse listEntityVersions(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID entityId,
            @RequestParam(required = false) Integer pageSize,
            @RequestParam(required = false) String pageToken
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var size = resolvePageSize(pageSize);
        var offset = resolveOffset(pageToken);
        var items = masterData.versions(tenant, entityId, size, offset);
        var responses = items.stream().map(MasterDataController::toVersionSummary).toList();
        var nextPageToken = items.size() == size ? String.valueOf(offset + size) : null;
        return new EntityVersionPageResponse(responses, nextPageToken);
    }

    @GetMapping("/{entityType}/{entityId}/versions/{version}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public GoldenRecordResponse getEntityVersion(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable String entityType,
            @PathVariable UUID entityId,
            @PathVariable long version
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var view = masterData.goldenVersion(tenant, entityType, entityId, version)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Golden record version not found: " + entityId + "@" + version));
        return toGoldenRecord(view);
    }

    @GetMapping("/{entityType}/{entityId}/sources")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public EntitySourcesResponse listEntitySources(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID entityId,
            @RequestParam(required = false, defaultValue = "false") boolean includeRemoved
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var items = masterData.sources(tenant, entityId, includeRemoved).stream()
                .map(MasterDataController::toMembership)
                .toList();
        return new EntitySourcesResponse(items);
    }

    @GetMapping("/{entityType}/{entityId}/lineage")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public EntityLineageResponse getEntityLineage(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable String entityType,
            @PathVariable UUID entityId
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var timeline = masterData.lineage(tenant, entityId).stream()
                .map(MasterDataController::toLineageEvent)
                .toList();
        return new EntityLineageResponse(entityId, entityType, timeline);
    }

    @PostMapping("/{entityType}/{entityId}/unmerge")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> unmergeEntity(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID entityId,
            @Valid @RequestBody UnmergeEntityRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var payload = new HashMap<String, Object>();
        payload.put("masterEntityId", entityId);
        payload.put("sourceRecordIds", request.sourceRecordIds());
        payload.put("reason", request.reason());
        var commandId = gateway.execute(new CommandGateway.Command(
                context,
                "unmerge-entity",
                "master-entity",
                entityId,
                "entity.membership-removed.v1",
                idempotencyKey,
                0,
                request.reason(),
                payload
        ));
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    private static int resolvePageSize(Integer pageSize) {
        return pageSize == null ? 50 : Math.min(pageSize, 200);
    }

    private static int resolveOffset(String pageToken) {
        return (pageToken == null || pageToken.isBlank()) ? 0 : Integer.parseInt(pageToken);
    }

    private static EntitySummaryResponse toSummary(MasterDataReadPort.EntitySummary summary) {
        var summaryValues = summary.summaryValues().stream()
                .map(value -> new SummaryValueResponse(value.attribute(), value.label(), value.value()))
                .toList();
        return new EntitySummaryResponse(
                summary.entityId(),
                summary.entityType(),
                summary.version(),
                summary.lifecycleState(),
                summary.qualityScore(),
                summary.updatedAt(),
                summary.displayName(),
                summaryValues,
                summary.sourceSystems()
        );
    }

    private static GoldenRecordResponse toGoldenRecord(MasterDataReadPort.GoldenRecordView view) {
        var provenance = view.provenance().stream().map(MasterDataController::toProvenance).toList();
        var lifecycleState = view.lifecycleState() == null ? "draft" : view.lifecycleState();
        return new GoldenRecordResponse(
                view.entityId(),
                view.entityType(),
                view.version(),
                view.schemaVersion(),
                view.payload(),
                lifecycleState,
                view.qualityScore(),
                provenance
        );
    }

    private static ProvenanceResponse toProvenance(MasterDataReadPort.ProvenanceView view) {
        return new ProvenanceResponse(
                view.attributePath(),
                view.sourceRecordVersionId(),
                view.selectionRuleId(),
                view.confidence(),
                view.manualOverride(),
                view.selectedAt(),
                view.selectedValue(),
                view.sourceSystem(),
                view.sourceExternalId()
        );
    }

    private static VersionSummaryResponse toVersionSummary(MasterDataReadPort.VersionSummary summary) {
        var lifecycleState = summary.lifecycleState() == null ? "draft" : summary.lifecycleState();
        return new VersionSummaryResponse(
                summary.version(),
                summary.status(),
                lifecycleState,
                summary.qualityScore(),
                summary.calculatedAt(),
                summary.publishedAt()
        );
    }

    private static MembershipResponse toMembership(MasterDataReadPort.MembershipView view) {
        return new MembershipResponse(
                view.sourceRecordId(),
                view.sourceSystem(),
                view.sourceEntityType(),
                view.externalId(),
                view.membershipType(),
                view.addedAt(),
                view.removedAt()
        );
    }

    private static LineageEventResponse toLineageEvent(MasterDataReadPort.LineageEventView view) {
        return new LineageEventResponse(
                view.occurredAt(),
                view.action(),
                view.objectType(),
                view.objectId(),
                view.actor(),
                view.reason(),
                view.newVersion(),
                view.details()
        );
    }

    public record UnmergeEntityRequest(
            @NotEmpty List<UUID> sourceRecordIds,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record EntitySummaryResponse(
            UUID entityId,
            String entityType,
            long version,
            String lifecycleState,
            BigDecimal qualityScore,
            Instant updatedAt,
            String displayName,
            List<SummaryValueResponse> summaryValues,
            String sourceSystems
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SummaryValueResponse(String attribute, String label, String value) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record EntityPageResponse(List<EntitySummaryResponse> items, String nextPageToken) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProvenanceResponse(
            String attributePath,
            UUID sourceRecordVersionId,
            String selectionRuleId,
            BigDecimal confidence,
            boolean manualOverride,
            Instant selectedAt,
            Object selectedValue,
            String sourceSystem,
            String sourceExternalId
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record GoldenRecordResponse(
            UUID entityId,
            String entityType,
            long version,
            long schemaVersion,
            Map<String, Object> payload,
            String lifecycleState,
            BigDecimal qualityScore,
            List<ProvenanceResponse> provenance
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record VersionSummaryResponse(
            long version,
            String status,
            String lifecycleState,
            BigDecimal qualityScore,
            Instant calculatedAt,
            Instant publishedAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record EntityVersionPageResponse(List<VersionSummaryResponse> items, String nextPageToken) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MembershipResponse(
            UUID sourceRecordId,
            String sourceSystem,
            String sourceEntityType,
            String externalId,
            String membershipType,
            Instant addedAt,
            Instant removedAt
    ) {
    }

    public record EntitySourcesResponse(List<MembershipResponse> items) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record LineageEventResponse(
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

    public record EntityLineageResponse(UUID entityId, String entityType, List<LineageEventResponse> timeline) {
    }
}
