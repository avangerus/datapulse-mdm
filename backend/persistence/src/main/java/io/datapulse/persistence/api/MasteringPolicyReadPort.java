package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

/**
 * Read side of the Mastering Policy aggregate (V0067): versioned composition per domain+entity
 * type with a vector of component versions.
 */
public interface MasteringPolicyReadPort {

    List<PolicyView> listPolicies(TenantId tenantId, String domain, String entityType);

    Optional<PolicyView> policy(TenantId tenantId, UUID policyId);

    Optional<Long> latestPublishedVersion(TenantId tenantId, String domain, String entityType);

    record PolicyView(
            UUID id,
            String domain,
            String entityType,
            long version,
            String status,
            Object componentVersions,
            String reason,
            String createdBy,
            String approvedBy,
            Instant createdAt,
            Instant publishedAt
    ) {
    }
}
