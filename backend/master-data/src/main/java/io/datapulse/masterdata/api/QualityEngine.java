package io.datapulse.masterdata.api;

import io.datapulse.controlplane.api.EntityModel;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;

public final class QualityEngine {

    private QualityEngine() {
    }

    public record Issue(String ruleId, String attributePath, String severity, String message, Object actualValue) {
        public Issue {
            Objects.requireNonNull(ruleId, "ruleId");
            Objects.requireNonNull(severity, "severity");
            Objects.requireNonNull(message, "message");
        }
    }

    public record ClusterFacts(List<Map<String, Object>> memberPayloads, boolean membershipTypesConsistent) {
        public ClusterFacts {
            memberPayloads = memberPayloads.stream().map(Map::copyOf).toList();
        }
    }

    public static List<Issue> evaluate(EntityModel model, Map<String, Object> payload, ClusterFacts cluster) {
        var issues = new ArrayList<Issue>();
        for (var rule : model.quality()) {
            switch (rule.kind()) {
                case "required" -> evaluateRequired(rule, payload, issues);
                case "pattern" -> evaluatePattern(rule, payload, issues);
                case "requiredTogether" -> evaluateRequiredTogether(rule, payload, issues);
                case "uniqueInCluster" -> evaluateUniqueInCluster(rule, cluster, issues);
                case "membershipTypeConsistent" -> evaluateMembershipTypes(rule, cluster, issues);
                default -> throw new IllegalArgumentException("Unsupported quality rule kind: " + rule.kind());
            }
        }
        return List.copyOf(issues);
    }

    public static boolean hasBlockingIssues(EntityModel model, List<Issue> issues) {
        var blockingRules = new HashSet<String>();
        for (var rule : model.quality()) {
            if (rule.blocking()) blockingRules.add(rule.id());
        }
        return issues.stream().anyMatch(issue -> blockingRules.contains(issue.ruleId()));
    }

    private static void evaluateRequired(EntityModel.QualityRule rule, Map<String, Object> payload, List<Issue> issues) {
        for (var attribute : rule.attributes()) {
            var value = payload.get(attribute);
            if (value == null || (value instanceof String text && text.isBlank())) {
                issues.add(issue(rule, "/" + attribute, "attribute is required", null));
            }
        }
    }

    private static void evaluatePattern(EntityModel.QualityRule rule, Map<String, Object> payload, List<Issue> issues) {
        if (rule.pattern() == null) throw new IllegalArgumentException("pattern rule requires a pattern: " + rule.id());
        for (var attribute : rule.attributes()) {
            var value = payload.get(attribute);
            if (value == null) continue;
            var text = String.valueOf(value);
            if (!text.matches(rule.pattern())) {
                issues.add(issue(rule, "/" + attribute, "value does not match " + rule.pattern(), value));
            }
        }
    }

    private static void evaluateRequiredTogether(EntityModel.QualityRule rule, Map<String, Object> payload, List<Issue> issues) {
        var present = rule.attributes().stream().filter(attribute -> payload.get(attribute) != null).count();
        if (present > 0 && present < rule.attributes().size()) {
            for (var attribute : rule.attributes()) {
                if (payload.get(attribute) == null) {
                    issues.add(issue(rule, "/" + attribute, "attributes must be provided together: " + String.join(", ", rule.attributes()), null));
                }
            }
        }
    }

    private static void evaluateUniqueInCluster(EntityModel.QualityRule rule, ClusterFacts cluster, List<Issue> issues) {
        for (var attribute : rule.attributes()) {
            var distinct = new HashSet<String>();
            for (var member : cluster.memberPayloads()) {
                var value = member.get(attribute);
                if (value != null) distinct.add(String.valueOf(value));
            }
            if (distinct.size() > 1) {
                issues.add(issue(rule, "/" + attribute, "cluster members disagree on a unique attribute", List.copyOf(distinct)));
            }
        }
    }

    private static void evaluateMembershipTypes(EntityModel.QualityRule rule, ClusterFacts cluster, List<Issue> issues) {
        if (!cluster.membershipTypesConsistent()) {
            issues.add(issue(rule, null, "cluster members have inconsistent entity types", null));
        }
    }

    private static Issue issue(EntityModel.QualityRule rule, String attributePath, String fallbackMessage, Object actualValue) {
        var message = rule.message() == null || rule.message().isBlank() ? fallbackMessage : rule.message();
        return new Issue(rule.id(), attributePath, rule.severity().name().toLowerCase(Locale.ROOT), message, actualValue);
    }
}
