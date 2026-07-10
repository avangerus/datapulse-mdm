package io.datapulse.identity.api;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.controlplane.api.ModelValidation;
import io.datapulse.kernel.EntityId;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

public final class ClusterValidator {

    private ClusterValidator() {
    }

    public record Link(EntityId first, EntityId second) {
        public Link {
            Objects.requireNonNull(first, "first");
            Objects.requireNonNull(second, "second");
            if (first.value().compareTo(second.value()) > 0) {
                var swap = first;
                first = second;
                second = swap;
            }
        }
    }

    public record ClusterState(
            Set<EntityId> members,
            List<Map<String, Object>> memberPayloads,
            Set<Link> cannotLinks,
            int maxSize
    ) {
        public ClusterState {
            members = Set.copyOf(members);
            memberPayloads = memberPayloads.stream().map(Map::copyOf).toList();
            cannotLinks = Set.copyOf(cannotLinks);
            if (maxSize < 2) throw new IllegalArgumentException("maxSize must allow at least a pair");
        }
    }

    public static MatchDecision validate(EntityModel model, MatchDecision decision, Candidate candidate, ClusterState cluster) {
        if (!(decision instanceof MatchDecision.AutoMatch autoMatch)) {
            return decision;
        }
        for (var member : cluster.members()) {
            if (cluster.cannotLinks().contains(new Link(candidate.recordId(), member))) {
                return new MatchDecision.CannotLink(autoMatch.left(), autoMatch.right(), autoMatch.explanations());
            }
        }
        if (cluster.members().size() + 1 > cluster.maxSize()) {
            return new MatchDecision.ReviewRequired(autoMatch.left(), autoMatch.right(), autoMatch.explanations());
        }
        for (var conflictFeature : model.matching().decision().conflictFeatures()) {
            var attribute = ModelValidation.featureAttribute(model, conflictFeature);
            if (attribute == null) continue;
            var candidateValue = candidate.textValue(attribute);
            if (candidateValue == null) continue;
            for (var memberPayload : cluster.memberPayloads()) {
                var memberValue = memberPayload.get(attribute);
                if (memberValue != null && !candidateValue.equals(String.valueOf(memberValue))) {
                    return new MatchDecision.Conflict(autoMatch.left(), autoMatch.right(), autoMatch.explanations());
                }
            }
        }
        return decision;
    }
}
