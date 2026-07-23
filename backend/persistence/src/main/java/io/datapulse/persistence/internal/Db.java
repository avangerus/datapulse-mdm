package io.datapulse.persistence.internal;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.PersistenceException;
import io.datapulse.persistence.api.PoolExhaustedException;
import io.datapulse.persistence.api.PoolStats;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.Properties;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

public final class Db implements AutoCloseable {

    private static final int BORROW_TIMEOUT_SECONDS = 30;
    private static final int VALIDATION_TIMEOUT_SECONDS = 2;

    private final String name;
    private final String url;
    private final Properties properties;
    private final int capacity;
    private final ArrayBlockingQueue<Connection> pool;
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final AtomicLong exhaustedTimeouts = new AtomicLong();

    @FunctionalInterface
    public interface SqlWork<T> {
        T apply(Connection connection) throws SQLException;
    }

    public Db(String url, String user, String password, int poolSize) {
        this("db", url, user, password, poolSize);
    }

    public Db(String name, String url, String user, String password, int poolSize) {
        if (url == null || url.isBlank()) throw new IllegalArgumentException("url is required");
        if (poolSize < 1) throw new IllegalArgumentException("poolSize must be positive");
        this.name = name;
        this.capacity = poolSize;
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
                // Saturation is a distinct diagnosable state (P2-I4): count it and throw the
                // dedicated type so the web layer answers 503, never a business-shaped 422.
                exhaustedTimeouts.incrementAndGet();
                throw new PoolExhaustedException(name);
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

    public PoolStats stats() {
        return new PoolStats(name, capacity, pool.size(), exhaustedTimeouts.get());
    }

    // Dependency probe: opens a FRESH connection outside the pool and runs SELECT 1, so a
    // saturated pool never masquerades as "database down" and a down database is detected
    // even while every pooled connection is blocked. Throws on any connectivity/auth failure.
    public void probe() {
        try (var connection = open(); var statement = connection.createStatement()) {
            try (var resultSet = statement.executeQuery("SELECT 1")) {
                resultSet.next();
            }
        } catch (SQLException exception) {
            throw wrap("Database probe failed", exception);
        }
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
