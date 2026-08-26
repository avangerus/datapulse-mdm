package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.PullException;
import io.datapulse.connectors.api.ColumnMetadata;
import io.datapulse.connectors.api.PullRequest;
import io.datapulse.connectors.api.PullResult;
import io.datapulse.connectors.api.PullRow;
import io.datapulse.connectors.api.PullTransport;
import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.util.Base64;
import java.util.ArrayList;
import java.util.List;
import java.util.HashMap;
import java.util.Map;

/**
 * Community JDBC pull transport. Read-only, forward-only, bounded-memory: the result set is
 * streamed and closed with the result. Only read-only statements are allowed; the request
 * constructor rejects multi-statement queries.
 */
public final class JdbcPullTransport implements PullTransport {

    @Override
    public PullResult pull(PullRequest request) throws PullException {
        try {
            var connection = DriverManager.getConnection(request.jdbcUrl(), request.username(), request.password());
            connection.setReadOnly(true);
            var statement = connection.createStatement(
                    ResultSet.TYPE_FORWARD_ONLY,
                    ResultSet.CONCUR_READ_ONLY);
            statement.setFetchSize(1000);
            var resultSet = statement.executeQuery(request.query());
            return new JdbcPullResult(connection, statement, resultSet);
        } catch (SQLException exception) {
            throw new PullException("JDBC pull failed: " + exception.getMessage(), exception);
        }
    }

    @Override
    public List<ColumnMetadata> describe(PullRequest request) throws PullException {
        try (var connection = DriverManager.getConnection(request.jdbcUrl(), request.username(), request.password())) {
            connection.setReadOnly(true);
            try (var statement = connection.createStatement(
                    ResultSet.TYPE_FORWARD_ONLY,
                    ResultSet.CONCUR_READ_ONLY)) {
                try (var resultSet = statement.executeQuery(request.query())) {
                    var metadata = resultSet.getMetaData();
                    var columns = new ArrayList<ColumnMetadata>(metadata.getColumnCount());
                    for (int index = 1; index <= metadata.getColumnCount(); index++) {
                        columns.add(new ColumnMetadata(
                                metadata.getColumnLabel(index),
                                metadata.getColumnTypeName(index)
                        ));
                    }
                    return List.copyOf(columns);
                }
            }
        } catch (SQLException exception) {
            throw new PullException("JDBC describe failed: " + exception.getMessage(), exception);
        }
    }

    private static final class JdbcPullResult implements PullResult {
        private final Connection connection;
        private final Statement statement;
        private final ResultSet resultSet;
        private final Map<String, Object> current = new HashMap<>();

        private JdbcPullResult(Connection connection, Statement statement, ResultSet resultSet) {
            this.connection = connection;
            this.statement = statement;
            this.resultSet = resultSet;
        }

        @Override
        public boolean next() throws PullException {
            current.clear();
            try {
                if (!resultSet.next()) {
                    return false;
                }
                var metadata = resultSet.getMetaData();
                for (int index = 1; index <= metadata.getColumnCount(); index++) {
                    var name = metadata.getColumnLabel(index);
                    var value = convert(resultSet.getObject(index));
                    if (value != null) {
                        current.put(name, value);
                    }
                }
                return true;
            } catch (SQLException exception) {
                throw new PullException("JDBC row read failed: " + exception.getMessage(), exception);
            }
        }

        @Override
        public PullRow current() {
            return new PullRow(current);
        }

        @Override
        public void close() throws PullException {
            try (resultSet; statement; connection) {
                // all resources closed
            } catch (SQLException exception) {
                throw new PullException("JDBC close failed: " + exception.getMessage(), exception);
            }
        }
    }

    private static Object convert(Object value) {
        if (value == null) {
            return null;
        }
        if (value instanceof BigDecimal
                || value instanceof Boolean
                || value instanceof String) {
            return value;
        }
        if (value instanceof Integer || value instanceof Long || value instanceof Short || value instanceof Byte) {
            return ((Number) value).longValue();
        }
        if (value instanceof Float || value instanceof Double) {
            // A JDBC float/double is a measurement, not canonical numeric master data. Keep the
            // transport lossless by exposing the decimal text; downstream canonical checksums use
            // the same text form the driver produced.
            return BigDecimal.valueOf(((Number) value).doubleValue()).stripTrailingZeros().toPlainString();
        }
        if (value instanceof LocalDate || value instanceof LocalDateTime || value instanceof OffsetDateTime
                || value instanceof Timestamp || value instanceof java.sql.Date || value instanceof java.sql.Time) {
            return value.toString();
        }
        if (value instanceof byte[] bytes) {
            return Base64.getEncoder().encodeToString(bytes);
        }
        return String.valueOf(value);
    }
}
