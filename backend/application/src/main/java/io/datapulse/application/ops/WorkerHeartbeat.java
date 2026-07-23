package io.datapulse.application.ops;

import java.time.Clock;
import java.util.concurrent.atomic.AtomicLong;
import org.springframework.stereotype.Component;

/**
 * Passive heartbeat of the scheduled pipeline worker (P2-I4). The worker records every tick
 * attempt and every fully successful tick; health and metrics read the two timestamps. A dead
 * or hung scheduler shows as a stale ATTEMPT; a scheduler that ticks but persistently fails
 * (e.g. the worker role can no longer reach the database) shows as a stale SUCCESS. Both are
 * distinct from "no work to do", which still advances both timestamps every tick.
 */
@Component
public class WorkerHeartbeat {

    private final Clock clock;
    private final AtomicLong lastAttemptEpochMs = new AtomicLong(0);
    private final AtomicLong lastSuccessEpochMs = new AtomicLong(0);
    private final AtomicLong tickFailures = new AtomicLong(0);
    private volatile String lastFailureKind = "";

    public WorkerHeartbeat() {
        this(Clock.systemUTC());
    }

    WorkerHeartbeat(Clock clock) {
        this.clock = clock;
    }

    public void tickStarted() {
        lastAttemptEpochMs.set(clock.millis());
    }

    public void tickSucceeded() {
        lastSuccessEpochMs.set(clock.millis());
    }

    // Only the exception CLASS is retained: infrastructure failure messages can echo SQL
    // error text, and the heartbeat must stay safe to expose via health details and logs.
    public void tickFailed(RuntimeException exception) {
        tickFailures.incrementAndGet();
        lastFailureKind = exception.getClass().getSimpleName();
    }

    public long lastAttemptEpochMs() {
        return lastAttemptEpochMs.get();
    }

    public long lastSuccessEpochMs() {
        return lastSuccessEpochMs.get();
    }

    public long tickFailureCount() {
        return tickFailures.get();
    }

    public String lastFailureKind() {
        return lastFailureKind;
    }
}
