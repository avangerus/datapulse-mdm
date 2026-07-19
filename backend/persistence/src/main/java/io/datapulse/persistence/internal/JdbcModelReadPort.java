package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ModelReadPort;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

public final class JdbcModelReadPort implements ModelReadPort {

    private final Db db;

    public JdbcModelReadPort(Db db) {
        this.db = db;
    }

    @Override
    public List<ModelSummary> listModels(TenantId tenantId, int pageSize, int offset) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT DISTINCT ON (model_id) model_id, version, status, definition
                      FROM mdm_control.model_version
                     ORDER BY model_id, version DESC
                     LIMIT ? OFFSET ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setInt(1, pageSize);
                statement.setInt(2, offset);
                try (var resultSet = statement.executeQuery()) {
                    var result = new ArrayList<ModelSummary>();
                    while (resultSet.next()) {
                        var definition = JsonCodec.parseObject(resultSet.getString("definition"));
                        result.add(new ModelSummary(
                                resultSet.getString("model_id"),
                                resultSet.getLong("version"),
                                resultSet.getString("status"),
                                asString(definition.get("domain")),
                                asString(definition.get("entityType")),
                                presentationSummary(definition.get("presentation"))
                        ));
                    }
                    return result;
                }
            }
        });
    }

    @Override
    public List<ModelVersionView> versions(TenantId tenantId, String modelId, int pageSize, int offset) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT version, status, checksum, created_at, definition
                      FROM mdm_control.model_version
                     WHERE model_id = ?
                     ORDER BY version DESC
                     LIMIT ? OFFSET ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setString(1, modelId);
                statement.setInt(2, pageSize);
                statement.setInt(3, offset);
                try (var resultSet = statement.executeQuery()) {
                    var result = new ArrayList<ModelVersionView>();
                    while (resultSet.next()) {
                        result.add(readVersion(resultSet, modelId));
                    }
                    return result;
                }
            }
        });
    }

    @Override
    public Optional<ModelVersionView> latestPublished(TenantId tenantId, String modelId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT version, status, checksum, created_at, definition
                      FROM mdm_control.model_version
                     WHERE model_id = ? AND status = 'published'
                     ORDER BY version DESC
                     LIMIT 1
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setString(1, modelId);
                try (var resultSet = statement.executeQuery()) {
                    if (!resultSet.next()) return Optional.<ModelVersionView>empty();
                    return Optional.of(readVersion(resultSet, modelId));
                }
            }
        });
    }

    private static String asString(Object value) {
        return value instanceof String text ? text : null;
    }

    @SuppressWarnings("unchecked")
    private static PresentationSummary presentationSummary(Object section) {
        if (!(section instanceof java.util.Map<?, ?> map)) return null;
        var presentation = (java.util.Map<String, Object>) map;
        var domainLabel = asString(presentation.get("domainLabel"));
        if (domainLabel == null) return null;
        return new PresentationSummary(
                domainLabel,
                asString(presentation.get("singularLabel")),
                asString(presentation.get("pluralLabel"))
        );
    }

    private static ModelVersionView readVersion(ResultSet resultSet, String modelId) throws SQLException {
        return new ModelVersionView(
                modelId,
                resultSet.getLong("version"),
                resultSet.getString("status"),
                resultSet.getString("checksum"),
                resultSet.getObject("created_at", OffsetDateTime.class).toInstant(),
                JsonCodec.parseObject(resultSet.getString("definition"))
        );
    }
}
