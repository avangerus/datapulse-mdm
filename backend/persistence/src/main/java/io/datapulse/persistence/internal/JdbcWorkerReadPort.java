package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.WorkerReadPort;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.stream.Collectors;

public final class JdbcWorkerReadPort implements WorkerReadPort {

    private final Db db;

    public JdbcWorkerReadPort(Db db) {
        this.db = db;
    }

    @Override
    public Optional<SourceVersionRow> latestSourceVersion(TenantId tenantId, UUID sourceRecordId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT srv.id, sr.source_system, sr.canonical_entity_type, srv.version, srv.schema_version, srv.received_at, srv.original_payload, srv.normalized_payload
                      FROM mdm_data.source_record_version srv
                      JOIN mdm_data.source_record sr ON sr.tenant_id = srv.tenant_id AND sr.id = srv.source_record_id
                     WHERE srv.source_record_id = ?
                     ORDER BY srv.version DESC
                     LIMIT 1
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceRecordId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<SourceVersionRow>empty();
                    return Optional.of(readSourceVersionRow(resultSet, sourceRecordId));
                }
            }
        });
    }

    @Override
    public Map<UUID, SourceVersionRow> latestSourceVersions(TenantId tenantId, Collection<UUID> sourceRecordIds) {
        if (sourceRecordIds.isEmpty()) return Map.of();
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT DISTINCT ON (srv.source_record_id)
                           srv.id, srv.source_record_id, sr.source_system, sr.canonical_entity_type,
                           srv.version, srv.schema_version, srv.received_at,
                           srv.original_payload, srv.normalized_payload
                      FROM mdm_data.source_record_version srv
                      JOIN mdm_data.source_record sr ON sr.tenant_id = srv.tenant_id AND sr.id = srv.source_record_id
                     WHERE srv.source_record_id = ANY(?)
                     ORDER BY srv.source_record_id, srv.version DESC
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setArray(1, connection.createArrayOf("uuid", sourceRecordIds.toArray()));
                try (var resultSet = statement.executeQuery()) {
                    var rows = new LinkedHashMap<UUID, SourceVersionRow>();
                    while (resultSet.next()) {
                        var sourceRecordId = resultSet.getObject("source_record_id", UUID.class);
                        rows.put(sourceRecordId, readSourceVersionRow(resultSet, sourceRecordId));
                    }
                    return rows;
                }
            }
        });
    }

    @Override
    public Optional<SourceVersionRow> sourceVersionById(TenantId tenantId, UUID sourceRecordVersionId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT srv.id, srv.source_record_id, sr.source_system, sr.canonical_entity_type, srv.version, srv.schema_version, srv.received_at, srv.original_payload, srv.normalized_payload
                      FROM mdm_data.source_record_version srv
                      JOIN mdm_data.source_record sr ON sr.tenant_id = srv.tenant_id AND sr.id = srv.source_record_id
                     WHERE srv.id = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceRecordVersionId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<SourceVersionRow>empty();
                    return Optional.of(readSourceVersionRow(resultSet, resultSet.getObject("source_record_id", UUID.class)));
                }
            }
        });
    }

    @Override
    public List<SemanticCandidate> semanticCandidates(
            TenantId tenantId, String entityType, String modelId, long modelVersion, List<Float> vector, int limit) {
        if (vector == null || vector.isEmpty()) return List.of();
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT source_record_id, source_record_version_id, source_system, normalized_payload, distance
                      FROM mdm_api.semantic_candidates(?, ?, ?, ?, ?::jsonb, ?)
                    """;
            var vectorJson = vector.stream().map(String::valueOf).collect(Collectors.joining(",", "[", "]"));
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, tenantId.value());
                statement.setString(2, entityType);
                statement.setString(3, modelId);
                statement.setLong(4, modelVersion);
                statement.setString(5, vectorJson);
                statement.setInt(6, limit);
                try (var resultSet = statement.executeQuery()) {
                    var rows = new ArrayList<SemanticCandidate>();
                    while (resultSet.next()) {
                        rows.add(new SemanticCandidate(
                                resultSet.getObject("source_record_id", UUID.class),
                                resultSet.getObject("source_record_version_id", UUID.class),
                                resultSet.getString("source_system"),
                                JsonCodec.parseObject(resultSet.getString("normalized_payload")),
                                resultSet.getDouble("distance")
                        ));
                    }
                    return List.copyOf(rows);
                }
            }
        });
    }

    @Override
    public List<CandidateRow> candidatesByEqualities(TenantId tenantId, String entityType, Map<String, String> equalities, UUID excludeSourceRecordId, int limit) {
        return db.inTransaction(tenantId, connection -> {
            var conditions = new ArrayList<String>();
            var values = new ArrayList<String>();
            for (var entry : equalities.entrySet()) {
                if (!entry.getKey().matches("[A-Za-z0-9_-]+")) throw new IllegalArgumentException("Invalid attribute name: " + entry.getKey());
                conditions.add("normalized_payload->>'" + entry.getKey() + "' = ?");
                values.add(entry.getValue());
            }
            var outerWhere = conditions.isEmpty() ? "" : "WHERE " + String.join(" AND ", conditions);
            var sql = "SELECT * FROM (SELECT DISTINCT ON (srv.source_record_id) srv.source_record_id, srv.id AS source_record_version_id, sr.source_system, srv.normalized_payload"
                    + " FROM mdm_data.source_record_version srv"
                    + " JOIN mdm_data.source_record sr ON sr.tenant_id = srv.tenant_id AND sr.id = srv.source_record_id"
                    + " WHERE sr.canonical_entity_type = ?"
                    + (excludeSourceRecordId == null ? "" : " AND srv.source_record_id <> ?")
                    + " ORDER BY srv.source_record_id, srv.version DESC) latest "
                    + outerWhere + " LIMIT ?";
            try (var statement = connection.prepareStatement(sql)) {
                var index = 1;
                statement.setString(index++, entityType);
                if (excludeSourceRecordId != null) statement.setObject(index++, excludeSourceRecordId);
                for (var value : values) {
                    statement.setString(index++, value);
                }
                statement.setInt(index, limit);
                try (var resultSet = statement.executeQuery()) {
                    var result = new ArrayList<CandidateRow>();
                    while (resultSet.next()) {
                        result.add(new CandidateRow(
                                resultSet.getObject("source_record_id", UUID.class),
                                resultSet.getObject("source_record_version_id", UUID.class),
                                resultSet.getString("source_system"),
                                JsonCodec.parseObject(resultSet.getString("normalized_payload"))
                        ));
                    }
                    return result;
                }
            }
        });
    }

    @Override
    public Optional<UUID> masterOf(TenantId tenantId, UUID sourceRecordId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT master_entity_id FROM mdm_data.entity_membership WHERE source_record_id = ? AND removed_at IS NULL";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceRecordId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<UUID>empty();
                    return Optional.of(resultSet.getObject("master_entity_id", UUID.class));
                }
            }
        });
    }

    @Override
    public List<MemberRow> activeMembers(TenantId tenantId, UUID masterEntityId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT em.source_record_id, sr.source_system FROM mdm_data.entity_membership em"
                    + " JOIN mdm_data.source_record sr ON sr.tenant_id = em.tenant_id AND sr.id = em.source_record_id"
                    + " WHERE em.master_entity_id = ? AND em.removed_at IS NULL";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, masterEntityId);
                try (var resultSet = statement.executeQuery()) {
                    var members = new ArrayList<MemberRow>();
                    while (resultSet.next()) {
                        var sourceRecordId = resultSet.getObject("source_record_id", UUID.class);
                        var sourceSystem = resultSet.getString("source_system");
                        members.add(readLatestMember(connection, sourceRecordId, sourceSystem));
                    }
                    return members;
                }
            }
        });
    }

    @Override
    public List<LinkPair> cannotLinks(TenantId tenantId, UUID sourceRecordId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT left_source_record_id, right_source_record_id FROM mdm_data.cannot_link WHERE left_source_record_id = ? OR right_source_record_id = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceRecordId);
                statement.setObject(2, sourceRecordId);
                try (var resultSet = statement.executeQuery()) {
                    var result = new ArrayList<LinkPair>();
                    while (resultSet.next()) {
                        result.add(new LinkPair(
                                resultSet.getObject("left_source_record_id", UUID.class),
                                resultSet.getObject("right_source_record_id", UUID.class)
                        ));
                    }
                    return result;
                }
            }
        });
    }

    @Override
    public Optional<Long> latestGoldenVersion(TenantId tenantId, UUID masterEntityId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT max(version) AS max_version FROM mdm_data.golden_record_version WHERE master_entity_id = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, masterEntityId);
                try (var resultSet = statement.executeQuery()) {
                    resultSet.next();
                    var value = resultSet.getLong("max_version");
                    return resultSet.wasNull() ? Optional.<Long>empty() : Optional.of(value);
                }
            }
        });
    }

    private static SourceVersionRow readSourceVersionRow(ResultSet resultSet, UUID sourceRecordId) throws SQLException {
        return new SourceVersionRow(
                resultSet.getObject("id", UUID.class),
                sourceRecordId,
                resultSet.getString("source_system"),
                resultSet.getString("canonical_entity_type"),
                resultSet.getLong("version"),
                resultSet.getLong("schema_version"),
                resultSet.getObject("received_at", OffsetDateTime.class).toInstant(),
                JsonCodec.parseObject(resultSet.getString("original_payload")),
                JsonCodec.parseObject(resultSet.getString("normalized_payload"))
        );
    }

    private static MemberRow readLatestMember(Connection connection, UUID sourceRecordId, String sourceSystem) throws SQLException {
        var sql = "SELECT id, received_at, original_payload, normalized_payload FROM mdm_data.source_record_version WHERE source_record_id = ? ORDER BY version DESC LIMIT 1";
        try (var statement = connection.prepareStatement(sql)) {
            statement.setObject(1, sourceRecordId);
            try (var resultSet = statement.executeQuery()) {
                if (!resultSet.next()) throw new IllegalStateException("source record has no versions: " + sourceRecordId);
                return new MemberRow(
                        sourceRecordId,
                        resultSet.getObject("id", UUID.class),
                        sourceSystem,
                        resultSet.getObject("received_at", OffsetDateTime.class).toInstant(),
                        JsonCodec.parseObject(resultSet.getString("original_payload")),
                        JsonCodec.parseObject(resultSet.getString("normalized_payload"))
                );
            }
        }
    }
}
