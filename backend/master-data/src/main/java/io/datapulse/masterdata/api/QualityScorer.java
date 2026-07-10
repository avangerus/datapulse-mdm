package io.datapulse.masterdata.api;

import io.datapulse.controlplane.api.EntityModel;
import java.math.BigDecimal;
import java.math.RoundingMode;

public final class QualityScorer {

    private static final BigDecimal COMPLETENESS_WEIGHT = new BigDecimal("0.6");
    private static final BigDecimal CONFIDENCE_WEIGHT = new BigDecimal("0.4");
    private static final int SCALE = 4;

    private QualityScorer() {
    }

    public static BigDecimal score(EntityModel model, GoldenRecordDraft draft) {
        var required = model.attributes().stream().filter(EntityModel.AttributeDef::required).toList();
        BigDecimal completeness;
        if (required.isEmpty()) {
            completeness = BigDecimal.ONE;
        } else {
            var present = required.stream().filter(attribute -> draft.payload().get(attribute.name()) != null).count();
            completeness = BigDecimal.valueOf(present)
                    .divide(BigDecimal.valueOf(required.size()), SCALE, RoundingMode.HALF_UP);
        }
        var provenance = draft.provenance().values();
        var confidenceSum = provenance.stream()
                .map(GoldenAttribute::confidence)
                .reduce(BigDecimal.ZERO, BigDecimal::add);
        var averageConfidence = confidenceSum.divide(BigDecimal.valueOf(provenance.size()), SCALE, RoundingMode.HALF_UP);
        return completeness.multiply(COMPLETENESS_WEIGHT)
                .add(averageConfidence.multiply(CONFIDENCE_WEIGHT))
                .setScale(SCALE, RoundingMode.HALF_UP);
    }
}
