package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.util.List;
import java.util.UUID;

/**
 * Cross-tenant due-source inventory for the connector scheduler. The database owns the due
 * predicate (schedule, freshness, no unfinished connector event); the application only turns
 * the returned rows into idempotent enqueue commands.
 */
public interface ConnectorSchedulerPort {

    List<DueConnectorSource> listDue();

    record DueConnectorSource(
            TenantId tenantId,
            UUID sourceSystemId,
            UUID sourceObjectId,
            String sourceSystemCode,
            String targetEntityType,
            int scheduleSeconds
    ) {
    }
}
