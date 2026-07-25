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
    private final java.util.concurrent.atomic.AtomicInteger vacancies = new java.util.concurrent.atomic.AtomicInteger();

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

    // P2-I5: the pool must SURVIVE a database interruption, not shrink through it.
    //
    // The queue holds live connections, so a connection that is discarded and cannot be replaced
    // takes its slot with it. Every failure path used to do exactly that: a connection found dead
    // after an outage was closed, the replacement open() threw while the database was still down,
    // and the slot was gone for good. A four-connection worker pool therefore died permanently
    // after four such failures — the certification observed the pipeline reporting
    // "Timed out waiting for a database connection" forever, long after the database was healthy
    // again, with only an application restart able to recover it.
    //
    // `vacancies` records slots whose connection was discarded but not yet replaced. A later borrow
    // refills them first, so the pool heals by itself once the database comes back, and capacity is
    // never silently lost. A vacancy is only consumed when a replacement is actually established.
    private Connection borrow() {
        if (closed.get()) throw new PersistenceException("Connection pool is closed", "", null);
        var healed = fillVacancy();
        if (healed != null) return healed;
        try {
            var connection = pool.poll(BORROW_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            if (connection == null) {
                // Saturation is a distinct diagnosable state (P2-I4): count it and throw the
                // dedicated type so the web layer answers 503, never a business-shaped 422.
                exhaustedTimeouts.incrementAndGet();
                throw new PoolExhaustedException(name);
            }
            if (!isUsable(connection)) {
                closeQuietly(connection);
                return replace();
            }
            return connection;
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            throw new PersistenceException("Interrupted while waiting for a connection", "", exception);
        }
    }

    // Replaces the connection whose slot the caller currently owns. On failure the slot is recorded
    // as a vacancy — so the capacity is remembered — and the failure is reported as a database
    // problem, which the web layer answers with 503 rather than a business rejection.
    private Connection replace() {
        try {
            return open();
        } catch (SQLException exception) {
            vacancies.incrementAndGet();
            throw wrap("Cannot open a database connection", exception);
        }
    }

    // Refills one previously lost slot, if any. Returns null when there is nothing to heal; when the
    // database is still unreachable the vacancy is put back and the caller falls through to the
    // normal (possibly saturated) path rather than failing outright — a healthy remaining
    // connection must still be usable while the pool is partially degraded.
    private Connection fillVacancy() {
        while (true) {
            var current = vacancies.get();
            if (current <= 0) return null;
            if (!vacancies.compareAndSet(current, current - 1)) continue;
            try {
                return open();
            } catch (SQLException exception) {
                vacancies.incrementAndGet();
                return null;
            }
        }
    }

    private static boolean isUsable(Connection connection) {
        try {
            return connection.isValid(VALIDATION_TIMEOUT_SECONDS);
        } catch (SQLException exception) {
            return false;
        }
    }

    private void release(Connection connection) {
        try {
            if (!connection.getAutoCommit()) {
                connection.rollback();
                connection.setAutoCommit(true);
            }
        } catch (SQLException exception) {
            // The connection is unusable and is being discarded: remember its slot, otherwise the
            // pool shrinks by one every time a transaction is interrupted by an outage.
            closeQuietly(connection);
            vacancies.incrementAndGet();
            return;
        }
        if (closed.get()) {
            closeQuietly(connection);
            return;
        }
        if (!pool.offer(connection)) {
            // The queue is full, so capacity is not lost — this connection is simply surplus.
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

    // `available` counts connections ready to hand out. Slots awaiting a replacement are not
    // available, and they are not capacity that has been lost either — the pool refills them on the
    // next borrow once the database is reachable.
    public PoolStats stats() {
        return new PoolStats(name, capacity, pool.size(), exhaustedTimeouts.get());
    }

    // Visible for the certification/regression proof that a pool degraded by an outage really does
    // heal instead of shrinking permanently.
    public int vacantSlots() {
        return vacancies.get();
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
