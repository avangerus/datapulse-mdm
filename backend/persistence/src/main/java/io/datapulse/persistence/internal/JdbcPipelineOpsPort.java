package io.datapulse.persistence.internal;

import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.PipelineOpsPort;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.logging.Level;
import java.util.logging.Logger;

public final class JdbcPipelineOpsPort implements PipelineOpsPort {

    static final String UNAVAILABLE_LABEL = "Бизнес-объект недоступен. Установите его по Correlation ID согласно runbook до redrive.";

    private static final Logger LOG = Logger.getLogger(JdbcPipelineOpsPort.class.getName());

    private final Db db;

    public JdbcPipelineOpsPort(Db db) {
        this.db = db;
    }

    @Override
    public QuarantinePage listQuarantine(TenantId tenantId, String actorId, int limit, QuarantineCursor cursor) {
        return listQuarantine(tenantId, actorId, limit, cursor, false);
    }

    @Override
    public QuarantinePage listQuarantine(
            TenantId tenantId, String actorId, int limit, QuarantineCursor cursor, boolean includeBusinessReference) {
        // V0040 exposes this as a security_invoker view rather than a SECURITY DEFINER function on
        // purpose: the tenant scoping is done by the existing tenant_isolation policies on the base
        // tables, so there is no privileged body that could forget a tenant check.
        return db.inTransaction(tenantId, actorId, connection -> {
            var sql = "SELECT event_id, consumer, event_type, aggregate_type, aggregate_id, correlation_id,"
                    + " occurred_at, quarantined_at, quarantined_at_attempt, last_error_code, failure_class, redrive_count"
                    + " FROM mdm_delivery.pipeline_quarantine"
                    + " WHERE (?::timestamptz IS NULL OR quarantined_at < ?::timestamptz"
                    + " OR (quarantined_at = ?::timestamptz AND (event_id > ?::uuid"
                    + " OR (event_id = ?::uuid AND consumer > ?))))"
                    + " ORDER BY quarantined_at DESC, event_id, consumer LIMIT ?";
            try (var statement = connection.prepareStatement(sql)) {
                var cursorAt = cursor == null ? null : OffsetDateTime.ofInstant(cursor.quarantinedAt(), java.time.ZoneOffset.UTC);
                var cursorEvent = cursor == null ? null : cursor.eventId();
                var cursorConsumer = cursor == null ? null : cursor.consumer();
                statement.setObject(1, cursorAt);
                statement.setObject(2, cursorAt);
                statement.setObject(3, cursorAt);
                statement.setObject(4, cursorEvent);
                statement.setObject(5, cursorEvent);
                statement.setString(6, cursorConsumer);
                statement.setInt(7, limit + 1);
                try (var rs = statement.executeQuery()) {
                    var rows = new ArrayList<QuarantinedEvent>();
                    while (rs.next()) rows.add(readEvent(rs));
                    var hasMore = rows.size() > limit;
                    var items = hasMore ? List.copyOf(rows.subList(0, limit)) : List.copyOf(rows);
                    // Business resolution is one fixed, page-bounded query. It cannot influence
                    // the inventory predicate/order/cursor, and a resolver failure becomes a
                    // visible fallback rather than dropping an operator-actionable row.
                    if (includeBusinessReference && !items.isEmpty()) {
                        var references = resolveBusinessReferences(connection, items);
                        items = items.stream().map(event -> withBusinessReference(
                                event, references.getOrDefault(event.eventId(), unavailableReference()))).toList();
                    }
                    var next = hasMore ? items.get(items.size() - 1) : null;
                    return new QuarantinePage(
                            items,
                            next == null ? null : new QuarantineCursor(next.quarantinedAt(), next.eventId(), next.consumer()));
                }
            }
        });
    }

    private static QuarantinedEvent readEvent(java.sql.ResultSet rs) throws SQLException {
        return new QuarantinedEvent(
                rs.getObject("event_id", UUID.class),
                rs.getString("consumer"),
                rs.getString("event_type"),
                rs.getString("aggregate_type"),
                rs.getObject("aggregate_id", UUID.class),
                rs.getObject("correlation_id", UUID.class),
                rs.getObject("occurred_at", OffsetDateTime.class).toInstant(),
                rs.getObject("quarantined_at", OffsetDateTime.class).toInstant(),
                rs.getInt("quarantined_at_attempt"),
                rs.getString("last_error_code"),
                rs.getString("failure_class"),
                rs.getInt("redrive_count"));
    }

    private static QuarantinedEvent withBusinessReference(QuarantinedEvent event, BusinessReference reference) {
        return new QuarantinedEvent(
                event.eventId(), event.consumer(), event.eventType(), event.aggregateType(), event.aggregateId(),
                event.correlationId(), event.occurredAt(), event.quarantinedAt(), event.attempts(),
                event.lastErrorCode(), event.failureClass(), event.redriveCount(), reference);
    }

    /**
     * Closed family resolver. This intentionally never joins outbox_event.payload or provenance:
     * it reads only tenant-RLS facts and the existing published-model presentation projection.
     */
    private static Map<UUID, BusinessReference> resolveBusinessReferences(
            Connection connection, List<QuarantinedEvent> events) {
        var eventIds = events.stream().map(QuarantinedEvent::eventId).distinct().toArray(UUID[]::new);
        try (var statement = connection.prepareStatement(REFERENCE_SQL)) {
            statement.setArray(1, connection.createArrayOf("uuid", eventIds));
            try (var resultSet = statement.executeQuery()) {
                var result = new HashMap<UUID, BusinessReference>();
                while (resultSet.next()) {
                    var fact = new ReferenceFact(
                            resultSet.getString("kind"),
                            resultSet.getObject("event_id", UUID.class),
                            resultSet.getObject("resource_id", UUID.class),
                            resultSet.getString("entity_type"),
                            resultSet.getString("golden_payload"),
                            resultSet.getString("model_definition"),
                            resultSet.getString("source_name"),
                            resultSet.getString("source_code"),
                            resultSet.getString("external_id"),
                            resultSet.getString("right_source_name"),
                            resultSet.getString("right_source_code"),
                            resultSet.getString("right_external_id"),
                            resultSet.getObject("created_at", OffsetDateTime.class),
                            resultSet.getString("model_domain"),
                            resultSet.getString("model_id"),
                            resultSet.getObject("model_version", Long.class));
                    result.putIfAbsent(fact.eventId(), toBusinessReference(fact));
                }
                return Map.copyOf(result);
            }
        } catch (SQLException | IllegalArgumentException exception) {
            // The quarantine itself is still actionable. Preserve its exact page and make the
            // failed enrichment explicit instead of turning a reference lookup into row loss.
            LOG.log(Level.WARNING, "Pipeline quarantine reference enrichment failed; using fallback references", exception);
            return Map.of();
        }
    }

    static BusinessReference toBusinessReference(ReferenceFact fact) {
        return switch (fact.kind()) {
            case "source" -> new BusinessReference(sourceIdentity(fact.sourceName(), fact.sourceCode(), fact.externalId()),
                    "Исходная запись", null);
            case "master" -> masterReference(fact);
            case "match" -> new BusinessReference(bounded(sourceIdentity(fact.sourceName(), fact.sourceCode(), fact.externalId())
                    + " ↔ " + sourceIdentity(fact.rightSourceName(), fact.rightSourceCode(), fact.rightExternalId())),
                    "Проверка совпадения", target("match-case", fact.resourceId(), fact.entityType()));
            case "batch" -> new BusinessReference(bounded(sourceName(fact.sourceName(), fact.sourceCode())
                    + " · пакет создан " + fact.createdAt().toInstant()), "Пакет загрузки", null);
            case "model" -> new BusinessReference(bounded(nonBlank(fact.modelDomain(), "Домен")
                    + " / " + nonBlank(fact.modelId(), "модель") + " · версия " + fact.modelVersion()), "Модель данных", null);
            default -> unavailableReference();
        };
    }

    private static BusinessReference masterReference(ReferenceFact fact) {
        var title = displayName(fact.modelDefinition(), fact.goldenPayload());
        var label = nonBlank(title, sourceIdentity(fact.sourceName(), fact.sourceCode(), fact.externalId()));
        if (UNAVAILABLE_LABEL.equals(label)) return unavailableReference();
        return new BusinessReference(bounded(label), "Эталонная запись", target("master-entity", fact.resourceId(), fact.entityType()));
    }

    private static BusinessReference.Target target(String resourceType, UUID resourceId, String entityType) {
        return resourceId == null ? null : new BusinessReference.Target(resourceType, resourceId, entityType);
    }

    private static String displayName(String definition, String payload) {
        if (definition == null || payload == null) return null;
        return PresentationProjection.from(JsonCodec.parseObject(definition)).displayName(JsonCodec.parseObject(payload));
    }

    private static String sourceIdentity(String sourceName, String sourceCode, String externalId) {
        if (isBlank(sourceCode) || isBlank(externalId)) return UNAVAILABLE_LABEL;
        return bounded(sourceName(sourceName, sourceCode) + " · " + externalId);
    }

    private static String sourceName(String sourceName, String sourceCode) {
        if (isBlank(sourceCode)) return UNAVAILABLE_LABEL;
        if (isBlank(sourceName) || sourceName.equals(sourceCode)) return sourceCode;
        return bounded(sourceName + " (" + sourceCode + ")");
    }

    private static String nonBlank(String preferred, String fallback) {
        return isBlank(preferred) ? fallback : preferred;
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }

    private static String bounded(String value) {
        if (isBlank(value)) return UNAVAILABLE_LABEL;
        return value.length() <= 256 ? value : value.substring(0, 256);
    }

    static BusinessReference unavailableReference() {
        return new BusinessReference(UNAVAILABLE_LABEL, null, null);
    }

    // One constant query regardless of page composition: no dynamic SQL and no N+1 lookup.
    // Every branch is guarded by an exact event type; aggregate_type is never an authority for
    // choosing a business family (membership events intentionally carry domain entity codes).
    static final String REFERENCE_SQL = """
            WITH selected AS (
              SELECT DISTINCT event_id, event_type, aggregate_id
                FROM mdm_delivery.pipeline_quarantine
               WHERE event_id = ANY (?::uuid[])
            ), master_events AS (
              SELECT s.event_id, m.id AS resource_id, m.entity_type
                FROM selected s
                JOIN mdm_data.master_entity m ON m.id = s.aggregate_id
               WHERE s.event_type IN (
                 'entity.membership-added.v1', 'entity.membership-removed.v1',
                 'manual-override.set.v1', 'manual-override.released.v1',
                 'golden-record.calculated.v1', 'golden-record.published.v1'
               )
              UNION ALL
              SELECT s.event_id, m.id AS resource_id, m.entity_type
                FROM selected s
                JOIN mdm_data.change_request c ON c.id = s.aggregate_id
                JOIN mdm_data.master_entity m ON m.id = c.master_entity_id
               WHERE s.event_type = 'change-request.published.v1'
            )
            SELECT 'master'::text AS kind, me.event_id, me.resource_id, me.entity_type,
                   g.payload::text AS golden_payload, mv.definition::text AS model_definition,
                   fallback.source_name, fallback.source_code, fallback.external_id,
                   NULL::text AS right_source_name, NULL::text AS right_source_code, NULL::text AS right_external_id,
                   NULL::timestamptz AS created_at, NULL::text AS model_domain, NULL::text AS model_id, NULL::bigint AS model_version
              FROM master_events me
              LEFT JOIN LATERAL (
                SELECT payload FROM mdm_data.golden_record_version g
                 WHERE g.master_entity_id = me.resource_id
                 ORDER BY g.version DESC LIMIT 1
              ) g ON true
              LEFT JOIN LATERAL (
                SELECT definition FROM mdm_control.model_version mv
                 WHERE mv.status = 'published' AND mv.definition->>'entityType' = me.entity_type
                 ORDER BY mv.version DESC LIMIT 1
              ) mv ON true
              LEFT JOIN LATERAL (
                SELECT ss.name AS source_name, sr.source_system AS source_code, sr.external_id
                  FROM mdm_data.entity_membership em
                  JOIN mdm_data.source_record sr ON sr.id = em.source_record_id
                  LEFT JOIN mdm_control.source_system ss ON ss.code = sr.source_system
                 WHERE em.master_entity_id = me.resource_id
                 ORDER BY (em.removed_at IS NULL) DESC, em.added_at, sr.id
                 LIMIT 1
              ) fallback ON true
            UNION ALL
            SELECT 'source', s.event_id, sr.id, sr.canonical_entity_type,
                   NULL, NULL, ss.name, sr.source_system, sr.external_id,
                   NULL, NULL, NULL, NULL, NULL, NULL, NULL
              FROM selected s
              JOIN mdm_data.source_record sr ON sr.id = s.aggregate_id
              LEFT JOIN mdm_control.source_system ss ON ss.code = sr.source_system
             WHERE s.event_type = 'source-record.received.v1'
            UNION ALL
            SELECT 'match', s.event_id, mc.id, mc.entity_type,
                   NULL, NULL, left_ss.name, left_sr.source_system, left_sr.external_id,
                   right_ss.name, right_sr.source_system, right_sr.external_id, NULL, NULL, NULL, NULL
              FROM selected s
              JOIN mdm_data.match_case mc ON mc.id = s.aggregate_id
              JOIN mdm_data.source_record left_sr ON left_sr.id = mc.left_source_record_id
              JOIN mdm_data.source_record right_sr ON right_sr.id = mc.right_source_record_id
              LEFT JOIN mdm_control.source_system left_ss ON left_ss.code = left_sr.source_system
              LEFT JOIN mdm_control.source_system right_ss ON right_ss.code = right_sr.source_system
             WHERE s.event_type = 'match-case.review-required.v1'
            UNION ALL
            SELECT 'source', s.event_id, r.id, r.source_entity_type,
                   NULL, NULL, ss.name, r.source_system, r.external_id,
                   NULL, NULL, NULL, NULL, NULL, NULL, NULL
              FROM selected s
              JOIN mdm_data.source_record_rejection r ON r.id = s.aggregate_id
              LEFT JOIN mdm_control.source_system ss ON ss.code = r.source_system
             WHERE s.event_type = 'source-record.rejected.v1'
            UNION ALL
            SELECT 'batch', s.event_id, b.id, NULL,
                   NULL, NULL, ss.name, b.source_system, NULL,
                   NULL, NULL, NULL, b.created_at, NULL, NULL, NULL
              FROM selected s
              JOIN mdm_data.ingestion_batch b ON b.id = s.aggregate_id
              LEFT JOIN mdm_control.source_system ss ON ss.code = b.source_system
             WHERE s.event_type = 'ingestion.batch-closed.v1'
            UNION ALL
            SELECT 'model', s.event_id, mv.id, NULL,
                   NULL, NULL, NULL, NULL, NULL,
                   NULL, NULL, NULL, NULL, mv.definition->>'domain', mv.model_id, mv.version
              FROM selected s
              JOIN mdm_control.model_version mv ON mv.id = s.aggregate_id
             WHERE s.event_type = 'model.published.v1'
            """;

    static record ReferenceFact(
            String kind,
            UUID eventId,
            UUID resourceId,
            String entityType,
            String goldenPayload,
            String modelDefinition,
            String sourceName,
            String sourceCode,
            String externalId,
            String rightSourceName,
            String rightSourceCode,
            String rightExternalId,
            OffsetDateTime createdAt,
            String modelDomain,
            String modelId,
            Long modelVersion
    ) {
    }

    @Override
    public UUID redrive(CommandContext context, UUID eventId, String consumer, String role, String reason, UUID idempotencyKey) {
        return db.inTransaction(context.tenantId(), context.actorId(), connection -> {
            var sql = "SELECT mdm_api.redrive_pipeline_event(?, ?, ?, ?, ?, ?, ?, ?, ?)";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, context.tenantId().value());
                statement.setString(2, context.actorId());
                statement.setObject(3, context.requestId());
                statement.setObject(4, context.correlationId());
                statement.setObject(5, idempotencyKey);
                statement.setObject(6, eventId);
                statement.setString(7, consumer);
                statement.setString(8, role);
                statement.setString(9, reason);
                try (var rs = statement.executeQuery()) {
                    rs.next();
                    return rs.getObject(1, UUID.class);
                }
            }
        });
    }
}
