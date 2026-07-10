package io.datapulse.identity.api;

import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.NonEmptyList;
import java.math.BigDecimal;
import java.util.Objects;

public sealed interface MatchDecision permits MatchDecision.AutoMatch, MatchDecision.ReviewRequired, MatchDecision.NoMatch, MatchDecision.Conflict, MatchDecision.CannotLink {
    EntityId left();
    EntityId right();
    NonEmptyList<Explanation> explanations();

    record Explanation(String ruleId, String feature, BigDecimal value, BigDecimal contribution) {
        public Explanation {
            if (ruleId == null || ruleId.isBlank()) throw new IllegalArgumentException("ruleId is required");
            if (feature == null || feature.isBlank()) throw new IllegalArgumentException("feature is required");
            Objects.requireNonNull(value, "value");
            Objects.requireNonNull(contribution, "contribution");
        }
    }

    record AutoMatch(EntityId left, EntityId right, NonEmptyList<Explanation> explanations) implements MatchDecision {}
    record ReviewRequired(EntityId left, EntityId right, NonEmptyList<Explanation> explanations) implements MatchDecision {}
    record NoMatch(EntityId left, EntityId right, NonEmptyList<Explanation> explanations) implements MatchDecision {}
    record Conflict(EntityId left, EntityId right, NonEmptyList<Explanation> explanations) implements MatchDecision {}
    record CannotLink(EntityId left, EntityId right, NonEmptyList<Explanation> explanations) implements MatchDecision {}
}

