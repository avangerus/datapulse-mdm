package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.MappingSuggestionService;
import io.datapulse.kernel.CanonicalJson;
import io.datapulse.kernel.Digests;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ModelReadPort;
import io.datapulse.persistence.api.SourceConfigReadPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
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
 * Versioned column-to-attribute mappings for the source-onboarding contour. Gated to {@code
 * mdm:configure}. A save creates a new draft mapping version (never mutates an existing one); activate
 * promotes a version and supersedes the previous active one. The mapping checksum is computed server
 * side from the canonical mappings so idempotency keys bind to real content.
 */
@RestController
@RequestMapping("/api/v1/mappings")
public class MappingController {

    private static final String IDENTIFIER_PATTERN = "^[a-z][a-z0-9-]{1,62}$";
    private static final String EXTERNAL_ID_TARGET = "__externalId__";
    private static final Set<String> ALLOWED_TRANSFORMS =
            Set.of("none", "trim", "lower", "upper", "number", "date", "phone", "email", "default");

    private final SourceConfigReadPort sources;
    private final ModelReadPort models;
    private final CommandGateway gateway;
    private final RequestContexts requestContexts;
    private final MappingSuggestionService suggestions;

    public MappingController(SourceConfigReadPort sources, ModelReadPort models, CommandGateway gateway,
                             RequestContexts requestContexts, MappingSuggestionService suggestions) {
        this.sources = sources;
        this.models = models;
        this.gateway = gateway;
        this.requestContexts = requestContexts;
        this.suggestions = suggestions;
    }

    @GetMapping("/suggest")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public MappingSuggestionPageResponse suggestMapping(
            @AuthenticationPrincipal Jwt jwt,
            @RequestParam UUID sourceObjectId,
            @RequestParam String targetEntityType
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var items = suggestions.suggest(tenant, sourceObjectId, targetEntityType).stream()
                .map(suggestion -> new MappingSuggestionResponse(
                        suggestion.sourceColumn(),
                        suggestion.targetAttribute(),
                        suggestion.transform(),
                        suggestion.confidence(),
                        suggestion.reason()))
                .toList();
        return new MappingSuggestionPageResponse(items);
    }

    @GetMapping
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public MappingPageResponse listMappings(@AuthenticationPrincipal Jwt jwt) {
        var tenant = requestContexts.tenantOf(jwt);
        var items = sources.listMappings(tenant).stream().map(MappingController::toMapping).toList();
        return new MappingPageResponse(items);
    }

    @GetMapping("/active")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public MappingVersionResponse activeMapping(
            @AuthenticationPrincipal Jwt jwt,
            @RequestParam UUID sourceObjectId,
            @RequestParam String targetEntityType
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        return sources.activeMappingVersion(tenant, sourceObjectId, targetEntityType).map(MappingController::toVersion)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "No active mapping for the given object and type"));
    }

    @GetMapping("/versions/{mappingVersionId}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public MappingVersionResponse getMappingVersion(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID mappingVersionId) {
        var tenant = requestContexts.tenantOf(jwt);
        return sources.mappingVersion(tenant, mappingVersionId).map(MappingController::toVersion)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Mapping version not found: " + mappingVersionId));
    }

    @PostMapping
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ResponseEntity<AcceptedCommand> saveMapping(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @Valid @RequestBody SaveMappingRequest request
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        // Fail-closed server-side validation — the server never trusts the client's mapping or
        // client-side validation result. A missing published model, an unknown source column / target
        // attribute / transform, a doubly-mapped target, a missing external id, or an unmapped required
        // attribute is rejected before anything is persisted.
        validateMapping(tenant, request.sourceObjectId(), request.targetEntityType(), request.mappings());
        var context = requestContexts.commandContext(jwt, correlationId);
        var reason = request.reason();
        var checksum = Digests.sha256Hex(CanonicalJson.write(request.mappings()));
        var payload = new HashMap<String, Object>();
        payload.put("sourceObjectId", request.sourceObjectId());
        payload.put("targetEntityType", request.targetEntityType());
        payload.put("mappings", request.mappings());
        payload.put("checksum", checksum);
        payload.put("reason", reason);
        var id = gateway.execute(new CommandGateway.Command(
                context, "save-mapping-version", "mapping", UUID.randomUUID(),
                "mapping.saved.v1", idempotencyKey, 0, reason, payload));
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @PostMapping("/versions/{mappingVersionId}/activate")
    @PreAuthorize("hasAuthority('SCOPE_mdm:configure')")
    public ResponseEntity<AcceptedCommand> activateMapping(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID mappingVersionId,
            @Valid @RequestBody ActivateMappingRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var reason = request.reason();
        var payload = new HashMap<String, Object>();
        payload.put("mappingVersionId", mappingVersionId);
        payload.put("reason", reason);
        var id = gateway.execute(new CommandGateway.Command(
                context, "activate-mapping-version", "mapping", mappingVersionId,
                "mapping.activated.v1", idempotencyKey, 0, reason, payload));
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    private void validateMapping(TenantId tenant, UUID sourceObjectId, String targetEntityType, List<Map<String, Object>> mappings) {
        var object = sources.sourceObject(tenant, sourceObjectId)
                .orElseThrow(() -> unprocessable("source object does not exist"));
        var columns = columnNames(object.columns());
        var model = models.latestPublished(tenant, targetEntityType)
                .orElseThrow(() -> unprocessable("no published model for target type " + targetEntityType));
        var attributes = modelAttributes(model.definition());

        var seenTargets = new HashSet<String>();
        var hasExternalId = false;
        for (var row : mappings) {
            var sourceColumn = asText(row.get("sourceColumn"));
            if (sourceColumn == null || !columns.contains(sourceColumn)) {
                throw unprocessable("unknown source column: " + sourceColumn);
            }
            if (Boolean.TRUE.equals(row.get("ignore"))) {
                continue;
            }
            var target = asText(row.get("targetAttribute"));
            if (target == null || target.isBlank()) {
                continue;
            }
            var transform = asText(row.get("transform"));
            if (transform != null && !ALLOWED_TRANSFORMS.contains(transform)) {
                throw unprocessable("unknown transform: " + transform);
            }
            if (EXTERNAL_ID_TARGET.equals(target)) {
                hasExternalId = true;
            } else if (!attributes.containsKey(target)) {
                throw unprocessable("unknown target attribute: " + target);
            }
            if (!seenTargets.add(target)) {
                throw unprocessable("target attribute mapped twice: " + target);
            }
        }
        if (!hasExternalId) {
            throw unprocessable("no source column is mapped to the external id");
        }
        for (var entry : attributes.entrySet()) {
            if (Boolean.TRUE.equals(entry.getValue()) && !seenTargets.contains(entry.getKey())) {
                throw unprocessable("required attribute not mapped: " + entry.getKey());
            }
        }
    }

    private static Set<String> columnNames(Object columns) {
        var names = new HashSet<String>();
        if (columns instanceof List<?> list) {
            for (var element : list) {
                if (element instanceof Map<?, ?> map) {
                    var name = asText(map.get("name"));
                    if (name != null) names.add(name);
                }
            }
        }
        return names;
    }

    private static Map<String, Boolean> modelAttributes(Map<String, Object> definition) {
        var attributes = new LinkedHashMap<String, Boolean>();
        if (definition.get("attributes") instanceof List<?> list) {
            for (var element : list) {
                if (element instanceof Map<?, ?> map) {
                    var name = asText(map.get("name"));
                    if (name != null) attributes.put(name, Boolean.TRUE.equals(map.get("required")));
                }
            }
        }
        return attributes;
    }

    private static String asText(Object value) {
        return value instanceof String text && !text.isBlank() ? text : null;
    }

    private static ResponseStatusException unprocessable(String detail) {
        return new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, detail);
    }

    private static MappingResponse toMapping(SourceConfigReadPort.MappingView view) {
        return new MappingResponse(view.mappingDefinitionId(), view.sourceObjectId(), view.targetEntityType(),
                view.activeVersion(), view.activeVersionId());
    }

    private static MappingVersionResponse toVersion(SourceConfigReadPort.MappingVersionView view) {
        return new MappingVersionResponse(view.id(), view.mappingDefinitionId(), view.version(),
                view.mappings(), view.checksum(), view.status(), view.createdAt().toString());
    }

    // Mapping rows are passed through as plain JSON objects
    // ([{sourceColumn, targetAttribute, transform, params, ignore}]) straight into the jsonb column.
    public record SaveMappingRequest(
            @NotNull UUID sourceObjectId,
            @NotBlank @Pattern(regexp = IDENTIFIER_PATTERN) String targetEntityType,
            @NotEmpty @Size(max = 500) List<@NotNull Map<String, Object>> mappings,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record ActivateMappingRequest(@NotBlank @Size(min = 3, max = 2000) String reason) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MappingResponse(UUID mappingDefinitionId, UUID sourceObjectId, String targetEntityType,
                                  Long activeVersion, UUID activeVersionId) {
    }

    public record MappingPageResponse(List<MappingResponse> items) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MappingSuggestionResponse(String sourceColumn, String targetAttribute, String transform, double confidence, String reason) {
    }

    public record MappingSuggestionPageResponse(List<MappingSuggestionResponse> items) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MappingVersionResponse(UUID id, UUID mappingDefinitionId, long version, Object mappings,
                                         String checksum, String status, String createdAt) {
    }
}
