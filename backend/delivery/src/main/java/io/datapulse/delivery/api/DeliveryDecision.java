package io.datapulse.delivery.api;

import java.time.Duration;

public sealed interface DeliveryDecision {

    record Retry(Duration backoff) implements DeliveryDecision {
        public Retry {
            if (backoff == null || backoff.isNegative()) {
                throw new IllegalArgumentException("backoff must not be negative");
            }
        }
    }

    record DeadLetter(String reason) implements DeliveryDecision {
        public DeadLetter {
            if (reason == null || reason.isBlank()) {
                throw new IllegalArgumentException("reason is required");
            }
        }
    }

    static DeliveryDecision next(RetryPolicy policy, int attemptsMade) {
        if (attemptsMade < 0) {
            throw new IllegalArgumentException("attemptsMade must not be negative");
        }
        if (attemptsMade >= policy.maxAttempts()) {
            return new DeadLetter("retry budget exhausted after " + attemptsMade + " attempts");
        }
        var backoffMillis = policy.initialBackoff().toMillis() * Math.pow(policy.multiplier(), attemptsMade);
        return new Retry(cap(Duration.ofMillis((long) backoffMillis)));
    }

    private static Duration cap(Duration backoff) {
        var oneHour = Duration.ofHours(1);
        return backoff.compareTo(oneHour) > 0 ? oneHour : backoff;
    }
}
