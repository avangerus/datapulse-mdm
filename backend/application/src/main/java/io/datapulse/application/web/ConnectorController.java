package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.ConnectorService;
import io.datapulse.application.service.ConnectorConfigurationException;
import io.datapulse.application.service.ConnectorPreviewService;
import io.datapulse.application.service.ConnectorProfilingService;
import io.datapulse.application.service.ConnectorSecrets;
import io.datapulse.connectors.api.PullRequest;
import io.datapulse.connectors.api.PullTransport;
import io.datapulse.connectors.api.PullException;
import io.datapulse.persistence.api.SourceConfigReadPort;
import io.datapulse.sourcedata.api.ColumnProfiler;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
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

/**
 * JDBC-pull connector contour: transport configuration and manual run enqueueing. All operations
 * require {@code mdm:configure}; the secret value itself never crosses this boundary, only a
 * reference that the worker resolves from the environment.
 */
@RestController
@RequestMapping("/api/v1/source-systems")
public class ConnectorController {

    private final ConnectorService connectors;
    private final SourceConfigReadPort sources;
    private final RequestContexts requestContexts;
    private final PullTransport transport;
    private final ConnectorSecrets secrets;
    private final ConnectorPreviewService previewService;
    private final ConnectorProfilingService profilingService;

    public ConnectorController(ConnectorService connectors, SourceConfigReadPort sources, RequestContexts requestContexts,
                               PullTransport transport, ConnectorSecrets secrets, ConnectorPreviewService previewService,
                               ConnectorProfilingService profilingService) {
        this.connectors = connectors;
        this.sources = sources;
        this.requestContexts = requestContexts;
        this.transport = transport;
        this.secrets = secrets;
        this.previewService = previewService;
        this.profilingService = profilingService;
    }

    @GetMapping("/{sourceSystemId}/objects/discover")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public DiscoverColumnsResponse discoverColumns(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID sourceSystemId
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var system = sources.sourceSystem(tenant, sourceSystemId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Source system not found"));
        if (!"jdbc-pull".equals(system.connectionType())) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Discovery is only available for jdbc-pull sources");
        }
        if (!(system.transportConfig() instanceof Map<?, ?> config)) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Transport config is missing");
        }
        var jdbcUrl = text(config, "jdbcUrl");
        var username = text(config, "username");
        var secretRef = text(config, "secretRef");
        var query = text(config, "query");
        try {
            var columns = transport.describe(new PullRequest(jdbcUrl, username, secrets.resolve(secretRef), query));
            return new DiscoverColumnsResponse(columns.stream()
                    .map(column -> new DiscoveredColumn(column.name(), column.jdbcType()))
                    .toList());
        } catch (PullException | IllegalArgumentException exception) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT,
                    "Discovery failed: " + exception.getMessage());
        }
    }

    @PostMapping("/{sourceSystemId}/objects/discover")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public DiscoverColumnsResponse discoverColumnsWithConfig(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID sourceSystemId,
            @Valid @RequestBody DiscoverRequest request
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var system = sources.sourceSystem(tenant, sourceSystemId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Source system not found"));
        if (!"jdbc-pull".equals(system.connectionType())) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Discovery is only available for jdbc-pull sources");
        }
        if (!(request.transportConfig() instanceof Map<?, ?> config)) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Transport config is missing");
        }
        var jdbcUrl = text(config, "jdbcUrl");
        var username = text(config, "username");
        var secretRef = text(config, "secretRef");
        var query = text(config, "query");
        try {
            var columns = transport.describe(new PullRequest(jdbcUrl, username, secrets.resolve(secretRef), query));
            return new DiscoverColumnsResponse(columns.stream()
                    .map(column -> new DiscoveredColumn(column.name(), column.jdbcType()))
                    .toList());
        } catch (PullException | IllegalArgumentException exception) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT,
                    "Discovery failed: " + exception.getMessage());
        }
    }

    @PostMapping("/{sourceSystemId}/transport")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ResponseEntity<AcceptedCommand> saveTransport(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID sourceSystemId,
            @Valid @RequestBody SaveTransportRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = connectors.saveTransport(
                context,
                idempotencyKey,
                sourceSystemId,
                request.transportConfig(),
                request.scheduleSeconds(),
                request.freshnessExpectedSeconds(),
                request.reason()
        );
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @PostMapping("/{sourceSystemId}/objects/{sourceObjectId}/runs")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ResponseEntity<AcceptedCommand> enqueueRun(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID sourceSystemId,
            @PathVariable UUID sourceObjectId,
            @Valid @RequestBody EnqueueRunRequest request
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var object = sources.sourceObject(tenant, sourceObjectId)
                .filter(item -> item.sourceSystemId().equals(sourceSystemId))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Source object not found"));
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = connectors.enqueueRun(context, idempotencyKey, sourceObjectId, request.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @GetMapping("/{sourceSystemId}/objects/{sourceObjectId}/runs")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ConnectorRunPageResponse listRuns(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID sourceSystemId,
            @PathVariable UUID sourceObjectId
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var object = sources.sourceObject(tenant, sourceObjectId)
                .filter(item -> item.sourceSystemId().equals(sourceSystemId))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Source object not found"));
        var items = sources.listConnectorRuns(tenant, object.id()).stream().map(ConnectorController::toRun).toList();
        return new ConnectorRunPageResponse(items);
    }

    @GetMapping("/{sourceSystemId}/objects/{sourceObjectId}/absences")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ConnectorAbsencePageResponse listAbsences(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID sourceSystemId,
            @PathVariable UUID sourceObjectId
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var object = sources.sourceObject(tenant, sourceObjectId)
                .filter(item -> item.sourceSystemId().equals(sourceSystemId))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Source object not found"));
        var items = sources.listConnectorAbsences(tenant, object.id()).stream()
                .map(ConnectorController::toAbsence)
                .toList();
        return new ConnectorAbsencePageResponse(items);
    }

    @PostMapping("/{sourceSystemId}/objects/{sourceObjectId}/preview")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ConnectorPreviewResponse preview(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID sourceSystemId,
            @PathVariable UUID sourceObjectId,
            @Valid @RequestBody PreviewRequest request
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        try {
            var preview = previewService.preview(
                    tenant, sourceSystemId, sourceObjectId, request.maxRows() == null ? 20 : request.maxRows());
            return new ConnectorPreviewResponse(
                    preview.rows().stream().map(ConnectorController::toPreviewRow).toList(),
                    preview.truncated()
            );
        } catch (ConnectorConfigurationException exception) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT,
                    "Connector preview failed: " + exception.getMessage());
        }
    }

    @PostMapping("/{sourceSystemId}/objects/{sourceObjectId}/profile")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ProfileResponse saveProfile(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID sourceSystemId,
            @PathVariable UUID sourceObjectId,
            @Valid @RequestBody ProfileRequest request
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        try {
            var result = profilingService.profile(
                    tenant,
                    sourceSystemId,
                    sourceObjectId,
                    request.maxRows() == null ? 500 : request.maxRows(),
                    request.includeRawSamples() == null ? false : request.includeRawSamples(),
                    requestContexts.commandContext(jwt, correlationId),
                    idempotencyKey,
                    request.reason());
            return new ProfileResponse(result.profileId(), result.profile(), result.drift(),
                    result.rowsScanned(), result.sampleTruncated());
        } catch (ConnectorConfigurationException exception) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT,
                    "Connector profiling failed: " + exception.getMessage());
        }
    }

    @GetMapping("/{sourceSystemId}/objects/{sourceObjectId}/profile")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ProfileResponse getProfile(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID sourceSystemId,
            @PathVariable UUID sourceObjectId
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var profile = sources.latestProfile(tenant, sourceObjectId)
                .filter(item -> sources.sourceObject(tenant, sourceObjectId)
                        .map(object -> object.sourceSystemId().equals(sourceSystemId)).orElse(false))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "No profile for the source object"));
        var parsed = ColumnProfiler.fromJson(profile.profile());
        return new ProfileResponse(profile.id(), profile.profile(), profile.drift(),
                parsed.rowsScanned(), parsed.sampleTruncated());
    }

    @GetMapping("/{sourceSystemId}/objects/{sourceObjectId}/manifests")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public SliceManifestPageResponse listManifests(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID sourceSystemId,
            @PathVariable UUID sourceObjectId,
            @RequestParam(name = "limit", defaultValue = "10") @Min(1) @Max(50) int limit
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        sources.sourceObject(tenant, sourceObjectId)
                .filter(item -> item.sourceSystemId().equals(sourceSystemId))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Source object not found"));
        var items = sources.listSliceManifests(tenant, sourceObjectId, limit).stream()
                .map(manifest -> new SliceManifestResponse(
                        manifest.id(),
                        manifest.runId(),
                        manifest.externalIds(),
                        manifest.createdAt().toString()))
                .toList();
        return new SliceManifestPageResponse(items);
    }

    @PostMapping("/{sourceSystemId}/objects/{sourceObjectId}/suggest-model")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public Map<String, Object> suggestModel(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID sourceSystemId,
            @PathVariable UUID sourceObjectId,
            @Valid @RequestBody SuggestModelRequest request
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        try {
            return profilingService.suggestModel(tenant, sourceObjectId);
        } catch (ConnectorConfigurationException exception) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT,
                    "Model suggestion failed: " + exception.getMessage());
        }
    }

    private static ConnectorRunResponse toRun(SourceConfigReadPort.ConnectorRunView view) {
        return new ConnectorRunResponse(
                view.id(),
                view.sourceObjectId(),
                view.eventType(),
                view.batchId(),
                view.errorCode(),
                view.errorMessage(),
                view.occurredAt().toString(),
                view.actor(),
                view.reason()
        );
    }

    private static ConnectorAbsenceResponse toAbsence(SourceConfigReadPort.ConnectorAbsenceView view) {
        return new ConnectorAbsenceResponse(
                view.id(),
                view.externalId(),
                view.runId(),
                view.status(),
                view.message(),
                view.createdAt().toString()
        );
    }

    private static ConnectorPreviewRowResponse toPreviewRow(ConnectorPreviewService.PreviewRow row) {
        return new ConnectorPreviewRowResponse(
                row.values(),
                row.externalId(),
                row.status(),
                row.payload(),
                row.error()
        );
    }

    public record SaveTransportRequest(
            @NotNull Map<String, Object> transportConfig,
            @Min(1) @Max(604800) Integer scheduleSeconds,
            @Min(1) @Max(604800) Integer freshnessExpectedSeconds,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record EnqueueRunRequest(
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ConnectorRunResponse(
            UUID id,
            UUID sourceObjectId,
            String eventType,
            UUID batchId,
            String errorCode,
            String errorMessage,
            String occurredAt,
            String actor,
            String reason
    ) {
    }

    public record ConnectorRunPageResponse(List<ConnectorRunResponse> items) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ConnectorAbsenceResponse(
            UUID id,
            String externalId,
            UUID runId,
            String status,
            String message,
            String createdAt
    ) {
    }

    public record ConnectorAbsencePageResponse(List<ConnectorAbsenceResponse> items) {
    }

    public record PreviewRequest(
            @Min(1) @Max(100) Integer maxRows,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ConnectorPreviewRowResponse(
            Map<String, Object> values,
            String externalId,
            String status,
            Map<String, Object> payload,
            String error
    ) {
    }

    public record ConnectorPreviewResponse(List<ConnectorPreviewRowResponse> items, boolean truncated) {
    }

    public record ProfileRequest(
            @Min(1) @Max(1000) Integer maxRows,
            Boolean includeRawSamples,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record ProfileResponse(
            UUID profileId,
            Object profile,
            Object drift,
            long rowsScanned,
            boolean sampleTruncated
    ) {
    }

    public record SliceManifestResponse(
            UUID id,
            UUID runId,
            Object externalIds,
            String createdAt
    ) {
    }

    public record SliceManifestPageResponse(List<SliceManifestResponse> items) {
    }

    public record SuggestModelRequest(
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record DiscoveredColumn(String name, String jdbcType) {
    }

    public record DiscoverColumnsResponse(List<DiscoveredColumn> items) {
    }

    public record DiscoverRequest(
            @NotNull Map<String, Object> transportConfig,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    private static String text(Map<?, ?> map, String key) {
        var value = map.get(key);
        if (!(value instanceof String string) || string.isBlank()) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT,
                    "Transport config field " + key + " is required");
        }
        return string;
    }
}
