package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.controlplane.api.ModelValidation;
import io.datapulse.kernel.CanonicalJson;
import io.datapulse.kernel.Digests;
import io.datapulse.persistence.api.ModelReadPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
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
@RequestMapping("/api/v1/models")
public class ModelController {

    private static final String IDENTIFIER_PATTERN = "^[a-z][a-z0-9-]{1,62}$";

    private final ModelReadPort models;
    private final CommandGateway gateway;
    private final RequestContexts requestContexts;

    public ModelController(ModelReadPort models, CommandGateway gateway, RequestContexts requestContexts) {
        this.models = models;
        this.gateway = gateway;
        this.requestContexts = requestContexts;
    }

    @GetMapping
    @PreAuthorize("hasAnyAuthority('SCOPE_mdm:read', 'SCOPE_mdm:delivery-admin')")
    public ModelPageResponse listModels(
            @AuthenticationPrincipal Jwt jwt,
            @RequestParam(required = false) Integer pageSize,
            @RequestParam(required = false) String pageToken
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var size = resolvePageSize(pageSize);
        var offset = resolveOffset(pageToken);
        var items = models.listModels(tenant, size, offset);
        var responses = items.stream().map(ModelController::toSummary).toList();
        var nextPageToken = items.size() == size ? String.valueOf(offset + size) : null;
        return new ModelPageResponse(responses, nextPageToken);
    }

    @GetMapping("/{modelId}")
    @PreAuthorize("hasAnyAuthority('SCOPE_mdm:read', 'SCOPE_mdm:delivery-admin')")
    public ModelDefinitionResponse getModel(@AuthenticationPrincipal Jwt jwt, @PathVariable String modelId) {
        var tenant = requestContexts.tenantOf(jwt);
        var view = models.latestPublished(tenant, modelId)
                .orElseThrow(() -> new org.springframework.web.server.ResponseStatusException(
                        org.springframework.http.HttpStatus.NOT_FOUND, "Published model not found: " + modelId));
        return new ModelDefinitionResponse(view.modelId(), view.version(), view.status(), view.definition());
    }

    @PostMapping
    @PreAuthorize("hasAuthority('SCOPE_mdm:model')")
    public ResponseEntity<AcceptedCommand> createModel(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @Valid @RequestBody ModelDraftRequest request
    ) {
        var issues = ModelValidation.validate(request.definition());
        if (!issues.isEmpty()) {
            var first = issues.getFirst();
            throw new IllegalArgumentException("invalid model: " + first.path() + " " + first.message());
        }
        var context = requestContexts.commandContext(jwt, correlationId);
        var checksum = Digests.sha256Hex(CanonicalJson.write(request.definition()));
        var reason = "model draft";
        var payload = new HashMap<String, Object>();
        payload.put("modelId", request.modelId());
        payload.put("definition", request.definition());
        payload.put("checksum", checksum);
        payload.put("reason", reason);
        var commandId = gateway.execute(new CommandGateway.Command(
                context,
                "create-model-version",
                "model",
                UUID.randomUUID(),
                "model.drafted.v1",
                idempotencyKey,
                0,
                reason,
                payload
        ));
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/{modelId}/validate")
    @PreAuthorize("hasAuthority('SCOPE_mdm:model')")
    public ModelValidationResultResponse validateModel(
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable String modelId,
            @Valid @RequestBody ValidateModelRequest request
    ) {
        var issues = ModelValidation.validate(request.definition());
        var errors = issues.stream().map(issue -> new ModelValidationIssueResponse(issue.path(), issue.message())).toList();
        return new ModelValidationResultResponse(issues.isEmpty(), errors);
    }

    @PostMapping("/{modelId}/publish")
    @PreAuthorize("hasAuthority('SCOPE_mdm:model')")
    public ResponseEntity<AcceptedCommand> publishModel(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable String modelId,
            @Valid @RequestBody PublishModelRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var payload = new HashMap<String, Object>();
        payload.put("modelId", modelId);
        payload.put("baseVersion", request.baseVersion());
        payload.put("reason", request.reason());
        var commandId = gateway.execute(new CommandGateway.Command(
                context,
                "publish-model-version",
                "model",
                UUID.randomUUID(),
                "model.published.v1",
                idempotencyKey,
                request.baseVersion(),
                request.reason(),
                payload
        ));
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @GetMapping("/{modelId}/versions")
    @PreAuthorize("hasAnyAuthority('SCOPE_mdm:read', 'SCOPE_mdm:delivery-admin')")
    public ModelVersionPageResponse listModelVersions(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable String modelId,
            @RequestParam(required = false) Integer pageSize,
            @RequestParam(required = false) String pageToken
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var size = resolvePageSize(pageSize);
        var offset = resolveOffset(pageToken);
        var items = models.versions(tenant, modelId, size, offset);
        var responses = items.stream().map(ModelController::toVersionSummary).toList();
        var nextPageToken = items.size() == size ? String.valueOf(offset + size) : null;
        return new ModelVersionPageResponse(responses, nextPageToken);
    }

    private static int resolvePageSize(Integer pageSize) {
        return pageSize == null ? 50 : Math.min(pageSize, 200);
    }

    private static int resolveOffset(String pageToken) {
        return (pageToken == null || pageToken.isBlank()) ? 0 : Integer.parseInt(pageToken);
    }

    private static ModelSummaryResponse toSummary(ModelReadPort.ModelSummary summary) {
        var presentation = summary.presentation() == null ? null : new ModelPresentationSummaryResponse(
                summary.presentation().domainLabel(),
                summary.presentation().singularLabel(),
                summary.presentation().pluralLabel());
        return new ModelSummaryResponse(
                summary.modelId(),
                summary.latestVersion(),
                summary.status(),
                summary.domain(),
                summary.entityType(),
                presentation);
    }

    private static ModelVersionSummaryResponse toVersionSummary(ModelReadPort.ModelVersionView view) {
        return new ModelVersionSummaryResponse(view.version(), view.status(), view.checksum(), view.createdAt());
    }

    public record ModelDraftRequest(
            @NotBlank @Pattern(regexp = IDENTIFIER_PATTERN) String modelId,
            @NotNull Map<String, Object> definition
    ) {
    }

    public record ValidateModelRequest(@NotNull Map<String, Object> definition) {
    }

    public record PublishModelRequest(
            @Min(1) long baseVersion,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelSummaryResponse(
            String modelId,
            long latestVersion,
            String status,
            String domain,
            String entityType,
            ModelPresentationSummaryResponse presentation
    ) {
    }

    public record ModelPresentationSummaryResponse(String domainLabel, String singularLabel, String pluralLabel) {
    }

    public record ModelDefinitionResponse(String modelId, long version, String status, Map<String, Object> definition) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelPageResponse(List<ModelSummaryResponse> items, String nextPageToken) {
    }

    public record ModelValidationIssueResponse(String path, String message) {
    }

    public record ModelValidationResultResponse(boolean valid, List<ModelValidationIssueResponse> errors) {
    }

    public record ModelVersionSummaryResponse(long version, String status, String checksum, Instant createdAt) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ModelVersionPageResponse(List<ModelVersionSummaryResponse> items, String nextPageToken) {
    }
}
