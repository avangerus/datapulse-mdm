package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.persistence.api.PipelineOpsPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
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
 * The operator's surface over pipeline events held in terminal quarantine.
 *
 * <p>Deliberately NOT part of {@code DeliveryController}: that class owns the delivery bounded
 * context, whose own {@code /delivery/quarantine} means something entirely different (masters
 * withheld from delivery). Two concepts that share a word must not share a class, or a later
 * reader will merge them.
 *
 * <p>Both operations are administrative operation of the platform rather than daily stewardship,
 * so they sit behind {@code mdm:configure}. The scope is never sufficient on its own: the redrive
 * function verifies the mapped business role against {@code mdm_security.actor_role_binding},
 * which the runtime database role cannot write.
 */
@RestController
@RequestMapping("/api/v1/pipeline")
public class PipelineController {

    private final PipelineOpsPort pipelineOps;
    private final RequestContexts requestContexts;

    public PipelineController(PipelineOpsPort pipelineOps, RequestContexts requestContexts) {
        this.pipelineOps = pipelineOps;
        this.requestContexts = requestContexts;
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PipelineQuarantineEntryResponse(
            UUID eventId,
            String consumer,
            String eventType,
            String aggregateType,
            UUID aggregateId,
            UUID correlationId,
            Instant occurredAt,
            Instant quarantinedAt,
            int attempts,
            String lastErrorCode,
            String failureClass,
            int redriveCount,
            BusinessReferenceResponse businessReference
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record BusinessReferenceResponse(
            String label,
            String context,
            BusinessReferenceTargetResponse target
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record BusinessReferenceTargetResponse(
            String resourceType,
            UUID resourceId,
            String entityType
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PipelineQuarantinePageResponse(
            List<PipelineQuarantineEntryResponse> items,
            String nextPageToken
    ) {
    }

    public record RedrivePipelineEventRequest(
            @NotBlank @Size(max = 64) String consumer,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    // Side-effect-free inventory. Keyset-paginated by an explicit bounded limit rather than
    // returning an unbounded set or silently hiding rows after the first page.
    @GetMapping("/quarantine")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public PipelineQuarantinePageResponse quarantine(
            @AuthenticationPrincipal Jwt jwt,
            @RequestParam(name = "limit", defaultValue = "50") int limit,
            @RequestParam(name = "pageToken", required = false) String pageToken
    ) {
        if (limit < 1 || limit > 200) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "limit must be between 1 and 200");
        }
        var tenant = requestContexts.tenantOf(jwt);
        // mdm:configure permits technical operational triage. Business identities are a separate
        // raw read capability, so a configure-only caller receives the established old shape.
        var includeBusinessReference = requestContexts.hasScope(jwt, "mdm:read");
        var page = pipelineOps.listQuarantine(
                tenant, jwt.getSubject(), limit, decodeCursor(pageToken), includeBusinessReference);
        return new PipelineQuarantinePageResponse(
                page.items().stream().map(event -> toEntry(event, includeBusinessReference)).toList(),
                encodeCursor(page.nextCursor()));
    }

    @PostMapping("/quarantine/{eventId}/redrive")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ResponseEntity<AcceptedCommand> redrive(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID eventId,
            @Valid @RequestBody RedrivePipelineEventRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        // The business role is derived from the token's scopes here, but it is CHECKED in the
        // database against a binding app_runtime cannot write — so a forged or over-broad token
        // still cannot redrive anything.
        if (!requestContexts.rolesOf(jwt).contains(PLATFORM_OPERATOR)) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Caller does not hold the platform operator role");
        }
        var redriveId = pipelineOps.redrive(
                context, eventId, request.consumer(), PLATFORM_OPERATOR, request.reason(), idempotencyKey);
        return ResponseEntity.accepted().body(new AcceptedCommand(redriveId, "accepted"));
    }

    private static final String PLATFORM_OPERATOR = "platform_operator";

    private static String encodeCursor(PipelineOpsPort.QuarantineCursor cursor) {
        if (cursor == null) return null;
        var raw = cursor.quarantinedAt() + "\n" + cursor.eventId() + "\n" + cursor.consumer();
        return Base64.getUrlEncoder().withoutPadding().encodeToString(raw.getBytes(StandardCharsets.UTF_8));
    }

    private static PipelineOpsPort.QuarantineCursor decodeCursor(String token) {
        if (token == null || token.isBlank()) return null;
        try {
            var raw = new String(Base64.getUrlDecoder().decode(token), StandardCharsets.UTF_8);
            var fields = raw.split("\\n", -1);
            if (fields.length != 3 || fields[2].isBlank() || fields[2].contains("\r")) {
                throw new IllegalArgumentException("malformed page token");
            }
            return new PipelineOpsPort.QuarantineCursor(
                    Instant.parse(fields[0]), UUID.fromString(fields[1]), fields[2]);
        } catch (IllegalArgumentException | DateTimeParseException exception) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "pageToken is invalid");
        }
    }

    private static PipelineQuarantineEntryResponse toEntry(
            PipelineOpsPort.QuarantinedEvent event, boolean includeBusinessReference) {
        return new PipelineQuarantineEntryResponse(
                event.eventId(),
                event.consumer(),
                event.eventType(),
                event.aggregateType(),
                event.aggregateId(),
                event.correlationId(),
                event.occurredAt(),
                event.quarantinedAt(),
                event.attempts(),
                event.lastErrorCode(),
                event.failureClass(),
                event.redriveCount(),
                includeBusinessReference ? toBusinessReference(event.businessReference()) : null);
    }

    private static BusinessReferenceResponse toBusinessReference(PipelineOpsPort.BusinessReference reference) {
        if (reference == null) return null;
        var target = reference.target();
        return new BusinessReferenceResponse(
                reference.label(),
                reference.context(),
                target == null ? null : new BusinessReferenceTargetResponse(
                        target.resourceType(), target.resourceId(), target.entityType()));
    }
}
