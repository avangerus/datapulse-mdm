package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.util.List;
import java.util.UUID;

/**
 * Worker-side full-snapshot absence bookkeeping (V0065). The database owns the policy: present
 * external ids are marked as seen by the current run; previously seen ids missing from the run
 * become an append-only {@code issue} absence fact, never an automatic retire.
 */
public interface ConnectorAbsenceStore {

    /**
     * @return number of absence issues recorded for this run (0 when the snapshot is complete)
     */
    int syncSnapshotSeen(TenantId tenantId, String actor, UUID sourceObjectId, UUID runId, List<String> externalIds);
}
