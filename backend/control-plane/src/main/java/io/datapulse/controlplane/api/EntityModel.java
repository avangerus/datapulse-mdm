package io.datapulse.controlplane.api;

import io.datapulse.controlplane.internal.EntityModelParser;
import java.math.BigDecimal;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

public record EntityModel(
        String domain,
        String entityType,
        long version,
        List<AttributeDef> attributes,
        MatchingConfig matching,
        Map<String, RuleRef> survivorship,
        LifecycleConfig lifecycle,
        List<QualityRule> quality,
        Map<String, ApprovalPolicy> approvalPolicies,
        Presentation presentation
) {
    public EntityModel {
        requireText(domain, "domain");
        requireText(entityType, "entityType");
        if (version < 1) throw new IllegalArgumentException("version starts at one");
        attributes = List.copyOf(attributes);
        if (attributes.isEmpty()) throw new IllegalArgumentException("attributes are required");
        Objects.requireNonNull(matching, "matching");
        survivorship = Map.copyOf(survivorship);
        if (survivorship.isEmpty()) throw new IllegalArgumentException("survivorship rules are required");
        Objects.requireNonNull(lifecycle, "lifecycle");
        quality = List.copyOf(quality);
        approvalPolicies = Map.copyOf(approvalPolicies);
        // presentation is optional: a legacy model published before this contract has none
        // and receives a generic, non-guessing fallback in the read path.
    }

    public ApprovalPolicy approvalPolicy(String policyId) {
        var policy = approvalPolicies.get(policyId);
        if (policy == null) {
            throw new IllegalArgumentException("Approval policy is not declared: " + policyId);
        }
        return policy;
    }

    public static EntityModel parse(Map<String, Object> definition) {
        return EntityModelParser.parse(definition);
    }

    public AttributeDef attribute(String name) {
        return attributes.stream()
                .filter(candidate -> candidate.name().equals(name))
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException("Unknown attribute: " + name));
    }

    public boolean hasAttribute(String name) {
        return attributes.stream().anyMatch(candidate -> candidate.name().equals(name));
    }

    public record AttributeDef(
            String name,
            AttributeType type,
            boolean required,
            Classification classification,
            boolean deprecated,
            boolean searchable,
            String label,
            List<String> semanticTags,
            String linkTarget,
            String linkRole,
            String archivePolicy
    ) {
        public AttributeDef {
            requireText(name, "attribute name");
            Objects.requireNonNull(type, "attribute type");
            Objects.requireNonNull(classification, "classification");
            semanticTags = List.copyOf(semanticTags);
            // label is optional human-readable text; when present it must be plain text (no markup).
            // Link semantics are additive (W7): only a LINK attribute may declare a target type or
            // a role (e.g. "parent" for the canonical hierarchy). Legacy links stay valid with nulls.
            if ((linkTarget != null || linkRole != null) && type != AttributeType.LINK) {
                throw new IllegalArgumentException("linkTarget/linkRole are only valid on a link attribute: " + name);
            }
            if (linkTarget != null && linkTarget.isBlank()) {
                throw new IllegalArgumentException("linkTarget must not be blank: " + name);
            }
            if (linkRole != null && linkRole.isBlank()) {
                throw new IllegalArgumentException("linkRole must not be blank: " + name);
            }
            if (archivePolicy != null && !"restrict".equals(archivePolicy) && !"flag".equals(archivePolicy)) {
                throw new IllegalArgumentException("archivePolicy must be restrict or flag: " + name);
            }
            if (archivePolicy != null && type != AttributeType.LINK) {
                throw new IllegalArgumentException("archivePolicy is only valid on a link attribute: " + name);
            }
        }

        /** The human-readable label, falling back to the technical name when none is declared. */
        public String displayLabel() {
            return label == null || label.isBlank() ? name : label;
        }
    }

    /**
     * Published, human-readable presentation semantics for the entity model. Frozen public
     * contract: consumers of a published model render domain/singular/plural labels, a title
     * attribute, and an ordered list projection from here rather than guessing from payload keys.
     */
    public record Presentation(
            String domainLabel,
            String singularLabel,
            String pluralLabel,
            String titleAttribute,
            List<String> listAttributes
    ) {
        public Presentation {
            requireText(domainLabel, "presentation.domainLabel");
            requireText(singularLabel, "presentation.singularLabel");
            requireText(pluralLabel, "presentation.pluralLabel");
            requireText(titleAttribute, "presentation.titleAttribute");
            listAttributes = List.copyOf(listAttributes);
            if (listAttributes.isEmpty()) {
                throw new IllegalArgumentException("presentation.listAttributes are required");
            }
        }
    }

    /**
     * Canonical structural classes of the {@code datapulse.io/v2} model contract (five classes
     * plus the read-only inherited {@code COMPOSITE} that losslessly carries legacy v1
     * {@code object}/{@code collection} values; it cannot be created in a new v2 model).
     */
    public enum AttributeType {
        TEXT, NUMBER, DATE, FLAG, LINK, COMPOSITE
    }

    public enum Classification {
        PUBLIC, INTERNAL, CONFIDENTIAL, RESTRICTED
    }

    public record RuleRef(String id, long ruleVersion, String kind, BigDecimal weight) {
        public RuleRef {
            requireText(id, "rule id");
            if (ruleVersion < 1) throw new IllegalArgumentException("rule version starts at one");
            requireText(kind, "rule kind");
            Objects.requireNonNull(weight, "weight");
        }
    }

    public record MatchingConfig(
            List<List<String>> blockingKeys,
            List<RuleRef> features,
            Decision decision,
            int maxClusterSize,
            boolean disabled
    ) {
        public MatchingConfig {
            blockingKeys = blockingKeys.stream().map(List::copyOf).toList();
            features = List.copyOf(features);
            Objects.requireNonNull(decision, "decision");
            if (maxClusterSize < 2) throw new IllegalArgumentException("maxClusterSize must allow at least a pair");
            // W7 (codelist template): a disabled matching config legitimately has no blocking keys.
            // Every non-disabled config keeps the Core invariant that at least one blocking key exists.
            if (!disabled && blockingKeys.isEmpty()) {
                throw new IllegalArgumentException("blockingKeys are required unless matching is disabled");
            }
        }
    }

    public record QualityRule(
            String id,
            Severity severity,
            String kind,
            List<String> attributes,
            String pattern,
            String message
    ) {
        public QualityRule {
            requireText(id, "quality rule id");
            Objects.requireNonNull(severity, "severity");
            requireText(kind, "quality rule kind");
            attributes = List.copyOf(attributes);
            if (attributes.isEmpty() && !"membershipTypeConsistent".equals(kind)) {
                throw new IllegalArgumentException("quality rule must reference attributes: " + id);
            }
        }

        public boolean blocking() {
            return severity == Severity.ERROR || severity == Severity.CRITICAL;
        }
    }

    public enum Severity {
        INFO, WARNING, ERROR, CRITICAL
    }

    public record ApprovalPolicy(List<String> requiredRoles, int minApprovals) {
        public ApprovalPolicy {
            requiredRoles = List.copyOf(requiredRoles);
            if (minApprovals < 1) throw new IllegalArgumentException("minApprovals starts at one");
        }
    }

    public record Decision(BigDecimal autoMatchAt, BigDecimal reviewAt, Set<String> conflictFeatures) {
        public Decision {
            Objects.requireNonNull(autoMatchAt, "autoMatchAt");
            Objects.requireNonNull(reviewAt, "reviewAt");
            if (autoMatchAt.compareTo(reviewAt) <= 0) {
                throw new IllegalArgumentException("autoMatchAt must exceed reviewAt");
            }
            conflictFeatures = Set.copyOf(conflictFeatures);
        }
    }

    public record LifecycleConfig(String initialState, Set<String> states, List<TransitionDef> transitions) {
        public LifecycleConfig {
            requireText(initialState, "initialState");
            states = Set.copyOf(states);
            if (states.size() < 2) throw new IllegalArgumentException("at least two lifecycle states are required");
            if (!states.contains(initialState)) throw new IllegalArgumentException("initialState must be a declared state");
            transitions = List.copyOf(transitions);
            if (transitions.isEmpty()) throw new IllegalArgumentException("transitions are required");
            for (var transition : transitions) {
                if (!states.contains(transition.from()) || !states.contains(transition.to())) {
                    throw new IllegalArgumentException("transition states must be declared: " + transition.event());
                }
            }
        }
    }

    public record TransitionDef(String event, String from, String to, List<String> guards, String approvalPolicy) {
        public TransitionDef {
            requireText(event, "event");
            requireText(from, "from");
            requireText(to, "to");
            if (from.equals(to)) throw new IllegalArgumentException("transition must change state: " + event);
            guards = List.copyOf(guards);
            if (guards.isEmpty()) throw new IllegalArgumentException("guards are required: " + event);
            requireText(approvalPolicy, "approvalPolicy");
        }
    }

    private static void requireText(String value, String name) {
        if (value == null || value.isBlank()) throw new IllegalArgumentException(name + " is required");
    }
}
