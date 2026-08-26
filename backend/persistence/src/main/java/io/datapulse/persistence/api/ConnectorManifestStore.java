package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.util.List;
import java.util.UUID;

/**
 * Worker-side full-snapshot presence manifest (V0066): after a successful connector run the
 * external ids present in the slice are recorded compactly as an append-only fact, so absence
 * detection and freshness checks can reference what the source actually confirmed.
 */
public interface ConnectorManifestStore {

    void record(TenantId tenantId, String actor, UUID sourceObjectId, UUID runId, List<String> externalIds, String reason);
}
