package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.persistence.api.StewardshipReadPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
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
@RequestMapping("/api/v1/match-cases")
public class StewardshipController {

    private final StewardshipReadPort stewardship;
    private final CommandGateway gateway;
    private final RequestContexts requestContexts;

    public StewardshipController(StewardshipReadPort stewardship, CommandGateway gateway, RequestContexts requestContexts) {
        this.stewardship = stewardship;
        this.gateway = gateway;
        this.requestContexts = requestContexts;
    }

    @GetMapping
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public MatchCasePageResponse listMatchCases(
            @AuthenticationPrincipal Jwt jwt,
            @RequestParam(required = false) String entityType,
            @RequestParam(required = false) UUID entityId,
            @RequestParam(required = false) String status,
            @RequestParam(required = false) BigDecimal minScore,
            @RequestParam(required = false) Integer pageSize,
            @RequestParam(required = false) String pageToken
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var size = resolvePageSize(pageSize);
        var offset = resolveOffset(pageToken);
        var filter = new StewardshipReadPort.MatchCaseFilter(
                Optional.ofNullable(entityType),
                Optional.ofNullable(entityId),
                Optional.ofNullable(status),
                Optional.ofNullable(minScore)
        );
        var page = stewardship.listMatchCases(tenant, filter, size, offset);
        var items = page.items().stream().map(StewardshipController::toSummary).toList();
        return new MatchCasePageResponse(items, page.nextPageToken().orElse(null));
    }

    @GetMapping("/{matchCaseId}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public ResponseEntity<MatchCaseResponse> getMatchCase(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID matchCaseId) {
        var tenant = requestContexts.tenantOf(jwt);
        var detail = stewardship.matchCase(tenant, matchCaseId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Match case not found: " + matchCaseId));
        var response = toDetail(detail);
        return ResponseEntity.ok().eTag("\"" + detail.summary().status() + "\"").body(response);
    }

    @PostMapping("/{matchCaseId}/merge")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> mergeMatchCase(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID matchCaseId,
            @Valid @RequestBody MergeMatchCaseRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var payload = new HashMap<String, Object>();
        payload.put("matchCaseId", matchCaseId);
        if (request.targetEntityId() != null) {
            payload.put("targetMasterEntityId", request.targetEntityId());
        }
        payload.put("reason", request.reason());
        var commandId = gateway.execute(new CommandGateway.Command(
                context,
                "merge-match-case",
                "match-case",
                matchCaseId,
                "match-case.resolved.v1",
                idempotencyKey,
                0,
                request.reason(),
                payload
        ));
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/{matchCaseId}/reject")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> rejectMatchCase(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID matchCaseId,
            @Valid @RequestBody RejectMatchCaseRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var payload = new HashMap<String, Object>();
        payload.put("matchCaseId", matchCaseId);
        payload.put("resolution", request.resolution());
        payload.put("reason", request.reason());
        var commandId = gateway.execute(new CommandGateway.Command(
                context,
                "reject-match-case",
                "match-case",
                matchCaseId,
                "match-case.resolved.v1",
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

    private static MatchCaseSummaryResponse toSummary(StewardshipReadPort.MatchCaseSummary summary) {
        return new MatchCaseSummaryResponse(
                summary.matchCaseId(),
                summary.entityType(),
                summary.status(),
                summary.decision(),
                summary.score(),
                summary.createdAt(),
                summary.resolvedAt(),
                summary.resolvedBy()
        );
    }

    private static MatchCaseResponse toDetail(StewardshipReadPort.MatchCaseDetail detail) {
        var summary = detail.summary();
        return new MatchCaseResponse(
                summary.matchCaseId(),
                summary.entityType(),
                summary.status(),
                summary.decision(),
                summary.score(),
                summary.createdAt(),
                summary.resolvedAt(),
                summary.resolvedBy(),
                toPreview(detail.left()),
                toPreview(detail.right()),
                detail.explanations()
        );
    }

    private static SourceRecordPreviewResponse toPreview(StewardshipReadPort.RecordPreview preview) {
        return new SourceRecordPreviewResponse(
                preview.sourceRecordId(),
                preview.sourceSystem(),
                preview.sourceEntityType(),
                preview.externalId(),
                preview.payload()
        );
    }

    public record MergeMatchCaseRequest(
            @NotBlank @Size(min = 3, max = 2000) String reason,
            UUID targetEntityId
    ) {
    }

    public record RejectMatchCaseRequest(
            @NotBlank @Size(min = 3, max = 2000) String reason,
            @NotBlank @Pattern(regexp = "^(no-match|cannot-link|defer)$") String resolution
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MatchCaseSummaryResponse(
            UUID matchCaseId,
            String entityType,
            String status,
            String decision,
            BigDecimal score,
            Instant createdAt,
            Instant resolvedAt,
            String resolvedBy
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MatchCasePageResponse(List<MatchCaseSummaryResponse> items, String nextPageToken) {
    }

    public record SourceRecordPreviewResponse(
            UUID sourceRecordId,
            String sourceSystem,
            String sourceEntityType,
            String externalId,
            Map<String, Object> payload
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MatchCaseResponse(
            UUID matchCaseId,
            String entityType,
            String status,
            String decision,
            BigDecimal score,
            Instant createdAt,
            Instant resolvedAt,
            String resolvedBy,
            SourceRecordPreviewResponse left,
            SourceRecordPreviewResponse right,
            List<Map<String, Object>> explanations
    ) {
    }
}
