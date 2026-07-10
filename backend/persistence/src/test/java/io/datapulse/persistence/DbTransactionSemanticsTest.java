package io.datapulse.persistence;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.PersistenceException;
import io.datapulse.persistence.internal.Db;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;

final class DbTransactionSemanticsTest {

    private static final class Journal {
        final List<String> calls = new ArrayList<>();
        boolean autoCommit = true;
    }

    private static Connection fakeConnection(Journal journal) {
        var statement = (PreparedStatement) Proxy.newProxyInstance(
                DbTransactionSemanticsTest.class.getClassLoader(),
                new Class<?>[]{PreparedStatement.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "execute" -> true;
                    case "toString" -> "fake-statement";
                    case "hashCode" -> System.identityHashCode(proxy);
                    case "equals" -> proxy == args[0];
                    default -> null;
                });
        return (Connection) Proxy.newProxyInstance(
                DbTransactionSemanticsTest.class.getClassLoader(),
                new Class<?>[]{Connection.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "setAutoCommit" -> {
                        journal.autoCommit = (Boolean) args[0];
                        journal.calls.add("setAutoCommit(" + args[0] + ")");
                        yield null;
                    }
                    case "getAutoCommit" -> journal.autoCommit;
                    case "commit" -> {
                        journal.calls.add("commit");
                        yield null;
                    }
                    case "rollback" -> {
                        journal.calls.add("rollback");
                        yield null;
                    }
                    case "prepareStatement" -> statement;
                    case "toString" -> "fake-connection";
                    case "hashCode" -> System.identityHashCode(proxy);
                    case "equals" -> proxy == args[0];
                    default -> null;
                });
    }

    private static final TenantId TENANT = new TenantId(UUID.randomUUID());

    @Test
    void commitsSuccessfulWork() throws SQLException {
        var journal = new Journal();
        var result = Db.executeTransaction(fakeConnection(journal), TENANT, connection -> "done");
        assertEquals("done", result);
        assertTrue(journal.calls.contains("commit"));
        assertFalse(journal.calls.contains("rollback"));
    }

    @Test
    void rollsBackOnSqlException() {
        var journal = new Journal();
        assertThrows(PersistenceException.class, () ->
                Db.executeTransaction(fakeConnection(journal), TENANT, connection -> {
                    throw new SQLException("boom", "23505");
                }));
        assertTrue(journal.calls.contains("rollback"));
        assertFalse(journal.calls.contains("commit"));
    }

    @Test
    void rollsBackOnRuntimeException() {
        var journal = new Journal();
        assertThrows(IllegalStateException.class, () ->
                Db.executeTransaction(fakeConnection(journal), TENANT, connection -> {
                    throw new IllegalStateException("partial mutation must not commit");
                }));
        assertTrue(journal.calls.contains("rollback"), "RuntimeException must trigger rollback");
        assertFalse(journal.calls.contains("commit"), "RuntimeException must never commit");
    }

    @Test
    void rollsBackOnError() {
        var journal = new Journal();
        assertThrows(AssertionError.class, () ->
                Db.executeTransaction(fakeConnection(journal), TENANT, connection -> {
                    throw new AssertionError("fatal");
                }));
        assertTrue(journal.calls.contains("rollback"), "Error must trigger rollback");
        assertFalse(journal.calls.contains("commit"));
    }

    @Test
    void partialMultiStatementWorkNeverCommits() {
        var journal = new Journal();
        assertThrows(IllegalArgumentException.class, () ->
                Db.executeTransaction(fakeConnection(journal), TENANT, connection -> {
                    connection.prepareStatement("SELECT mdm_api.first_change(?)").execute();
                    throw new IllegalArgumentException("second change is invalid");
                }));
        assertTrue(journal.calls.contains("rollback"));
        assertFalse(journal.calls.contains("commit"));
    }
}
