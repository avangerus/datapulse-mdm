package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;

public interface ModelReadPort {

    List<ModelSummary> listModels(TenantId tenantId, int pageSize, int offset);

    List<ModelVersionView> versions(TenantId tenantId, String modelId, int pageSize, int offset);

    Optional<ModelVersionView> latestPublished(TenantId tenantId, String modelId);

    record ModelSummary(String modelId, long latestVersion, String status) {
    }

    record ModelVersionView(
            String modelId,
            long version,
            String status,
            String checksum,
            Instant createdAt,
            Map<String, Object> definition
    ) {
    }
}
