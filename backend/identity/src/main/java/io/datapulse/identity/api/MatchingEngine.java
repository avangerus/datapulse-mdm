package io.datapulse.identity.api;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.controlplane.api.ModelValidation;
import io.datapulse.identity.internal.StringSimilarity;
import io.datapulse.kernel.NonEmptyList;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.ArrayList;

public final class MatchingEngine {

    private static final int VALUE_SCALE = 4;

    private MatchingEngine() {
    }

    public static MatchDecision match(EntityModel model, Candidate left, Candidate right) {
        var explanations = new ArrayList<MatchDecision.Explanation>();
        var score = BigDecimal.ZERO;
        var conflictTriggered = false;
        for (var feature : model.matching().features()) {
            var attribute = ModelValidation.featureAttribute(model, feature.id());
            if (attribute == null) {
                throw new IllegalArgumentException("Feature is not bound to an attribute: " + feature.id());
            }
            var value = featureValue(feature.kind(), left.textValue(attribute), right.textValue(attribute));
            var contribution = feature.weight().multiply(value);
            score = score.add(contribution);
            if (model.matching().decision().conflictFeatures().contains(feature.id()) && value.signum() > 0) {
                conflictTriggered = true;
            }
            explanations.add(new MatchDecision.Explanation(feature.id(), feature.kind(), value, contribution));
        }
        var explained = NonEmptyList.copyOf(explanations);
        var decision = model.matching().decision();
        if (conflictTriggered) {
            return new MatchDecision.Conflict(left.recordId(), right.recordId(), explained);
        }
        if (score.compareTo(decision.autoMatchAt()) >= 0) {
            return new MatchDecision.AutoMatch(left.recordId(), right.recordId(), explained);
        }
        if (score.compareTo(decision.reviewAt()) >= 0) {
            return new MatchDecision.ReviewRequired(left.recordId(), right.recordId(), explained);
        }
        return new MatchDecision.NoMatch(left.recordId(), right.recordId(), explained);
    }

    public static BigDecimal score(MatchDecision decision) {
        var total = BigDecimal.ZERO;
        for (var explanation : decision.explanations().values()) {
            total = total.add(explanation.contribution());
        }
        return total;
    }

    private static BigDecimal featureValue(String kind, String left, String right) {
        return switch (kind) {
            case "exact" -> left != null && left.equals(right) ? BigDecimal.ONE : BigDecimal.ZERO;
            case "conflict" -> left != null && right != null && !left.equals(right) ? BigDecimal.ONE : BigDecimal.ZERO;
            case "similarity" -> left == null || right == null
                    ? BigDecimal.ZERO
                    : BigDecimal.valueOf(StringSimilarity.jaroWinkler(left, right)).setScale(VALUE_SCALE, RoundingMode.HALF_UP);
            case "semantic-similarity" -> semanticSimilarity(left, right);
            default -> throw new IllegalArgumentException("Unsupported feature kind: " + kind);
        };
    }

    private static BigDecimal semanticSimilarity(String left, String right) {
        if (left == null || right == null) {
            return BigDecimal.ZERO;
        }
        var leftTokens = NgramTokens.tokensOf(left, 3);
        var rightTokens = NgramTokens.tokensOf(right, 3);
        if (leftTokens.isEmpty() && rightTokens.isEmpty()) {
            return BigDecimal.ONE.setScale(VALUE_SCALE, RoundingMode.HALF_UP);
        }
        if (leftTokens.isEmpty() || rightTokens.isEmpty()) {
            return BigDecimal.ZERO.setScale(VALUE_SCALE, RoundingMode.HALF_UP);
        }
        var intersection = leftTokens.stream().filter(rightTokens::contains).count();
        var denominator = Math.max(leftTokens.size(), rightTokens.size());
        return BigDecimal.valueOf((double) intersection / denominator)
                .setScale(VALUE_SCALE, RoundingMode.HALF_UP);
    }
}
