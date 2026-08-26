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
        addMappedRoles(roles, jwt.getClaimAsStringList("realm_roles"));
        var scope = jwt.getClaimAsString("scope");
        if (scope != null) addMappedRoles(roles, java.util.List.of(scope.split(" ")));
        return roles;
    }

    private static void addMappedRoles(java.util.Set<String> roles, java.util.List<String> claims) {
        if (claims == null) return;
        for (var token : claims) {
            switch (token) {
                case "mdm:steward" -> roles.add("data_steward");
                case "mdm:change" -> roles.add("data_editor");
                case "mdm:model" -> roles.add("model_designer");
                case "mdm:ingest" -> roles.add("integration_service");
                // Administrative operation of the platform itself, kept separate from daily
                // stewardship. mdm_api.redrive_pipeline_event verifies this role against
                // mdm_security.actor_role_binding, which app_runtime cannot write, so the
                // scope/realm claim alone is never sufficient — the database is the authority.
                case "mdm:configure" -> roles.add("platform_operator");
                default -> { }
            }
        }
    }

    // Raw OAuth scope membership check (distinct from rolesOf's mdm:steward -> data_steward business
    // role mapping): used where a controller must branch on capability (e.g. delivery-admin sees any
    // subscription's status; a plain consumer sees only its own) rather than gate the whole endpoint.
    public boolean hasScope(Jwt jwt, String scope) {
        var claimed = jwt.getClaimAsString("scope");
        if (claimed != null) {
            for (var token : claimed.split(" ")) {
                if (token.equals(scope)) return true;
            }
        }
        // Deployments may bind a capability to a human/service account as a realm role rather
        // than as a client-default scope. SecurityConfig maps mdm:* realm roles to the same
        // SCOPE_* authorities; branch checks must use the same capability source or a role-bound
        // delivery-admin would be treated as an ordinary consumer for status reads.
        return jwt.getClaimAsStringList("realm_roles") != null
                && jwt.getClaimAsStringList("realm_roles").contains(scope);
    }

    public CommandContext commandContext(Jwt jwt, UUID correlationId) {
        var tenant = tenantOf(jwt);
        // Reuse the MDC requestId established by MdcRequestFilter so the audit trail
        // (audit_event.request_id), the Problem response and every structured log line of this
        // request share ONE id; commands issued outside a request keep a fresh random id.
        var requestId = requestIdFromMdc();
        org.slf4j.MDC.put("tenantId", tenant.value().toString());
        org.slf4j.MDC.put("actorId", jwt.getSubject());
        return new CommandContext(
                tenant,
                jwt.getSubject(),
                requestId,
                correlationId,
                Instant.now()
        );
    }

    private static UUID requestIdFromMdc() {
        var mdcRequestId = org.slf4j.MDC.get(io.datapulse.application.web.MdcRequestFilter.REQUEST_ID);
        if (mdcRequestId != null) {
            try {
                return UUID.fromString(mdcRequestId);
            } catch (IllegalArgumentException ignored) {
                // fall through to a fresh id
            }
        }
        return UUID.randomUUID();
    }
}
