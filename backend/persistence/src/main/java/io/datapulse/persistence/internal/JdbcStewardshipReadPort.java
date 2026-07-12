package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.Page;
import io.datapulse.persistence.api.StewardshipReadPort;
import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

public final class JdbcStewardshipReadPort implements StewardshipReadPort {

    private final Db db;

    public JdbcStewardshipReadPort(Db db) {
        this.db = db;
    }

    @Override
    public Page<MatchCaseSummary> listMatchCases(TenantId tenantId, MatchCaseFilter filter, int pageSize, int offset) {
        return db.inTransaction(tenantId, connection -> {
            var conditions = new ArrayList<String>();
            var params = new ArrayList<Object>();
            filter.entityType().ifPresent(entityType -> {
                conditions.add("entity_type = ?");
                params.add(entityType);
            });
            // Scope to a single master entity: keep only match cases whose left or right source record is a
            // current member of that entity's cluster. entity_membership is tenant-isolated by RLS just like
            // match_case, so the subquery cannot leak another tenant's records.
            filter.entityId().ifPresent(entityId -> {
                conditions.add("""
                        (left_source_record_id IN (
                            SELECT source_record_id FROM mdm_data.entity_membership
                             WHERE master_entity_id = ? AND removed_at IS NULL)
                         OR right_source_record_id IN (
                            SELECT source_record_id FROM mdm_data.entity_membership
                             WHERE master_entity_id = ? AND removed_at IS NULL))""");
                params.add(entityId);
                params.add(entityId);
            });
            filter.status().ifPresent(status -> {
                conditions.add("status = ?");
                params.add(status);
            });
            filter.minScore().ifPresent(minScore -> {
                conditions.add("score >= ?");
                params.add(minScore);
            });
            var where = conditions.isEmpty() ? "" : "WHERE " + String.join(" AND ", conditions);
            var sql = "SELECT id, entity_type, status, decision, score, created_at, resolved_at, resolved_by FROM mdm_data.match_case "
                    + where + " ORDER BY created_at DESC LIMIT ? OFFSET ?";
            try (var statement = connection.prepareStatement(sql)) {
                var index = 1;
                for (var param : params) {
                    if (param instanceof BigDecimal decimal) statement.setBigDecimal(index++, decimal);
                    else if (param instanceof UUID uuid) statement.setObject(index++, uuid);
                    else statement.setString(index++, (String) param);
                }
                statement.setInt(index++, pageSize + 1);
                statement.setInt(index, offset);
                try (var resultSet = statement.executeQuery()) {
                    var rows = new ArrayList<MatchCaseSummary>();
                    while (resultSet.next()) {
                        rows.add(readSummary(resultSet));
                    }
                    return paginate(rows, pageSize, offset);
                }
            }
        });
    }

    @Override
    public Optional<MatchCaseDetail> matchCase(TenantId tenantId, UUID matchCaseId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, entity_type, status, decision, score, created_at, resolved_at, resolved_by, left_source_record_id, right_source_record_id, explanations
                      FROM mdm_data.match_case
                     WHERE id = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, matchCaseId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<MatchCaseDetail>empty();
                    var summary = readSummary(resultSet);
                    var left = readPreview(connection, resultSet.getObject("left_source_record_id", UUID.class));
                    var right = readPreview(connection, resultSet.getObject("right_source_record_id", UUID.class));
                    var explanations = readExplanations(resultSet.getString("explanations"));
                    return Optional.of(new MatchCaseDetail(summary, left, right, explanations));
                }
            }
        });
    }

    private static MatchCaseSummary readSummary(ResultSet resultSet) throws SQLException {
        var resolvedAt = resultSet.getObject("resolved_at", OffsetDateTime.class);
        return new MatchCaseSummary(
                resultSet.getObject("id", UUID.class),
                resultSet.getString("entity_type"),
                resultSet.getString("status"),
                resultSet.getString("decision"),
                resultSet.getBigDecimal("score"),
                resultSet.getObject("created_at", OffsetDateTime.class).toInstant(),
                resolvedAt == null ? null : resolvedAt.toInstant(),
                resultSet.getString("resolved_by")
        );
    }

    private static RecordPreview readPreview(Connection connection, UUID sourceRecordId) throws SQLException {
        var sql = """
                SELECT sr.source_system, sr.source_entity_type, sr.external_id, srv.normalized_payload
                  FROM mdm_data.source_record sr
                  JOIN mdm_data.source_record_version srv ON srv.tenant_id = sr.tenant_id AND srv.source_record_id = sr.id
                 WHERE sr.id = ?
                 ORDER BY srv.version DESC
                 LIMIT 1
                """;
        try (var statement = connection.prepareStatement(sql)) {
            statement.setObject(1, sourceRecordId);
            try (var resultSet = statement.executeQuery()) {
                if (!resultSet.next()) throw new IllegalStateException("source record has no versions: " + sourceRecordId);
                return new RecordPreview(
                        sourceRecordId,
                        resultSet.getString("source_system"),
                        resultSet.getString("source_entity_type"),
                        resultSet.getString("external_id"),
                        JsonCodec.parseObject(resultSet.getString("normalized_payload"))
                );
            }
        }
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> readExplanations(String json) {
        var parsed = (List<Object>) JsonCodec.parse(json);
        var result = new ArrayList<Map<String, Object>>(parsed.size());
        for (var item : parsed) {
            result.add((Map<String, Object>) item);
        }
        return result;
    }

    private static <T> Page<T> paginate(List<T> rows, int pageSize, int offset) {
        if (rows.size() > pageSize) {
            return new Page<>(rows.subList(0, pageSize), Optional.of(String.valueOf(offset + pageSize)));
        }
        return new Page<>(rows, Optional.empty());
    }
}
