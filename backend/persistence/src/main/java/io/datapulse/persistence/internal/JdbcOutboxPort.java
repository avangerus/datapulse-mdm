package io.datapulse.persistence.internal;

import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.delivery.api.OutboxReadPort;
import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.TenantId;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

public final class JdbcOutboxPort implements OutboxReadPort {

    private static final Map<String, List<String>> EVENT_TYPES_BY_CONSUMER = Map.of(
            ConsumerNames.MATCHING, List.of("source-record.received.v1"),
            ConsumerNames.GOLDEN, List.of(
                    "entity.membership-added.v1",
                    "entity.membership-removed.v1",
                    "source-record.received.v1",
                    "manual-override.set.v1",
                    "manual-override.released.v1",
                    "change-request.published.v1"),
            ConsumerNames.PUBLICATION, List.of(
                    "golden-record.published.v1",
                    "golden-record.calculated.v1",
                    "match-case.review-required.v1",
                    "source-record.rejected.v1",
                    "ingestion.batch-closed.v1",
                    "model.published.v1"
            ),
            ConsumerNames.CONNECTOR_PULL, List.of("connector.run.due.v1"),
            ConsumerNames.DELIVERY_PUSH, List.of("delivery.push.due.v1")
    );

    private final Db workerDb;

    // Both the claim and the acknowledgement are global, cross-tenant worker functions, so this
    // port only ever needs the least-privilege worker pool. The tenant-scoped pool went away with
    // failedAttemptCount(): V0040 derives the retry budget in the database, so nothing in Java
    // counts attempts any more.
    public JdbcOutboxPort(Db workerDb) {
        this.workerDb = workerDb;
    }

    @Override
    public List<EventEnvelope> claim(String consumer, int limit) {
        var eventTypes = EVENT_TYPES_BY_CONSUMER.get(consumer);
        if (eventTypes == null) throw new IllegalArgumentException("Unknown consumer: " + consumer);
        // The global, cross-tenant claim runs under the least-privilege app_worker pool;
        // app_runtime is REVOKEd from claim_pipeline_events in V0014.
        return workerDb.inTransaction(null, connection -> {
            var sql = "SELECT * FROM mdm_api.claim_pipeline_events_with_token(?, ?, ?)";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setString(1, consumer);
                statement.setArray(2, connection.createArrayOf("text", eventTypes.toArray(new String[0])));
                statement.setInt(3, limit);
                try (var resultSet = statement.executeQuery()) {
                    var result = new ArrayList<EventEnvelope>();
                    while (resultSet.next()) {
                        result.add(new EventEnvelope(
                                resultSet.getObject("event_id", UUID.class),
                                resultSet.getString("event_type"),
                                new TenantId(resultSet.getObject("tenant_id", UUID.class)),
                                resultSet.getString("aggregate_type"),
                                new EntityId(resultSet.getObject("aggregate_id", UUID.class)),
                                resultSet.getLong("aggregate_version"),
                                resultSet.getObject("occurred_at", OffsetDateTime.class).toInstant(),
                                resultSet.getObject("correlation_id", UUID.class),
                                resultSet.getObject("causation_id", UUID.class),
                                JsonCodec.parseObject(resultSet.getString("payload")),
                                resultSet.getObject("claim_id", UUID.class)
                        ));
                    }
                    return result;
                }
            }
        });
    }

    @Override
    public void recordAttempt(TenantId tenantId, UUID eventId, String consumer, String status, String errorCode, UUID claimId, String failureClass) {
        // V0015 moves record_delivery_attempt to the least-privilege worker role (REVOKEd from
        // app_runtime), so acknowledgements must go through the worker pool, like claim().
        // V0040 adds the failure class as a sixth argument; the five-argument form is kept in the
        // database only because verify-invariants.sql and probes-v15.sql pin that signature.
        workerDb.inTransaction(null, connection -> {
            var sql = claimId == null
                    ? "SELECT mdm_api.record_delivery_attempt(?, ?, ?, ?, ?, ?)"
                    : "SELECT mdm_api.record_delivery_attempt(?, ?, ?, ?, ?, ?, ?)";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setObject(2, eventId);
                statement.setString(3, consumer);
                statement.setString(4, status);
                statement.setString(5, errorCode);
                if (claimId == null) {
                    statement.setString(6, failureClass);
                } else {
                    statement.setString(6, failureClass);
                    statement.setObject(7, claimId);
                }
                try (var resultSet = statement.executeQuery()) {
                    resultSet.next();
                }
            }
            return null;
        });
    }
}
