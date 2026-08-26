package io.datapulse.persistence.internal;

import io.datapulse.persistence.api.OpsReadPort;
import java.util.ArrayList;
import java.util.List;

public final class JdbcOpsReadPort implements OpsReadPort {

    private final Db workerDb;

    public JdbcOpsReadPort(Db workerDb) {
        this.workerDb = workerDb;
    }

    @Override
    public List<BacklogEntry> pipelineBacklog() {
        // Global cross-tenant aggregate: app_worker is the only role granted EXECUTE (V0039),
        // mirroring how claim_pipeline_events already runs on this pool.
        return workerDb.inTransaction(null, connection -> {
            var sql = "SELECT consumer, backlog_count, oldest_age_seconds FROM mdm_api.ops_pipeline_backlog()";
            try (var statement = connection.prepareStatement(sql); var resultSet = statement.executeQuery()) {
                var result = new ArrayList<BacklogEntry>();
                while (resultSet.next()) {
                    result.add(new BacklogEntry(
                            resultSet.getString("consumer"),
                            resultSet.getLong("backlog_count"),
                            resultSet.getDouble("oldest_age_seconds")));
                }
                return List.copyOf(result);
            }
        });
    }

    @Override
    public List<QuarantineEntry> pipelineQuarantine() {
        return workerDb.inTransaction(null, connection -> {
            var sql = "SELECT consumer, quarantined_events, oldest_quarantined_seconds, retrying_events"
                    + " FROM mdm_api.ops_pipeline_quarantine()";
            try (var statement = connection.prepareStatement(sql); var resultSet = statement.executeQuery()) {
                var result = new ArrayList<QuarantineEntry>();
                while (resultSet.next()) {
                    result.add(new QuarantineEntry(
                            resultSet.getString("consumer"),
                            resultSet.getLong("quarantined_events"),
                            resultSet.getDouble("oldest_quarantined_seconds"),
                            resultSet.getLong("retrying_events")));
                }
                return List.copyOf(result);
            }
        });
    }

    @Override
    public DeliverySummary deliverySummary() {
        return workerDb.inTransaction(null, connection -> {
            var sql = "SELECT subscriptions_active, freshness_stale, ack_failed, never_installed,"
                    + " snapshots_building, building_oldest_age_seconds, snapshots_failed,"
                    + " reclaimed_pending_cleanup, dead_letter_events, db_size_bytes"
                    + " FROM mdm_api.ops_delivery_summary()";
            try (var statement = connection.prepareStatement(sql); var resultSet = statement.executeQuery()) {
                resultSet.next();
                return new DeliverySummary(
                        resultSet.getLong("subscriptions_active"),
                        resultSet.getLong("freshness_stale"),
                        resultSet.getLong("ack_failed"),
                        resultSet.getLong("never_installed"),
                        resultSet.getLong("snapshots_building"),
                        resultSet.getDouble("building_oldest_age_seconds"),
                        resultSet.getLong("snapshots_failed"),
                        resultSet.getLong("reclaimed_pending_cleanup"),
                        resultSet.getLong("dead_letter_events"),
                        resultSet.getLong("db_size_bytes"));
            }
        });
    }

    @Override
    public SourceFreshness sourceFreshness() {
        return workerDb.inTransaction(null, connection -> {
            var sql = "SELECT sources_total, stale_sources, oldest_stale_seconds"
                    + " FROM mdm_api.ops_source_freshness()";
            try (var statement = connection.prepareStatement(sql); var resultSet = statement.executeQuery()) {
                resultSet.next();
                return new SourceFreshness(
                        resultSet.getLong("sources_total"),
                        resultSet.getLong("stale_sources"),
                        resultSet.getDouble("oldest_stale_seconds"));
            }
        });
    }
}
