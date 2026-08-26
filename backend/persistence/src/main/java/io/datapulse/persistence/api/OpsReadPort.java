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

    /**
     * One row per pipeline consumer describing terminal quarantine (V0040).
     *
     * @param quarantinedEvents        events that spent their retry budget and are held, not retried
     * @param oldestQuarantinedSeconds age of the oldest one — a rising value means nobody is triaging
     * @param retryingEvents           still-actionable events that have already failed at least once,
     *                                 which is the early signal that precedes a quarantine
     */
    record QuarantineEntry(
            String consumer,
            long quarantinedEvents,
            double oldestQuarantinedSeconds,
            long retryingEvents) {
    }

    record SourceFreshness(long sourcesTotal, long staleSources, double oldestStaleSeconds) {
    }

    List<BacklogEntry> pipelineBacklog();

    DeliverySummary deliverySummary();

    List<QuarantineEntry> pipelineQuarantine();

    SourceFreshness sourceFreshness();
}
