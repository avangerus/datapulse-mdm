package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.StructuresReadPort;
import java.time.OffsetDateTime;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

public final class JdbcStructuresReadPort implements StructuresReadPort {

    private final Db db;

    public JdbcStructuresReadPort(Db db) {
        this.db = db;
    }

    @Override
    public List<ReferenceAmbiguityView> openAmbiguities(TenantId tenantId) {
        return db.inTransaction(tenantId, connection -> {
            var sql = """
                    SELECT id, referencing_entity_type, referencing_master_entity_id, attribute_name,
                           recorded_master_entity_id, survivor_master_entity_id, explanation, created_at
                      FROM mdm_data.reference_ambiguity
                     WHERE status = 'open'
                     ORDER BY created_at
                    """;
            try (var statement = connection.prepareStatement(sql);
                 var resultSet = statement.executeQuery()) {
                var items = new ArrayList<ReferenceAmbiguityView>();
                while (resultSet.next()) {
                    items.add(new ReferenceAmbiguityView(
                            resultSet.getObject("id", UUID.class),
                            resultSet.getString("referencing_entity_type"),
                            resultSet.getObject("referencing_master_entity_id", UUID.class),
                            resultSet.getString("attribute_name"),
                            resultSet.getObject("recorded_master_entity_id", UUID.class),
                            resultSet.getObject("survivor_master_entity_id", UUID.class),
                            resultSet.getString("explanation"),
                            toInstant(resultSet.getObject("created_at", OffsetDateTime.class))
                    ));
                }
                return List.copyOf(items);
            }
        });
    }

    private static Instant toInstant(OffsetDateTime value) {
        return value == null ? null : value.toInstant();
    }
}
