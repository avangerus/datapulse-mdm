package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.Page;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.stream.Collectors;

public final class JdbcMasterDataReadPort implements MasterDataReadPort {

    private final Db db;

    public JdbcMasterDataReadPort(Db db) {
        this.db = db;
    }

    @Override
    public Optional<GoldenRecordView> latestGolden(TenantId tenantId, String entityType, UUID entityId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT g.id, g.master_entity_id, g.version, g.schema_version, g.payload, g.lifecycle_state, g.quality_score, g.status, g.calculated_at
                      FROM mdm_data.golden_record_version g
                      JOIN mdm_data.master_entity m ON m.tenant_id = g.tenant_id AND m.id = g.master_entity_id
                     WHERE g.master_entity_id = ? AND m.entity_type = ?
                     ORDER BY g.version DESC
                     LIMIT 1
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, entityId);
                statement.setString(2, entityType);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<GoldenRecordView>empty();
                    return Optional.of(readGoldenRecordView(connection, resultSet, entityType));
                }
            }
        });
    }

    @Override
    public Optional<GoldenRecordView> goldenVersion(TenantId tenantId, String entityType, UUID entityId, long version) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT g.id, g.master_entity_id, g.version, g.schema_version, g.payload, g.lifecycle_state, g.quality_score, g.status, g.calculated_at
                      FROM mdm_data.golden_record_version g
                      JOIN mdm_data.master_entity m ON m.tenant_id = g.tenant_id AND m.id = g.master_entity_id
                     WHERE g.master_entity_id = ? AND m.entity_type = ? AND g.version = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, entityId);
                statement.setString(2, entityType);
                statement.setLong(3, version);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<GoldenRecordView>empty();
                    return Optional.of(readGoldenRecordView(connection, resultSet, entityType));
                }
            }
        });
    }

    @Override
    public Optional<String> goldenInitiator(TenantId tenantId, UUID entityId, long version) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT o.initiated_by
                      FROM mdm_audit.golden_version_origin o
                      JOIN mdm_data.golden_record_version g ON g.tenant_id = o.tenant_id AND g.id = o.golden_record_version_id
                     WHERE o.master_entity_id = ? AND g.version = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, entityId);
                statement.setLong(2, version);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<String>empty();
                    return Optional.ofNullable(resultSet.getString(1));
                }
            }
        });
    }

    @Override
    public Page<EntitySummary> listEntities(TenantId tenantId, String entityType, EntityFilter filter, int pageSize, int offset) {
        return db.inTransaction(tenantId, connection -> {
            // The published model for this entity type is the single source of presentation
            // semantics: which attribute titles a record, which attributes form the ordered list
            // projection, and which attributes are searchable. A legacy model (or none) yields an
            // empty projection and an honest generic fallback -- no supplier-specific field guessing.
            var projection = loadProjection(connection, entityType);

            var conditions = new ArrayList<String>();
            var stringParams = new ArrayList<String>();
            filter.query().ifPresent(query -> {
                var searchAttributes = projection.searchAttributes();
                if (searchAttributes.isEmpty()) {
                    // No model declares searchable/title attributes: fall back to the whole payload
                    // rather than silently matching nothing.
                    conditions.add("to_tsvector('simple', (payload)::text) @@ plainto_tsquery('simple', ?)");
                    stringParams.add(query);
                } else {
                    // Search only the declared searchable/title attributes, each bound as a parameter
                    // (payload ->> ?) so a model-supplied attribute name can never be interpolated.
                    var fields = searchAttributes.stream().map(name -> "payload->>?").collect(Collectors.joining(", "));
                    conditions.add("to_tsvector('simple', concat_ws(' ', " + fields + ")) @@ plainto_tsquery('simple', ?)");
                    stringParams.addAll(searchAttributes);
                    stringParams.add(query);
                }
            });
            filter.lifecycleState().ifPresent(state -> {
                conditions.add("lifecycle_state = ?");
                stringParams.add(state);
            });
            if (filter.externalId().isPresent() || filter.sourceSystem().isPresent()) {
                var existsConditions = new ArrayList<String>();
                existsConditions.add("em.master_entity_id = latest.master_entity_id");
                existsConditions.add("em.removed_at IS NULL");
                filter.externalId().ifPresent(externalId -> {
                    existsConditions.add("sr.external_id = ?");
                    stringParams.add(externalId);
                });
                filter.sourceSystem().ifPresent(sourceSystem -> {
                    existsConditions.add("sr.source_system = ?");
                    stringParams.add(sourceSystem);
                });
                conditions.add("EXISTS (SELECT 1 FROM mdm_data.entity_membership em"
                        + " JOIN mdm_data.source_record sr ON sr.tenant_id = em.tenant_id AND sr.id = em.source_record_id"
                        + " WHERE " + String.join(" AND ", existsConditions) + ")");
            }
            var where = conditions.isEmpty() ? "" : "WHERE " + String.join(" AND ", conditions);
            // The full golden payload and the entity's active source systems are projected here so
            // the list can render a model-driven title + ordered summary without an N+1 fetch. Both
            // stay tenant-scoped: the whole statement runs inside db.inTransaction(tenantId, ...) with
            // row-level security enforced. Human-readable values are derived in Java from the declared
            // attribute allowlist, not from any hard-coded business field.
            var sql = """
                    SELECT latest.*,
                           (SELECT string_agg(s.source_system, ', ' ORDER BY s.source_system)
                              FROM (SELECT DISTINCT sr.source_system
                                      FROM mdm_data.entity_membership em
                                      JOIN mdm_data.source_record sr ON sr.tenant_id = em.tenant_id AND sr.id = em.source_record_id
                                     WHERE em.master_entity_id = latest.master_entity_id AND em.removed_at IS NULL) s) AS source_systems
                      FROM (
                      SELECT DISTINCT ON (g.master_entity_id)
                             g.master_entity_id, g.version, g.lifecycle_state, g.quality_score, g.calculated_at, g.payload
                        FROM mdm_data.golden_record_version g
                        JOIN mdm_data.master_entity m ON m.tenant_id = g.tenant_id AND m.id = g.master_entity_id
                       WHERE m.entity_type = ?
                       ORDER BY g.master_entity_id, g.version DESC
                    ) latest
                    """ + where + " ORDER BY calculated_at DESC LIMIT ? OFFSET ?";
            try (var statement = connection.prepareStatement(sql)) {
                var index = 1;
                statement.setString(index++, entityType);
                for (var param : stringParams) {
                    statement.setString(index++, param);
                }
                statement.setInt(index++, pageSize + 1);
                statement.setInt(index, offset);
                try (var resultSet = statement.executeQuery()) {
                    var rows = new ArrayList<EntitySummary>();
                    while (resultSet.next()) {
                        var payload = JsonCodec.parseObject(resultSet.getString("payload"));
                        rows.add(new EntitySummary(
                                resultSet.getObject("master_entity_id", UUID.class),
                                entityType,
                                resultSet.getLong("version"),
                                resultSet.getString("lifecycle_state"),
                                resultSet.getBigDecimal("quality_score"),
                                resultSet.getObject("calculated_at", OffsetDateTime.class).toInstant(),
                                projection.displayName(payload),
                                projection.summaryValues(payload),
                                resultSet.getString("source_systems")
                        ));
                    }
                    return paginate(rows, pageSize, offset);
                }
            }
        });
    }

    // Load the presentation-driven projection for an entity type from its latest published model.
    // Runs inside the caller's tenant transaction (row-level security scopes model_version).
    private static PresentationProjection loadProjection(Connection connection, String entityType) throws SQLException {
        var sql = """
                SELECT definition
                  FROM mdm_control.model_version
                 WHERE status = 'published' AND definition->>'entityType' = ?
                 ORDER BY version DESC
                 LIMIT 1
                """;
        try (var statement = connection.prepareStatement(sql)) {
            statement.setString(1, entityType);
            try (var resultSet = statement.executeQuery()) {
                if (!resultSet.next()) return PresentationProjection.EMPTY;
                return PresentationProjection.from(JsonCodec.parseObject(resultSet.getString("definition")));
            }
        }
    }

    @Override
    public List<VersionSummary> versions(TenantId tenantId, UUID entityId, int pageSize, int offset) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT version, status, lifecycle_state, quality_score, calculated_at, published_at
                      FROM mdm_data.golden_record_version
                     WHERE master_entity_id = ?
                     ORDER BY version DESC
                     LIMIT ? OFFSET ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, entityId);
                statement.setInt(2, pageSize);
                statement.setInt(3, offset);
                try (var resultSet = statement.executeQuery()) {
                    var result = new ArrayList<VersionSummary>();
                    while (resultSet.next()) {
                        var publishedAt = resultSet.getObject("published_at", OffsetDateTime.class);
                        result.add(new VersionSummary(
                                resultSet.getLong("version"),
                                resultSet.getString("status"),
                                resultSet.getString("lifecycle_state"),
                                resultSet.getBigDecimal("quality_score"),
                                resultSet.getObject("calculated_at", OffsetDateTime.class).toInstant(),
                                publishedAt == null ? null : publishedAt.toInstant()
                        ));
                    }
                    return result;
                }
            }
        });
    }

    @Override
    public List<MembershipView> sources(TenantId tenantId, UUID entityId, boolean includeRemoved) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT em.source_record_id, sr.source_system, sr.source_entity_type, sr.external_id, em.membership_type, em.added_at, em.removed_at"
                    + " FROM mdm_data.entity_membership em"
                    + " JOIN mdm_data.source_record sr ON sr.tenant_id = em.tenant_id AND sr.id = em.source_record_id"
                    + " WHERE em.master_entity_id = ?"
                    + (includeRemoved ? "" : " AND em.removed_at IS NULL")
                    + " ORDER BY em.added_at";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, entityId);
                try (var resultSet = statement.executeQuery()) {
                    var result = new ArrayList<MembershipView>();
                    while (resultSet.next()) {
                        var removedAt = resultSet.getObject("removed_at", OffsetDateTime.class);
                        result.add(new MembershipView(
                                resultSet.getObject("source_record_id", UUID.class),
                                resultSet.getString("source_system"),
                                resultSet.getString("source_entity_type"),
                                resultSet.getString("external_id"),
                                resultSet.getString("membership_type"),
                                resultSet.getObject("added_at", OffsetDateTime.class).toInstant(),
                                removedAt == null ? null : removedAt.toInstant()
                        ));
                    }
                    return result;
                }
            }
        });
    }

    @Override
    public List<LineageEventView> lineage(TenantId tenantId, UUID entityId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT occurred_at, action, object_type, object_id, actor, reason, new_version, details
                      FROM mdm_audit.audit_event
                     WHERE object_id = ?
                     ORDER BY occurred_at ASC
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, entityId);
                try (var resultSet = statement.executeQuery()) {
                    var result = new ArrayList<LineageEventView>();
                    while (resultSet.next()) {
                        var newVersion = resultSet.getLong("new_version");
                        result.add(new LineageEventView(
                                resultSet.getObject("occurred_at", OffsetDateTime.class).toInstant(),
                                resultSet.getString("action"),
                                resultSet.getString("object_type"),
                                resultSet.getObject("object_id", UUID.class),
                                resultSet.getString("actor"),
                                resultSet.getString("reason"),
                                resultSet.wasNull() ? null : newVersion,
                                JsonCodec.parseObject(resultSet.getString("details"))
                        ));
                    }
                    return result;
                }
            }
        });
    }

    private static GoldenRecordView readGoldenRecordView(Connection connection, ResultSet resultSet, String entityType) throws SQLException {
        var goldenRecordVersionId = resultSet.getObject("id", UUID.class);
        var masterEntityId = resultSet.getObject("master_entity_id", UUID.class);
        return new GoldenRecordView(
                masterEntityId,
                entityType,
                resultSet.getLong("version"),
                resultSet.getLong("schema_version"),
                JsonCodec.parseObject(resultSet.getString("payload")),
                resultSet.getString("lifecycle_state"),
                resultSet.getBigDecimal("quality_score"),
                resultSet.getString("status"),
                resultSet.getObject("calculated_at", OffsetDateTime.class).toInstant(),
                fetchProvenance(connection, goldenRecordVersionId)
        );
    }

    private static List<ProvenanceView> fetchProvenance(Connection connection, UUID goldenRecordVersionId) throws SQLException {
        // Resolve each selected value back to its originating source system and external id by walking
        // attribute_provenance -> source_record_version -> source_record, so the UI can show WHERE a
        // value came from (not just the opaque version UUID). Tenant-scoped via the surrounding
        // transaction's row-level security. A manual override may have no source version -> LEFT JOIN.
        var sql = """
                SELECT ap.attribute_path, ap.selected_value, ap.source_record_version_id, ap.selection_rule_id,
                       ap.confidence, ap.manual_override, ap.selected_at,
                       sr.source_system, sr.external_id
                  FROM mdm_data.attribute_provenance ap
                  LEFT JOIN mdm_data.source_record_version srv
                         ON srv.tenant_id = ap.tenant_id AND srv.id = ap.source_record_version_id
                  LEFT JOIN mdm_data.source_record sr
                         ON sr.tenant_id = srv.tenant_id AND sr.id = srv.source_record_id
                 WHERE ap.golden_record_version_id = ?
                 ORDER BY ap.attribute_path
                """;
        try (var statement = connection.prepareStatement(sql)) {
            statement.setObject(1, goldenRecordVersionId);
            try (var resultSet = statement.executeQuery()) {
                var result = new ArrayList<ProvenanceView>();
                while (resultSet.next()) {
                    result.add(new ProvenanceView(
                            resultSet.getString("attribute_path"),
                            JsonCodec.parse(resultSet.getString("selected_value")),
                            resultSet.getObject("source_record_version_id", UUID.class),
                            resultSet.getString("selection_rule_id"),
                            resultSet.getBigDecimal("confidence"),
                            resultSet.getBoolean("manual_override"),
                            resultSet.getObject("selected_at", OffsetDateTime.class).toInstant(),
                            resultSet.getString("source_system"),
                            resultSet.getString("external_id")
                    ));
                }
                return result;
            }
        }
    }

    private static <T> Page<T> paginate(List<T> rows, int pageSize, int offset) {
        if (rows.size() > pageSize) {
            return new Page<>(rows.subList(0, pageSize), Optional.of(String.valueOf(offset + pageSize)));
        }
        return new Page<>(rows, Optional.empty());
    }
}
