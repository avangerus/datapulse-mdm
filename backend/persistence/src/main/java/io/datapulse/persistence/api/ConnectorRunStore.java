package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.util.UUID;

/**
 * Append-only connector-run journal written by the connector-pull worker. The database owns the
 * tenant scoping, the audit trail and the freshness columns on the source system; the worker only
 * reports what happened.
 */
public interface ConnectorRunStore {

    /**
     * @param eventType one of {@code run.started}, {@code run.succeeded}, {@code run.failed}
     */
    void record(TenantId tenantId, UUID sourceObjectId, String eventType, UUID batchId,
                String errorCode, String errorMessage, String actor, String reason);
}
