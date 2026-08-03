package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.ChangeRequestService;
import io.datapulse.persistence.api.ChangeReadPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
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
@RequestMapping("/api/v1")
public class ChangeController {

    private final ChangeReadPort changes;
    private final ChangeRequestService changeRequests;
    private final RequestContexts requestContexts;

    public ChangeController(ChangeReadPort changes, ChangeRequestService changeRequests, RequestContexts requestContexts) {
        this.changes = changes;
        this.changeRequests = changeRequests;
        this.requestContexts = requestContexts;
    }

    @GetMapping("/change-requests")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public ChangeRequestPageResponse listChangeRequests(
            @AuthenticationPrincipal Jwt jwt,
            @RequestParam(required = false) UUID entityId,
            @RequestParam(required = false) String status,
            @RequestParam(required = false) Integer pageSize,
            @RequestParam(required = false) String pageToken
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var size = resolvePageSize(pageSize);
        var offset = resolveOffset(pageToken);
        var page = changes.listChangeRequests(tenant, Optional.ofNullable(entityId), Optional.ofNullable(status), size, offset);
        var items = page.items().stream().map(ChangeController::toSummary).toList();
        return new ChangeRequestPageResponse(items, page.nextPageToken().orElse(null));
    }

    @GetMapping("/change-requests/{changeRequestId}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public ResponseEntity<ChangeRequestDetailResponse> getChangeRequest(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID changeRequestId) {
        var tenant = requestContexts.tenantOf(jwt);
        var view = changes.changeRequest(tenant, changeRequestId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Change request not found: " + changeRequestId));
        var response = toDetail(view);
        return ResponseEntity.ok().eTag("\"" + view.status() + "\"").body(response);
    }

    @PostMapping(path = "/entities/{entityId}/change-requests", consumes = {"application/json", "application/json-patch+json"})
    @PreAuthorize("hasAuthority('SCOPE_mdm:change')")
    public ResponseEntity<AcceptedCommand> createChangeRequest(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID entityId,
            @Valid @RequestBody CreateChangeRequestBody request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var patch = request.changes().stream().map(ChangeController::toPatchEntry).toList();
        var commandId = changeRequests.create(context, idempotencyKey, entityId, request.baseVersion(), patch, request.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/change-requests/{changeRequestId}/submit")
    @PreAuthorize("hasAuthority('SCOPE_mdm:change')")
    public ResponseEntity<AcceptedCommand> submitChangeRequest(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID changeRequestId
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var commandId = changeRequests.transition(context, idempotencyKey, changeRequestId, "submit", "change request submitted");
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/change-requests/{changeRequestId}/approve")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> approveChangeRequest(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID changeRequestId,
            @Valid @RequestBody ChangeRequestDecisionBody request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var commandId = changeRequests.transition(context, idempotencyKey, changeRequestId, "approve", request.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/change-requests/{changeRequestId}/reject")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> rejectChangeRequest(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID changeRequestId,
            @Valid @RequestBody ChangeRequestDecisionBody request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var commandId = changeRequests.transition(context, idempotencyKey, changeRequestId, "reject", request.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/change-requests/{changeRequestId}/publish")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> publishChangeRequest(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID changeRequestId
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var commandId = changeRequests.publish(context, idempotencyKey, changeRequestId, "change request publication");
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    private static int resolvePageSize(Integer pageSize) {
        return pageSize == null ? 50 : Math.min(pageSize, 200);
    }

    private static int resolveOffset(String pageToken) {
        return (pageToken == null || pageToken.isBlank()) ? 0 : Integer.parseInt(pageToken);
    }

    private static Map<String, Object> toPatchEntry(ChangeOperationRequest operation) {
        var entry = new HashMap<String, Object>();
        entry.put("op", operation.op());
        entry.put("path", operation.path());
        if (operation.value() != null) {
            entry.put("value", operation.value());
        }
        return entry;
    }

    private static ChangeRequestSummaryResponse toSummary(ChangeReadPort.ChangeRequestView view) {
        return new ChangeRequestSummaryResponse(
                view.changeRequestId(),
                view.masterEntityId(),
                view.status(),
                view.baseVersion(),
                view.reason(),
                view.requestedBy(),
                view.createdAt(),
                view.decidedBy(),
                view.decidedAt()
        );
    }

    private static ChangeRequestDetailResponse toDetail(ChangeReadPort.ChangeRequestView view) {
        var changesResponse = view.changes().stream().map(ChangeController::toOperationResponse).toList();
        return new ChangeRequestDetailResponse(
                view.changeRequestId(),
                view.masterEntityId(),
                view.entityType(),
                view.status(),
                view.baseVersion(),
                view.reason(),
                view.requestedBy(),
                view.createdAt(),
                view.decidedBy(),
                view.decidedAt(),
                changesResponse
        );
    }

    private static ChangeOperationResponse toOperationResponse(Map<String, Object> change) {
        var op = (String) change.get("op");
        var path = (String) change.get("path");
        var value = change.get("value");
        return new ChangeOperationResponse(op, path, value);
    }

    public record ChangeOperationRequest(
            @NotBlank @Pattern(regexp = "^(add|remove|replace|test)$") String op,
            @NotBlank @Pattern(regexp = "/.*") String path,
            Object value
    ) {
    }

    public record CreateChangeRequestBody(
            @Min(1) long baseVersion,
            @NotBlank @Size(min = 3, max = 2000) String reason,
            @NotEmpty List<@Valid ChangeOperationRequest> changes
    ) {
    }

    public record ChangeRequestDecisionBody(@NotBlank @Size(min = 3, max = 2000) String reason) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ChangeRequestSummaryResponse(
            UUID changeRequestId,
            UUID entityId,
            String status,
            long baseVersion,
            String reason,
            String requestedBy,
            Instant createdAt,
            String decidedBy,
            Instant decidedAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ChangeRequestPageResponse(List<ChangeRequestSummaryResponse> items, String nextPageToken) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ChangeOperationResponse(String op, String path, Object value) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ChangeRequestDetailResponse(
            UUID changeRequestId,
            UUID entityId,
            String entityType,
            String status,
            long baseVersion,
            String reason,
            String requestedBy,
            Instant createdAt,
            String decidedBy,
            Instant decidedAt,
            List<ChangeOperationResponse> changes
    ) {
    }
}
