package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.persistence.api.SourceConfigReadPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.util.HashMap;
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
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

/**
 * Admin/integration source-onboarding contour. Every endpoint requires the narrow, non-default
 * {@code mdm:configure} scope, so a data steward (who does not hold it) is refused at the backend
 * independent of the frontend. Reads are gated too: the whole contour is hidden from stewards.
 */
@RestController
@RequestMapping("/api/v1/source-systems")
public class SourceController {

    private final SourceConfigReadPort sources;
    private final CommandGateway gateway;
    private final RequestContexts requestContexts;

    public SourceController(SourceConfigReadPort sources, CommandGateway gateway, RequestContexts requestContexts) {
        this.sources = sources;
        this.gateway = gateway;
        this.requestContexts = requestContexts;
    }

    @GetMapping
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public SourceSystemPageResponse listSourceSystems(@AuthenticationPrincipal Jwt jwt) {
        var tenant = requestContexts.tenantOf(jwt);
        var items = sources.listSourceSystems(tenant).stream().map(SourceController::toSystem).toList();
        return new SourceSystemPageResponse(items);
    }

    @GetMapping("/{sourceSystemId}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public SourceSystemResponse getSourceSystem(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID sourceSystemId) {
        var tenant = requestContexts.tenantOf(jwt);
        return sources.sourceSystem(tenant, sourceSystemId).map(SourceController::toSystem)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Source system not found: " + sourceSystemId));
    }

    @PostMapping
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ResponseEntity<AcceptedCommand> createSourceSystem(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @Valid @RequestBody CreateSourceSystemRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var reason = request.reason();
        var payload = new HashMap<String, Object>();
        payload.put("name", request.name());
        payload.put("description", request.description() == null ? "" : request.description());
        payload.put("connectionType", request.connectionType());
        payload.put("reason", reason);
        var id = gateway.execute(new CommandGateway.Command(
                context, "create-source-system", "source-system", UUID.randomUUID(),
                "source-system.created.v1", idempotencyKey, 0, reason, payload));
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @GetMapping("/{sourceSystemId}/objects")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public SourceObjectPageResponse listSourceObjects(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID sourceSystemId) {
        var tenant = requestContexts.tenantOf(jwt);
        var items = sources.listSourceObjects(tenant, sourceSystemId).stream().map(SourceController::toObject).toList();
        return new SourceObjectPageResponse(items);
    }

    @PostMapping("/{sourceSystemId}/objects")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ResponseEntity<AcceptedCommand> createSourceObject(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID sourceSystemId,
            @Valid @RequestBody CreateSourceObjectRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var reason = request.reason();
        var payload = new HashMap<String, Object>();
        payload.put("sourceSystemId", sourceSystemId);
        payload.put("name", request.name());
        payload.put("columns", request.columns());
        payload.put("reason", reason);
        var id = gateway.execute(new CommandGateway.Command(
                context, "create-source-object", "source-object", UUID.randomUUID(),
                "source-object.added.v1", idempotencyKey, 0, reason, payload));
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    private static SourceSystemResponse toSystem(SourceConfigReadPort.SourceSystemView view) {
        return new SourceSystemResponse(view.id(), view.code(), view.name(), view.description(),
                view.connectionType(), view.status(), view.createdAt().toString(),
                view.transportConfig(), view.scheduleSeconds(), view.freshnessExpectedSeconds(),
                view.lastRunAt() == null ? null : view.lastRunAt().toString(),
                view.lastRunStatus(), view.lastRunError(), view.lastRunBatchId());
    }

    private static SourceObjectResponse toObject(SourceConfigReadPort.SourceObjectView view) {
        return new SourceObjectResponse(view.id(), view.sourceSystemId(), view.code(), view.name(),
                view.columns(), view.createdAt().toString());
    }

    public record CreateSourceSystemRequest(
            @NotBlank @Size(min = 1, max = 200) String name,
            @Size(max = 2000) String description,
            @NotBlank @Pattern(regexp = "^(csv-file|rest-api|jdbc-pull|file-sftp|file-s3|file-smb)$") String connectionType,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    // Columns are passed through as plain JSON objects ([{name, type, samples:[...]}]) so they serialize
    // straight into the jsonb column; the SQL function validates the array shape.
    public record CreateSourceObjectRequest(
            @NotBlank @Size(min = 1, max = 200) String name,
            @NotEmpty @Size(max = 500) List<@NotNull Map<String, Object>> columns,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record SourceSystemResponse(UUID id, String code, String name, String description,
                                       String connectionType, String status, String createdAt,
                                       Object transportConfig, Integer scheduleSeconds,
                                       Integer freshnessExpectedSeconds, String lastRunAt,
                                       String lastRunStatus, String lastRunError, UUID lastRunBatchId) {
    }

    public record SourceSystemPageResponse(List<SourceSystemResponse> items) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SourceObjectResponse(UUID id, UUID sourceSystemId, String code, String name,
                                       Object columns, String createdAt) {
    }

    public record SourceObjectPageResponse(List<SourceObjectResponse> items) {
    }
}
