package io.datapulse.masterdata.api;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.NonEmptyList;
import io.datapulse.masterdata.internal.StrategyOutcome;
import io.datapulse.masterdata.internal.SurvivorshipStrategies;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Objects;

public final class SurvivorshipEngine {

    private static final String MANUAL_RULE_ID = "manual-override";

    private SurvivorshipEngine() {
    }

    public static GoldenRecordDraft assemble(
            EntityModel model,
            EntityId masterEntityId,
            long schemaVersion,
            List<MemberFact> members,
            List<ManualOverride> overrides,
            Instant now
    ) {
        Objects.requireNonNull(now, "now");
        if (members.isEmpty()) throw new IllegalArgumentException("At least one member fact is required");
        var payload = new LinkedHashMap<String, Object>();
        var provenance = new ArrayList<GoldenAttribute>();
        for (var attribute : model.attributes()) {
            var name = attribute.name();
            var path = "/" + name;
            var override = overrides.stream().filter(candidate -> candidate.attributePath().equals(path)).findFirst();
            if (override.isPresent()) {
                var anchor = SurvivorshipStrategies.mostRecentHolder(members, name)
                        .orElse(members.getFirst());
                payload.put(name, override.get().value());
                provenance.add(new GoldenAttribute(
                        path,
                        override.get().value(),
                        anchor.sourceRecordVersionId(),
                        MANUAL_RULE_ID,
                        "1",
                        java.math.BigDecimal.ONE,
                        true,
                        override.get().overrideId(),
                        now
                ));
                continue;
            }
            var rule = model.survivorship().get(name);
            var outcome = rule == null
                    ? SurvivorshipStrategies.apply("mostRecent", "default-most-recent", members, name)
                    : SurvivorshipStrategies.apply(rule.kind(), rule.id(), members, name);
            if (outcome.isEmpty()) continue;
            StrategyOutcome winner = outcome.get();
            payload.put(name, winner.value());
            provenance.add(new GoldenAttribute(
                    path,
                    winner.value(),
                    winner.holder().sourceRecordVersionId(),
                    winner.ruleId(),
                    winner.ruleVersion(),
                    winner.confidence(),
                    false,
                    null,
                    now
            ));
        }
        if (provenance.isEmpty()) {
            throw new IllegalArgumentException("No declared attribute has a value in any member fact");
        }
        return new GoldenRecordDraft(masterEntityId, schemaVersion, payload, NonEmptyList.copyOf(provenance));
    }
}
