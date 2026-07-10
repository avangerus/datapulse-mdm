package io.datapulse.delivery;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;

import io.datapulse.delivery.api.DeliveryDecision;
import io.datapulse.delivery.api.RetryPolicy;
import java.time.Duration;
import org.junit.jupiter.api.Test;

final class DeliveryDecisionTest {

    @Test
    void growsExponentiallyWithEachAttempt() {
        var policy = new RetryPolicy(10, Duration.ofSeconds(1), 2.0);
        var first = assertInstanceOf(DeliveryDecision.Retry.class, DeliveryDecision.next(policy, 0));
        var second = assertInstanceOf(DeliveryDecision.Retry.class, DeliveryDecision.next(policy, 1));
        var third = assertInstanceOf(DeliveryDecision.Retry.class, DeliveryDecision.next(policy, 2));
        assertEquals(Duration.ofSeconds(1), first.backoff());
        assertEquals(Duration.ofSeconds(2), second.backoff());
        assertEquals(Duration.ofSeconds(4), third.backoff());
    }

    @Test
    void capsBackoffAtOneHour() {
        var policy = new RetryPolicy(50, Duration.ofMinutes(1), 10.0);
        var decision = assertInstanceOf(DeliveryDecision.Retry.class, DeliveryDecision.next(policy, 10));
        assertEquals(Duration.ofHours(1), decision.backoff());
    }

    @Test
    void deadLettersAtRetryBudgetExhaustion() {
        var policy = new RetryPolicy(3, Duration.ofSeconds(1), 2.0);
        var decision = assertInstanceOf(DeliveryDecision.DeadLetter.class, DeliveryDecision.next(policy, 3));
        assertEquals("retry budget exhausted after 3 attempts", decision.reason());
    }

    @Test
    void deadLettersWhenAttemptsExceedBudget() {
        var policy = new RetryPolicy(3, Duration.ofSeconds(1), 2.0);
        var decision = assertInstanceOf(DeliveryDecision.DeadLetter.class, DeliveryDecision.next(policy, 7));
        assertEquals("retry budget exhausted after 7 attempts", decision.reason());
    }

    @Test
    void rejectsNegativeAttempts() {
        var policy = new RetryPolicy(3, Duration.ofSeconds(1), 2.0);
        assertThrows(IllegalArgumentException.class, () -> DeliveryDecision.next(policy, -1));
    }

    @Test
    void validatesRetryPolicyConstruction() {
        assertThrows(IllegalArgumentException.class, () -> new RetryPolicy(0, Duration.ofSeconds(1), 2.0));
        assertThrows(IllegalArgumentException.class, () -> new RetryPolicy(3, Duration.ZERO, 2.0));
        assertThrows(IllegalArgumentException.class, () -> new RetryPolicy(3, Duration.ofSeconds(1).negated(), 2.0));
        assertThrows(IllegalArgumentException.class, () -> new RetryPolicy(3, Duration.ofSeconds(1), 0.5));
        assertThrows(IllegalArgumentException.class, () -> new RetryPolicy(3, null, 2.0));
    }
}
