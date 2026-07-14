package io.datapulse.persistence.internal;

import io.datapulse.kernel.AtomicMutation;
import io.datapulse.persistence.api.AtomicMutationStore;
import java.math.BigDecimal;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

public final class JdbcAtomicMutationStore implements AtomicMutationStore {

    private final Db db;

    public JdbcAtomicMutationStore(Db db) {
        this.db = db;
    }

    @Override
    public CommitReceipt commit(AtomicMutation mutation) {
        var results = db.inTransaction(mutation.context().tenantId(), mutation.context().actorId(), connection -> {
            var ids = new ArrayList<UUID>();
            for (var change : mutation.changes().values()) {
                var binding = FunctionRegistry.forOperation(change.operation());
                try (var statement = connection.prepareStatement(binding.sql())) {
                    bind(statement, binding, mutation, change.payload());
                    try (var resultSet = statement.executeQuery()) {
                        if (resultSet.next()) {
                            var value = resultSet.getObject(1);
                            if (value instanceof UUID id) ids.add(id);
                        }
                    }
                }
            }
            return ids;
        });
        return new CommitReceipt(
                Math.max(1, mutation.expectedVersion().value() + 1),
                Math.max(results.size(), mutation.changes().values().size()),
                mutation.auditFacts().values().size(),
                mutation.outboxFacts().values().size(),
                results
        );
    }

    private static void bind(
            PreparedStatement statement,
            FunctionRegistry.FunctionBinding binding,
            AtomicMutation mutation,
            Map<String, Object> payload
    ) throws SQLException {
        var index = 1;
        for (var param : binding.params()) {
            setParam(statement, index++, param, resolve(param.name(), mutation, payload));
        }
    }

    private static Object resolve(String paramName, AtomicMutation mutation, Map<String, Object> payload) {
        var context = mutation.context();
        return switch (paramName) {
            case "p_tenant_id" -> context.tenantId().value();
            case "p_actor_id" -> context.actorId();
            case "p_request_id" -> context.requestId();
            case "p_correlation_id" -> context.correlationId();
            case "p_idempotency_key" -> payload.get("idempotencyKey");
            default -> payload.get(camelCase(paramName));
        };
    }

    private static String camelCase(String paramName) {
        var trimmed = paramName.startsWith("p_") ? paramName.substring(2) : paramName;
        var parts = trimmed.split("_");
        var builder = new StringBuilder(parts[0]);
        for (var i = 1; i < parts.length; i++) {
            builder.append(parts[i].substring(0, 1).toUpperCase(Locale.ROOT)).append(parts[i].substring(1));
        }
        return builder.toString();
    }

    private static void setParam(PreparedStatement statement, int index, FunctionRegistry.SqlParam param, Object value) throws SQLException {
        if (value == null) {
            switch (param.kind()) {
                case BIGINT -> statement.setNull(index, Types.BIGINT);
                case INTEGER -> statement.setNull(index, Types.INTEGER);
                case NUMERIC -> statement.setNull(index, Types.NUMERIC);
                case BOOLEAN -> statement.setNull(index, Types.BOOLEAN);
                case TEXT -> statement.setNull(index, Types.VARCHAR);
                default -> statement.setNull(index, Types.OTHER);
            }
            return;
        }
        switch (param.kind()) {
            case UUID -> statement.setObject(index, asUuid(value));
            case TEXT -> statement.setString(index, String.valueOf(value));
            case BIGINT -> statement.setLong(index, ((Number) value).longValue());
            case INTEGER -> statement.setInt(index, ((Number) value).intValue());
            case NUMERIC -> statement.setBigDecimal(index, value instanceof BigDecimal decimal ? decimal : new BigDecimal(value.toString()));
            case BOOLEAN -> statement.setBoolean(index, (Boolean) value);
            case JSONB -> statement.setObject(index, JsonCodec.write(value), Types.OTHER);
            case TIMESTAMPTZ -> statement.setObject(index, java.time.OffsetDateTime.parse(String.valueOf(value)));
            case UUID_ARRAY -> {
                var list = (List<?>) value;
                var uuids = list.stream().map(JdbcAtomicMutationStore::asUuid).toArray(UUID[]::new);
                statement.setArray(index, statement.getConnection().createArrayOf("uuid", uuids));
            }
        }
    }

    private static UUID asUuid(Object value) {
        return switch (value) {
            case UUID id -> id;
            case String text -> UUID.fromString(text);
            default -> throw new IllegalArgumentException("Cannot convert to uuid: " + value.getClass().getName());
        };
    }
}
