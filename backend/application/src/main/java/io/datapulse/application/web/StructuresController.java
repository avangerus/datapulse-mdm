package io.datapulse.application.web;

import io.datapulse.persistence.api.StructuresReadPort;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** W7 structures read API: the steward-facing reference ambiguity queue (T31). */
@RestController
@RequestMapping("/api/v1/structures")
public class StructuresController {

    private final StructuresReadPort structures;
    private final RequestContexts requestContexts;

    public StructuresController(StructuresReadPort structures, RequestContexts requestContexts) {
        this.structures = structures;
        this.requestContexts = requestContexts;
    }

    @GetMapping("/ambiguities")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public List<AmbiguityResponse> ambiguities(@AuthenticationPrincipal Jwt jwt) {
        var tenant = requestContexts.tenantOf(jwt);
        return structures.openAmbiguities(tenant).stream()
                .map(ambiguity -> new AmbiguityResponse(
                        ambiguity.id(),
                        ambiguity.referencingEntityType(),
                        ambiguity.referencingMasterEntityId(),
                        ambiguity.attributeName(),
                        ambiguity.recordedMasterEntityId(),
                        ambiguity.survivorMasterEntityId(),
                        ambiguity.explanation(),
                        ambiguity.createdAt()
                ))
                .toList();
    }

    public record AmbiguityResponse(
            UUID id,
            String referencingEntityType,
            UUID referencingMasterEntityId,
            String attributeName,
            UUID recordedMasterEntityId,
            UUID survivorMasterEntityId,
            String explanation,
            Instant createdAt
    ) {
    }
}
