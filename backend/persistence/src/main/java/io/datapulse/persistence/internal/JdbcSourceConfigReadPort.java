package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.SourceConfigReadPort;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public final class JdbcSourceConfigReadPort implements SourceConfigReadPort {

    private final Db db;

    public JdbcSourceConfigReadPort(Db db) {
        this.db = db;
    }

    @Override
    public List<SourceSystemView> listSourceSystems(TenantId tenantId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, code, name, description, connection_type, status, created_at, created_by, "
                    + "transport_config, schedule_seconds, freshness_expected_seconds, last_run_at, "
                    + "last_run_status, last_run_error, last_run_batch_id "
                    + "FROM mdm_control.source_system ORDER BY created_at DESC";
            try (var statement = connection.prepareStatement(sql); var rs = statement.executeQuery()) {
                var rows = new ArrayList<SourceSystemView>();
                while (rs.next()) rows.add(readSystem(rs));
                return rows;
            }
        });
    }

    @Override
    public Optional<SourceSystemView> sourceSystem(TenantId tenantId, UUID id) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, code, name, description, connection_type, status, created_at, created_by, "
                    + "transport_config, schedule_seconds, freshness_expected_seconds, last_run_at, "
                    + "last_run_status, last_run_error, last_run_batch_id "
                    + "FROM mdm_control.source_system WHERE id = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, id);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readSystem(rs)) : Optional.<SourceSystemView>empty();
                }
            }
        });
    }

    @Override
    public List<SourceObjectView> listSourceObjects(TenantId tenantId, UUID sourceSystemId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, source_system_id, code, name, columns, created_at "
                    + "FROM mdm_control.source_object WHERE source_system_id = ? ORDER BY created_at DESC";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceSystemId);
                try (var rs = statement.executeQuery()) {
                    var rows = new ArrayList<SourceObjectView>();
                    while (rs.next()) rows.add(readObject(rs));
                    return rows;
                }
            }
        });
    }

    @Override
    public Optional<SourceObjectView> sourceObject(TenantId tenantId, UUID id) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, source_system_id, code, name, columns, created_at "
                    + "FROM mdm_control.source_object WHERE id = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, id);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readObject(rs)) : Optional.<SourceObjectView>empty();
                }
            }
        });
    }

    @Override
    public List<MappingView> listMappings(TenantId tenantId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT d.id, d.source_object_id, d.target_entity_type, d.active_version,
                           v.id AS active_version_id
                      FROM mdm_control.mapping_definition d
                      LEFT JOIN mdm_control.mapping_version v
                             ON v.tenant_id = d.tenant_id AND v.mapping_definition_id = d.id AND v.version = d.active_version
                     ORDER BY d.created_at DESC
                    """;
            try (var statement = connection.prepareStatement(sql); var rs = statement.executeQuery()) {
                var rows = new ArrayList<MappingView>();
                while (rs.next()) {
                    var active = rs.getObject("active_version", Long.class);
                    rows.add(new MappingView(
                            rs.getObject("id", UUID.class),
                            rs.getObject("source_object_id", UUID.class),
                            rs.getString("target_entity_type"),
                            active,
                            rs.getObject("active_version_id", UUID.class)
                    ));
                }
                return rows;
            }
        });
    }

    @Override
    public Optional<MappingVersionView> mappingVersion(TenantId tenantId, UUID mappingVersionId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = "SELECT id, mapping_definition_id, version, mappings, checksum, status, created_at "
                    + "FROM mdm_control.mapping_version WHERE id = ?";
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, mappingVersionId);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readVersion(rs)) : Optional.<MappingVersionView>empty();
                }
            }
        });
    }

    @Override
    public Optional<MappingVersionView> activeMappingVersion(TenantId tenantId, UUID sourceObjectId, String targetEntityType) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT v.id, v.mapping_definition_id, v.version, v.mappings, v.checksum, v.status, v.created_at
                      FROM mdm_control.mapping_version v
                      JOIN mdm_control.mapping_definition d
                        ON d.tenant_id = v.tenant_id AND d.id = v.mapping_definition_id AND d.active_version = v.version
                     WHERE d.source_object_id = ? AND d.target_entity_type = ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceObjectId);
                statement.setString(2, targetEntityType);
                try (var rs = statement.executeQuery()) {
                    return rs.next() ? Optional.of(readVersion(rs)) : Optional.<MappingVersionView>empty();
                }
            }
        });
    }

    @Override
    public List<ConnectorRunView> listConnectorRuns(TenantId tenantId, UUID sourceObjectId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, source_object_id, event_type, batch_id, error_code, error_message,
                           occurred_at, actor, reason
                      FROM mdm_control.connector_run
                     WHERE source_object_id = ?
                     ORDER BY occurred_at DESC
                     LIMIT 100
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceObjectId);
                try (var rs = statement.executeQuery()) {
                    var rows = new ArrayList<ConnectorRunView>();
                    while (rs.next()) {
                        rows.add(new ConnectorRunView(
                                rs.getObject("id", UUID.class),
                                rs.getObject("source_object_id", UUID.class),
                                rs.getString("event_type"),
                                rs.getObject("batch_id", UUID.class),
                                rs.getString("error_code"),
                                rs.getString("error_message"),
                                rs.getObject("occurred_at", OffsetDateTime.class).toInstant(),
                                rs.getString("actor"),
                                rs.getString("reason")
                        ));
                    }
                    return rows;
                }
            }
        });
    }

    @Override
    public List<ConnectorAbsenceView> listConnectorAbsences(TenantId tenantId, UUID sourceObjectId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT DISTINCT ON (external_id) id, external_id, run_id, status, message, created_at
                      FROM mdm_control.connector_absence
                     WHERE source_object_id = ?
                     ORDER BY external_id, created_at DESC
                     LIMIT 100
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceObjectId);
                try (var rs = statement.executeQuery()) {
                    var rows = new ArrayList<ConnectorAbsenceView>();
                    while (rs.next()) {
                        rows.add(new ConnectorAbsenceView(
                                rs.getObject("id", UUID.class),
                                rs.getString("external_id"),
                                rs.getObject("run_id", UUID.class),
                                rs.getString("status"),
                                rs.getString("message"),
                                rs.getObject("created_at", OffsetDateTime.class).toInstant()
                        ));
                    }
                    return rows;
                }
            }
        });
    }

    @Override
    public Optional<ConnectorProfileView> latestProfile(TenantId tenantId, UUID sourceObjectId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, version, profile, drift, created_at
                      FROM mdm_control.connector_profile
                     WHERE source_object_id = ?
                     ORDER BY version DESC
                     LIMIT 1
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceObjectId);
                try (var rs = statement.executeQuery()) {
                    if (!rs.next()) return Optional.<ConnectorProfileView>empty();
                    return Optional.of(new ConnectorProfileView(
                            rs.getObject("id", UUID.class),
                            rs.getLong("version"),
                            JsonCodec.parse(rs.getString("profile")),
                            JsonCodec.parse(rs.getString("drift")),
                            rs.getObject("created_at", OffsetDateTime.class).toInstant()
                    ));
                }
            }
        });
    }

    @Override
    public List<SliceManifestView> listSliceManifests(TenantId tenantId, UUID sourceObjectId, int limit) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, run_id, external_ids, created_at
                      FROM mdm_control.connector_slice_manifest
                     WHERE source_object_id = ?
                     ORDER BY created_at DESC
                     LIMIT ?
                    """;
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, sourceObjectId);
                statement.setInt(2, limit);
                try (var rs = statement.executeQuery()) {
                    var rows = new ArrayList<SliceManifestView>();
                    while (rs.next()) {
                        rows.add(new SliceManifestView(
                                rs.getObject("id", UUID.class),
                                rs.getObject("run_id", UUID.class),
                                JsonCodec.parse(rs.getString("external_ids")),
                                rs.getObject("created_at", OffsetDateTime.class).toInstant()
                        ));
                    }
                    return rows;
                }
            }
        });
    }

    private static SourceSystemView readSystem(ResultSet rs) throws SQLException {
        return new SourceSystemView(
                rs.getObject("id", UUID.class),
                rs.getString("code"),
                rs.getString("name"),
                rs.getString("description"),
                rs.getString("connection_type"),
                rs.getString("status"),
                rs.getObject("created_at", OffsetDateTime.class).toInstant(),
                rs.getString("created_by"),
                rs.getString("transport_config") == null
                        ? null
                        : JsonCodec.parse(rs.getString("transport_config")),
                rs.getObject("schedule_seconds", Integer.class),
                rs.getObject("freshness_expected_seconds", Integer.class),
                rs.getObject("last_run_at", OffsetDateTime.class) == null
                        ? null
                        : rs.getObject("last_run_at", OffsetDateTime.class).toInstant(),
                rs.getString("last_run_status"),
                rs.getString("last_run_error"),
                rs.getObject("last_run_batch_id", UUID.class)
        );
    }

    private static SourceObjectView readObject(ResultSet rs) throws SQLException {
        return new SourceObjectView(
                rs.getObject("id", UUID.class),
                rs.getObject("source_system_id", UUID.class),
                rs.getString("code"),
                rs.getString("name"),
                JsonCodec.parse(rs.getString("columns")),
                rs.getObject("created_at", OffsetDateTime.class).toInstant()
        );
    }

    private static MappingVersionView readVersion(ResultSet rs) throws SQLException {
        return new MappingVersionView(
                rs.getObject("id", UUID.class),
                rs.getObject("mapping_definition_id", UUID.class),
                rs.getLong("version"),
                JsonCodec.parse(rs.getString("mappings")),
                rs.getString("checksum"),
                rs.getString("status"),
                rs.getObject("created_at", OffsetDateTime.class).toInstant()
        );
    }
}
