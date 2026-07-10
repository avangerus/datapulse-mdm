package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.LifecycleService;
import io.datapulse.persistence.api.OverrideReadPort;
import io.datapulse.persistence.api.QualityReadPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.HashMap;
import java.util.List;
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

@RestController
@RequestMapping("/api/v1")
public class GovernanceController {

    private final RequestContexts requestContexts;
    private final LifecycleService lifecycleService;
    private final CommandGateway gateway;
    private final QualityReadPort quality;
    private final OverrideReadPort overrides;

    public GovernanceController(
            RequestContexts requestContexts,
            LifecycleService lifecycleService,
            CommandGateway gateway,
            QualityReadPort quality,
            OverrideReadPort overrides
    ) {
        this.requestContexts = requestContexts;
        this.lifecycleService = lifecycleService;
        this.gateway = gateway;
        this.quality = quality;
        this.overrides = overrides;
    }

    @PostMapping("/entities/{entityType}/{entityId}/lifecycle")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> transitionEntityLifecycle(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable String entityType,
            @PathVariable UUID entityId,
            @Valid @RequestBody LifecycleTransitionRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var commandId = lifecycleService.transition(
                context, idempotencyKey, entityType, entityId, request.event(), request.baseVersion(), request.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/entities/{entityType}/{entityId}/approvals")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> approveEntityLifecycle(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable String entityType,
            @PathVariable UUID entityId,
            @Valid @RequestBody LifecycleTransitionRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var commandId = lifecycleService.approve(
                context, requestContexts.rolesOf(jwt), idempotencyKey, entityType, entityId,
                request.event(), request.baseVersion(), request.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @GetMapping("/entities/{entityType}/{entityId}/quality-issues")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public QualityIssuePageResponse listQualityIssues(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable String entityType,
            @PathVariable UUID entityId,
            @RequestParam(required = false) String status
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var items = quality.issues(tenant, entityId, Optional.ofNullable(status)).stream()
                .map(GovernanceController::toQualityIssue)
                .toList();
        return new QualityIssuePageResponse(items);
    }

    @PostMapping("/quality-issues/{issueId}/resolve")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> resolveQualityIssue(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID issueId,
            @Valid @RequestBody ResolveQualityIssueRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var payload = new HashMap<String, Object>();
        payload.put("issueId", issueId);
        payload.put("newStatus", request.status());
        payload.put("reason", request.reason());
        var commandId = gateway.execute(new CommandGateway.Command(
                context,
                "resolve-validation-issue",
                "validation-issue",
                issueId,
                "quality-issue.resolved.v1",
                idempotencyKey,
                0,
                request.reason(),
                payload
        ));
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @GetMapping("/entities/{entityType}/{entityId}/overrides")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public ManualOverridePageResponse listManualOverrides(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable String entityType,
            @PathVariable UUID entityId
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var items = overrides.activeOverrides(tenant, entityId).stream()
                .map(GovernanceController::toManualOverride)
                .toList();
        return new ManualOverridePageResponse(items);
    }

    @PostMapping("/entities/{entityType}/{entityId}/overrides")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> setManualOverride(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable String entityType,
            @PathVariable UUID entityId,
            @Valid @RequestBody SetManualOverrideRequest request
    ) {
        if (request.validUntil() != null) {
            try {
                OffsetDateTime.parse(request.validUntil());
            } catch (DateTimeParseException exception) {
                throw new IllegalArgumentException("validUntil must be an ISO-8601 date-time: " + request.validUntil());
            }
        }
        var context = requestContexts.commandContext(jwt, correlationId);
        var payload = new HashMap<String, Object>();
        payload.put("masterEntityId", entityId);
        payload.put("attributePath", request.attributePath());
        payload.put("value", request.value());
        if (request.validUntil() != null) {
            payload.put("validUntil", request.validUntil());
        }
        payload.put("reason", request.reason());
        var commandId = gateway.execute(new CommandGateway.Command(
                context,
                "set-manual-override",
                "manual-override",
                entityId,
                "manual-override.set.v1",
                idempotencyKey,
                0,
                request.reason(),
                payload
        ));
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/overrides/{overrideId}/release")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> releaseManualOverride(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID overrideId,
            @Valid @RequestBody ReleaseManualOverrideRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var payload = new HashMap<String, Object>();
        payload.put("overrideId", overrideId);
        payload.put("reason", request.reason());
        var commandId = gateway.execute(new CommandGateway.Command(
                context,
                "release-manual-override",
                "manual-override",
                overrideId,
                "manual-override.released.v1",
                idempotencyKey,
                0,
                request.reason(),
                payload
        ));
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    private static QualityIssueResponse toQualityIssue(QualityReadPort.IssueView view) {
        return new QualityIssueResponse(
                view.issueId(),
                view.masterEntityId(),
                view.ruleId(),
                view.attributePath(),
                view.severity(),
                view.message(),
                view.actualValue(),
                view.status(),
                view.assignedTo(),
                view.resolvedBy(),
                view.resolutionReason(),
                view.createdAt() == null ? null : view.createdAt().toString(),
                view.resolvedAt() == null ? null : view.resolvedAt().toString()
        );
    }

    private static ManualOverrideResponse toManualOverride(OverrideReadPort.OverrideView view) {
        return new ManualOverrideResponse(
                view.overrideId(),
                view.masterEntityId(),
                view.attributePath(),
                view.value(),
                view.lockedBy(),
                view.reason(),
                view.lockedAt() == null ? null : view.lockedAt().toString(),
                view.validUntil() == null ? null : view.validUntil().toString()
        );
    }

    public record LifecycleTransitionRequest(
            @NotNull @Pattern(regexp = "^[a-z][a-z0-9-]{1,62}$") String event,
            @NotNull @Min(1) Long baseVersion,
            @NotNull @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record ResolveQualityIssueRequest(
            @NotNull @Pattern(regexp = "^(acknowledged|waived|fixed)$") String status,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record SetManualOverrideRequest(
            @NotNull @Pattern(regexp = "^/.*") String attributePath,
            @NotNull Object value,
            String validUntil,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record ReleaseManualOverrideRequest(
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record QualityIssueResponse(
            UUID issueId,
            UUID entityId,
            String ruleId,
            String attributePath,
            String severity,
            String message,
            Object actualValue,
            String status,
            String assignedTo,
            String resolvedBy,
            String resolutionReason,
            String createdAt,
            String resolvedAt
    ) {
    }

    public record QualityIssuePageResponse(List<QualityIssueResponse> items) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ManualOverrideResponse(
            UUID overrideId,
            UUID entityId,
            String attributePath,
            Object value,
            String lockedBy,
            String reason,
            String lockedAt,
            String validUntil
    ) {
    }

    public record ManualOverridePageResponse(List<ManualOverrideResponse> items) {
    }
}
