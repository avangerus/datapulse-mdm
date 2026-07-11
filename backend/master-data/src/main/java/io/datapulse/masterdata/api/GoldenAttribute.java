package io.datapulse.masterdata.api;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.Objects;
import java.util.UUID;

public record GoldenAttribute(
        String attributePath,
        Object selectedValue,
        UUID sourceRecordVersionId,
        String selectionRuleId,
        String functionVersion,
        BigDecimal confidence,
        boolean manualOverride,
        UUID overrideId,
        Instant selectedAt
) {
    public GoldenAttribute {
        if (attributePath == null || !attributePath.startsWith("/")) throw new IllegalArgumentException("JSON pointer attributePath required");
        Objects.requireNonNull(selectedValue, "selectedValue");
        Objects.requireNonNull(sourceRecordVersionId, "sourceRecordVersionId");
        if (selectionRuleId == null || selectionRuleId.isBlank()) throw new IllegalArgumentException("selectionRuleId is required");
        if (confidence == null || confidence.signum() < 0 || confidence.compareTo(BigDecimal.ONE) > 0) throw new IllegalArgumentException("confidence must be 0..1");
        if (manualOverride && overrideId == null) throw new IllegalArgumentException("overrideId is required when manualOverride is true");
        if (!manualOverride && overrideId != null) throw new IllegalArgumentException("overrideId must be null when manualOverride is false");
        Objects.requireNonNull(selectedAt, "selectedAt");
    }
}

