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
            var sql = "SELECT id, code, name, description, connection_type, status, created_at, created_by "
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
            var sql = "SELECT id, code, name, description, connection_type, status, created_at, created_by "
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

    private static SourceSystemView readSystem(ResultSet rs) throws SQLException {
        return new SourceSystemView(
                rs.getObject("id", UUID.class),
                rs.getString("code"),
                rs.getString("name"),
                rs.getString("description"),
                rs.getString("connection_type"),
                rs.getString("status"),
                rs.getObject("created_at", OffsetDateTime.class).toInstant(),
                rs.getString("created_by")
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
