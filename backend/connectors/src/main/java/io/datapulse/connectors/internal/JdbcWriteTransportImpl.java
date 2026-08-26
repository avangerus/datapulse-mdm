package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.JdbcWriteRequest;
import io.datapulse.connectors.api.JdbcWriteTransport;
import io.datapulse.connectors.api.PullException;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;

/**
 * Outbound JDBC-write into a consumer-owned local replica (PostgreSQL or MS SQL Server). The
 * reference schema is {@code entity_id (uuid/uniqueidentifier) primary key, payload json/JSON
 * not null, delivered_at timestamp not null}; the upsert is keyed on the stable master entity
 * id, so replaying the same snapshot never duplicates rows.
 */
public final class JdbcWriteTransportImpl implements JdbcWriteTransport {

    @Override
    public void write(JdbcWriteRequest request) throws PullException {
        try (var connection = DriverManager.getConnection(request.jdbcUrl(), request.username(), request.password())) {
            connection.setAutoCommit(false);
            var mssql = request.jdbcUrl().startsWith("jdbc:sqlserver:");
            var sql = mssql
                    ? "MERGE INTO " + request.targetTable() + " WITH (HOLDLOCK) AS t "
                            + "USING (SELECT CAST(? AS uniqueidentifier) AS entity_id, ? AS payload, SYSUTCDATETIME() AS delivered_at) AS s "
                            + "ON t.entity_id = s.entity_id "
                            + "WHEN MATCHED THEN UPDATE SET payload = s.payload, delivered_at = s.delivered_at "
                            + "WHEN NOT MATCHED THEN INSERT (entity_id, payload, delivered_at) VALUES (s.entity_id, s.payload, s.delivered_at);"
                    : "INSERT INTO " + request.targetTable()
                            + " (entity_id, payload, delivered_at) VALUES (?, ?::jsonb, now()) "
                            + "ON CONFLICT (entity_id) DO UPDATE SET payload = EXCLUDED.payload, delivered_at = now()";
            try (var statement = connection.prepareStatement(sql)) {
                for (var row : request.rows()) {
                    if (mssql) {
                        statement.setString(1, row.entityId().toString());
                        statement.setString(2, row.payloadJson());
                    } else {
                        statement.setObject(1, row.entityId());
                        statement.setString(2, row.payloadJson());
                    }
                    statement.addBatch();
                }
                statement.executeBatch();
            }
            connection.commit();
        } catch (SQLException exception) {
            throw new PullException("JDBC write failed: " + exception.getMessage(), exception);
        }
    }
}
