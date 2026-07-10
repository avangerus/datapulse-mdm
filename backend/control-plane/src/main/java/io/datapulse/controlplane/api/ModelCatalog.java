package io.datapulse.controlplane.api;

import io.datapulse.kernel.TenantId;
import java.util.Optional;

public interface ModelCatalog {
    Optional<PublishedModel> published(TenantId tenantId, String modelId, long version);
}

