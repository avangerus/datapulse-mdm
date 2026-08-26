package io.datapulse.application.web;

import io.datapulse.application.service.MasteringPolicyService;
import io.datapulse.persistence.api.MasteringPolicyReadPort;
import jakarta.validation.Valid;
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

@RestController
@RequestMapping("/api/v1/mastering-policies")
public class MasteringPolicyController {

    private final MasteringPolicyService policies;
    private final MasteringPolicyReadPort reads;
    private final RequestContexts requestContexts;

    public MasteringPolicyController(MasteringPolicyService policies, MasteringPolicyReadPort reads,
                                     RequestContexts requestContexts) {
        this.policies = policies;
        this.reads = reads;
        this.requestContexts = requestContexts;
    }

    @PostMapping
    @PreAuthorize("hasAuthority('SCOPE_mdm:model')")
    public ResponseEntity<AcceptedCommand> createDraft(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @Valid @RequestBody CreatePolicyRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = policies.createDraft(context, idempotencyKey, request.domain(), request.entityType(),
                request.componentVersions(), request.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @PostMapping("/{policyId}/publish")
    @PreAuthorize("hasAuthority('SCOPE_mdm:model')")
    public ResponseEntity<AcceptedCommand> publish(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID policyId,
            @Valid @RequestBody PublishPolicyRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = policies.publish(context, idempotencyKey, policyId, request.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @PostMapping("/{policyId}/reapply")
    @PreAuthorize("hasAuthority('SCOPE_mdm:model')")
    public ResponseEntity<AcceptedCommand> reapply(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID policyId,
            @Valid @RequestBody PublishPolicyRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = policies.reapply(context, idempotencyKey, policyId, request.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @GetMapping
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public PolicyPageResponse list(
            @AuthenticationPrincipal Jwt jwt,
            @RequestParam String domain,
            @RequestParam String entityType
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var items = reads.listPolicies(tenant, domain, entityType).stream().map(MasteringPolicyController::toResponse).toList();
        return new PolicyPageResponse(items);
    }

    @GetMapping("/{policyId}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public PolicyResponse get(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID policyId
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        return reads.policy(tenant, policyId).map(MasteringPolicyController::toResponse)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Policy not found"));
    }

    @GetMapping("/{policyId}/diff")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public PolicyDiffResponse diff(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID policyId,
            @RequestParam UUID otherId
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        return new PolicyDiffResponse(policies.diff(tenant, policyId, otherId));
    }

    private static PolicyResponse toResponse(MasteringPolicyReadPort.PolicyView view) {
        return new PolicyResponse(
                view.id(),
                view.domain(),
                view.entityType(),
                view.version(),
                view.status(),
                view.componentVersions(),
                view.reason(),
                view.createdBy(),
                view.approvedBy(),
                view.createdAt().toString(),
                view.publishedAt() == null ? null : view.publishedAt().toString());
    }

    public record CreatePolicyRequest(
            @NotBlank @Size(max = 120) String domain,
            @NotBlank @Size(max = 120) String entityType,
            @NotNull Map<String, Object> componentVersions,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record PublishPolicyRequest(
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record PolicyResponse(
            UUID id,
            String domain,
            String entityType,
            long version,
            String status,
            Object componentVersions,
            String reason,
            String createdBy,
            String approvedBy,
            String createdAt,
            String publishedAt
    ) {
    }

    public record PolicyPageResponse(List<PolicyResponse> items) {
    }

    public record PolicyDiffResponse(List<String> changes) {
    }
}
