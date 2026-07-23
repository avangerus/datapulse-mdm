package io.datapulse.persistence.api;

/**
 * Point-in-time observability view of one connection pool. {@code available} is the number of
 * idle pooled connections; {@code capacity - available} approximates connections in use.
 * {@code exhaustedTimeouts} counts borrow attempts that timed out with the pool saturated —
 * a monotonic counter suitable for a Prometheus counter metric.
 */
public record PoolStats(String pool, int capacity, int available, long exhaustedTimeouts) {
}
