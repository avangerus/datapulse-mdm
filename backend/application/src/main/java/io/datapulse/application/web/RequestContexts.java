package io.datapulse.application.web;

import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.http.HttpStatus;

@Component
public class RequestContexts {

    private final String tenantClaim;

    public RequestContexts(@Value("${datapulse.security.tenant-claim}") String tenantClaim) {
        this.tenantClaim = tenantClaim;
    }

    public TenantId tenantOf(Jwt jwt) {
        var claim = jwt.getClaimAsString(tenantClaim);
        if (claim == null || claim.isBlank()) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Token is missing the tenant claim");
        }
        try {
            return new TenantId(UUID.fromString(claim));
        } catch (IllegalArgumentException exception) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Tenant claim must be a UUID");
        }
    }

    public java.util.Set<String> rolesOf(Jwt jwt) {
        var roles = new java.util.LinkedHashSet<String>();
        var claimed = jwt.getClaimAsStringList("roles");
        if (claimed != null) {
            roles.addAll(claimed);
        }
        var scope = jwt.getClaimAsString("scope");
        if (scope != null) {
            for (var token : scope.split(" ")) {
                switch (token) {
                    case "mdm:steward" -> roles.add("data_steward");
                    case "mdm:change" -> roles.add("data_editor");
                    case "mdm:model" -> roles.add("model_designer");
                    case "mdm:ingest" -> roles.add("integration_service");
                    default -> { }
                }
            }
        }
        return roles;
    }

    // Raw OAuth scope membership check (distinct from rolesOf's mdm:steward -> data_steward business
    // role mapping): used where a controller must branch on capability (e.g. delivery-admin sees any
    // subscription's status; a plain consumer sees only its own) rather than gate the whole endpoint.
    public boolean hasScope(Jwt jwt, String scope) {
        var claimed = jwt.getClaimAsString("scope");
        if (claimed == null) {
            return false;
        }
        for (var token : claimed.split(" ")) {
            if (token.equals(scope)) {
                return true;
            }
        }
        return false;
    }

    public CommandContext commandContext(Jwt jwt, UUID correlationId) {
        return new CommandContext(
                tenantOf(jwt),
                jwt.getSubject(),
                UUID.randomUUID(),
                correlationId,
                Instant.now()
        );
    }
}
