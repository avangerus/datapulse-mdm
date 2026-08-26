package io.datapulse.persistence.internal;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.util.List;
import java.lang.reflect.Proxy;
import java.sql.ResultSet;
import org.junit.jupiter.api.Test;

final class JdbcDeliveryReadPortTest {
    @Test
    void preservesNullAndExplicitDenyAllAsDifferentStates() {
        assertNull(JdbcDeliveryReadPort.readAllowlist(null));
        assertEquals(List.of(), JdbcDeliveryReadPort.readAllowlist("[]"));
        assertEquals(List.of("/legalName", "/taxId"), JdbcDeliveryReadPort.readAllowlist("[\"/legalName\",\"/taxId\"]"));
    }

    @Test
    void rejectsMalformedStoredProjectionAllowlistFailClosed() {
        assertThrows(IllegalStateException.class, () -> JdbcDeliveryReadPort.readAllowlist(""));
        assertThrows(IllegalStateException.class, () -> JdbcDeliveryReadPort.readAllowlist("{}"));
        assertThrows(IllegalStateException.class, () -> JdbcDeliveryReadPort.readAllowlist("[1]"));
    }

    @Test
    void mapsAllAdminProjectionStatesWithoutInventingMissingRevisions() throws Exception {
        var valid = JdbcDeliveryReadPort.readAdminSubscription(resultSet(2, 4, "VALID", "[]"));
        assertEquals(2, valid.projectionRevision());
        assertEquals(4, valid.contractRevision());
        assertEquals(List.of(), valid.fieldAllowlist());

        var quarantined = JdbcDeliveryReadPort.readAdminSubscription(resultSet(3, 5, "QUARANTINED", null));
        assertEquals(3, quarantined.projectionRevision());
        assertEquals(5, quarantined.contractRevision());
        assertNull(quarantined.fieldAllowlist());

        var missing = JdbcDeliveryReadPort.readAdminSubscription(resultSet(null, null, "MISSING", null));
        assertNull(missing.projectionRevision());
        assertNull(missing.contractRevision());
        assertNull(missing.fieldAllowlist());
    }

    private static ResultSet resultSet(Integer projectionRevision, Integer contractRevision, String state, String allowlist) {
        return (ResultSet) Proxy.newProxyInstance(
                JdbcDeliveryReadPortTest.class.getClassLoader(),
                new Class<?>[] { ResultSet.class },
                (proxy, method, args) -> {
                    if ("getObject".equals(method.getName())) {
                        return switch (String.valueOf(args[0])) {
                            case "id" -> java.util.UUID.fromString("00000000-0000-0000-0000-000000000001");
                            case "consumer_id" -> java.util.UUID.fromString("00000000-0000-0000-0000-000000000002");
                            case "projection_revision" -> projectionRevision;
                            case "contract_revision" -> contractRevision;
                            default -> null;
                        };
                    }
                    if ("getString".equals(method.getName())) {
                        return switch (String.valueOf(args[0])) {
                            case "entity_type" -> "supplier";
                            case "projection_state" -> state;
                            case "field_allowlist" -> allowlist;
                            default -> null;
                        };
                    }
                    if ("getBoolean".equals(method.getName())) return true;
                    if ("getInt".equals(method.getName())) return 900;
                    if (method.getReturnType() == boolean.class) return false;
                    if (method.getReturnType() == byte.class) return (byte) 0;
                    if (method.getReturnType() == short.class) return (short) 0;
                    if (method.getReturnType() == int.class) return 0;
                    if (method.getReturnType() == long.class) return 0L;
                    if (method.getReturnType() == float.class) return 0.0f;
                    if (method.getReturnType() == double.class) return 0.0d;
                    if (method.getReturnType() == char.class) return '\0';
                    return null;
                });
    }
}
