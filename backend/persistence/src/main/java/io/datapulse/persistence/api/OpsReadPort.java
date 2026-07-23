package io.datapulse.persistence.api;

import java.util.List;

/**
 * Cross-tenant, read-only operational aggregates for observability (P2-I4). Backed by the
 * SECURITY DEFINER functions of V0039 executed on the least-privilege app_worker pool; the
 * functions return ONLY counts and ages — never tenant, consumer or entity identifiers —
 * so nothing here is usable as a high-cardinality or privacy-sensitive metric label.
 */
public interface OpsReadPort {

    /** One row per pipeline consumer (matching/golden/publication) from the canonical anti-join. */
    record BacklogEntry(String consumer, long backlogCount, double oldestAgeSeconds) {
    }

    record DeliverySummary(
            long subscriptionsActive,
            long freshnessStale,
            long ackFailed,
            long neverInstalled,
            long snapshotsBuilding,
            double buildingOldestAgeSeconds,
            long snapshotsFailed,
            long reclaimedPendingCleanup,
            long deadLetterEvents,
            long dbSizeBytes) {
    }

    List<BacklogEntry> pipelineBacklog();

    DeliverySummary deliverySummary();
}
