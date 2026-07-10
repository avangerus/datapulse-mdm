package io.datapulse.masterdata.internal;

import io.datapulse.kernel.CanonicalJson;
import io.datapulse.masterdata.api.MemberFact;
import java.math.BigDecimal;
import java.util.Comparator;
import java.util.List;
import java.util.Optional;

public final class SurvivorshipStrategies {

    private static final String RULE_VERSION = "1";

    private SurvivorshipStrategies() {
    }

    public static Optional<StrategyOutcome> apply(String kind, String ruleId, List<MemberFact> members, String attribute) {
        var holders = members.stream().filter(member -> member.normalizedPayload().get(attribute) != null).toList();
        if (holders.isEmpty()) return Optional.empty();
        return switch (kind) {
            case "sourcePriority" -> holders.stream()
                    .min(Comparator.comparingInt(MemberFact::sourceRank)
                            .thenComparing(Comparator.comparing(MemberFact::receivedAt).reversed()))
                    .map(winner -> outcome(winner, attribute, ruleId, new BigDecimal("0.90")));
            case "mostRecent" -> holders.stream()
                    .max(Comparator.comparing(MemberFact::receivedAt))
                    .map(winner -> outcome(winner, attribute, ruleId, new BigDecimal("0.80")));
            case "mostRecentVerified" -> holders.stream()
                    .filter(MemberFact::verified)
                    .max(Comparator.comparing(MemberFact::receivedAt))
                    .map(winner -> outcome(winner, attribute, ruleId, new BigDecimal("0.85")))
                    .or(() -> holders.stream()
                            .max(Comparator.comparing(MemberFact::receivedAt))
                            .map(winner -> outcome(winner, attribute, ruleId, new BigDecimal("0.60"))));
            case "mostComplete" -> holders.stream()
                    .max(Comparator.comparingInt(member -> completeness(member.normalizedPayload().get(attribute))))
                    .map(winner -> outcome(winner, attribute, ruleId, new BigDecimal("0.70")));
            default -> throw new IllegalArgumentException("Unsupported survivorship kind: " + kind);
        };
    }

    public static Optional<MemberFact> mostRecentHolder(List<MemberFact> members, String attribute) {
        return members.stream()
                .filter(member -> member.normalizedPayload().get(attribute) != null)
                .max(Comparator.comparing(MemberFact::receivedAt));
    }

    private static StrategyOutcome outcome(MemberFact winner, String attribute, String ruleId, BigDecimal confidence) {
        return new StrategyOutcome(winner.normalizedPayload().get(attribute), winner, ruleId, RULE_VERSION, confidence);
    }

    private static int completeness(Object value) {
        return CanonicalJson.write(value).length();
    }
}
