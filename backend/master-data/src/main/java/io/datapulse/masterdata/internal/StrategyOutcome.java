package io.datapulse.masterdata.internal;

import io.datapulse.masterdata.api.MemberFact;
import java.math.BigDecimal;
import java.util.Objects;

public record StrategyOutcome(
        Object value,
        MemberFact holder,
        String ruleId,
        String ruleVersion,
        BigDecimal confidence
) {
    public StrategyOutcome {
        Objects.requireNonNull(value, "value");
        Objects.requireNonNull(holder, "holder");
        Objects.requireNonNull(ruleId, "ruleId");
        Objects.requireNonNull(ruleVersion, "ruleVersion");
        Objects.requireNonNull(confidence, "confidence");
    }
}
