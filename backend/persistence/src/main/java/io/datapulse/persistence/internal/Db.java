package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.PersistenceException;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.Properties;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public final class Db implements AutoCloseable {

    private static final int BORROW_TIMEOUT_SECONDS = 30;
    private static final int VALIDATION_TIMEOUT_SECONDS = 2;

    private final String url;
    private final Properties properties;
    private final ArrayBlockingQueue<Connection> pool;
    private final AtomicBoolean closed = new AtomicBoolean(false);

    @FunctionalInterface
    public interface SqlWork<T> {
        T apply(Connection connection) throws SQLException;
    }

    public Db(String url, String user, String password, int poolSize) {
        if (url == null || url.isBlank()) throw new IllegalArgumentException("url is required");
        if (poolSize < 1) throw new IllegalArgumentException("poolSize must be positive");
        this.url = url;
        this.properties = new Properties();
        this.properties.setProperty("user", user);
        this.properties.setProperty("password", password);
        this.pool = new ArrayBlockingQueue<>(poolSize);
        try {
            for (var i = 0; i < poolSize; i++) {
                pool.add(open());
            }
        } catch (SQLException exception) {
            close();
            throw wrap("Cannot initialise connection pool", exception);
        }
    }

    public <T> T inTransaction(TenantId tenantId, SqlWork<T> work) {
        return inTransaction(tenantId, null, work);
    }

    // Sets both the tenant and the actor session GUCs once per transaction from the
    // verified request context. The mdm_api functions no longer set the actor themselves
    // (V0015): the app_runtime connection is the trust boundary, and each function asserts
    // its p_actor_id equals mdm_security.current_actor() — so the actor a caller passes can
    // no longer differ from the authenticated session identity set here.
    public <T> T inTransaction(TenantId tenantId, String actorId, SqlWork<T> work) {
        var connection = borrow();
        try {
            return executeTransaction(connection, tenantId, actorId, work);
        } finally {
            release(connection);
        }
    }

    public static <T> T executeTransaction(Connection connection, TenantId tenantId, SqlWork<T> work) {
        return executeTransaction(connection, tenantId, null, work);
    }

    public static <T> T executeTransaction(Connection connection, TenantId tenantId, String actorId, SqlWork<T> work) {
        var committed = false;
        try {
            connection.setAutoCommit(false);
            if (tenantId != null) {
                try (var statement = connection.prepareStatement("SELECT set_config('datapulse.tenant_id', ?, true)")) {
                    statement.setString(1, tenantId.value().toString());
                    statement.execute();
                }
            }
            if (actorId != null) {
                try (var statement = connection.prepareStatement("SELECT set_config('datapulse.actor_id', ?, true)")) {
                    statement.setString(1, actorId);
                    statement.execute();
                }
            }
            var result = work.apply(connection);
            connection.commit();
            committed = true;
            return result;
        } catch (SQLException exception) {
            throw wrap("Transaction failed", exception);
        } finally {
            if (!committed) {
                rollbackQuietly(connection);
            }
        }
    }

    private Connection open() throws SQLException {
        return DriverManager.getConnection(url, properties);
    }

    private Connection borrow() {
        if (closed.get()) throw new PersistenceException("Connection pool is closed", "", null);
        try {
            var connection = pool.poll(BORROW_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            if (connection == null) {
                throw new PersistenceException("Timed out waiting for a database connection", "", null);
            }
            if (!connection.isValid(VALIDATION_TIMEOUT_SECONDS)) {
                closeQuietly(connection);
                return open();
            }
            return connection;
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            throw new PersistenceException("Interrupted while waiting for a connection", "", exception);
        } catch (SQLException exception) {
            throw wrap("Cannot open a database connection", exception);
        }
    }

    private void release(Connection connection) {
        try {
            if (!connection.getAutoCommit()) {
                connection.rollback();
                connection.setAutoCommit(true);
            }
        } catch (SQLException exception) {
            closeQuietly(connection);
            return;
        }
        if (closed.get() || !pool.offer(connection)) {
            closeQuietly(connection);
        }
    }

    private static void rollbackQuietly(Connection connection) {
        try {
            connection.rollback();
        } catch (SQLException ignored) {
            closeQuietly(connection);
        }
    }

    private static void closeQuietly(Connection connection) {
        try {
            connection.close();
        } catch (SQLException ignored) {
            // closing a broken connection must not mask the original failure
        }
    }

    private static PersistenceException wrap(String message, SQLException exception) {
        return new PersistenceException(message + ": " + exception.getMessage(), exception.getSQLState(), exception);
    }

    @Override
    public void close() {
        closed.set(true);
        Connection connection;
        while ((connection = pool.poll()) != null) {
            closeQuietly(connection);
        }
    }
}
