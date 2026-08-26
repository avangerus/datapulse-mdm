package io.datapulse.controlplane.api;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

public final class ModelValidation {

    private ModelValidation() {
    }

    public record Issue(String path, String message) {
        public Issue {
            Objects.requireNonNull(path, "path");
            Objects.requireNonNull(message, "message");
        }
    }

    public static List<Issue> validate(Map<String, Object> definition) {
        var issues = new ArrayList<Issue>();
        EntityModel model;
        try {
            model = EntityModel.parse(definition);
        } catch (ModelFormatException exception) {
            issues.add(new Issue(exception.path(), exception.getMessage()));
            return List.copyOf(issues);
        }
        checkAttributeUniqueness(model, issues);
        checkSemanticTags(model, issues);
        checkLinkAttributes(model, issues);
        checkMatchingCoverage(model, issues);
        checkBlockingKeys(model, issues);
        checkFeatureBinding(model, issues);
        checkConflictFeatures(model, issues);
        checkSurvivorship(model, issues);
        checkLifecycle(model, issues);
        checkApprovalPolicies(model, issues);
        checkPresentation(model, issues);
        return List.copyOf(issues);
    }

    // Attribute classes that can stand in as a human-readable record title. A title must render as a
    // single scalar token; flags, links and the inherited composite class are rejected.
    private static final Set<EntityModel.AttributeType> TITLE_TYPES = Set.of(
            EntityModel.AttributeType.TEXT,
            EntityModel.AttributeType.NUMBER,
            EntityModel.AttributeType.DATE
    );

    private static void checkPresentation(EntityModel model, List<Issue> issues) {
        var presentation = model.presentation();
        if (presentation == null) {
            return; // a legacy model without presentation is valid and gets a generic fallback
        }
        var titleAttribute = presentation.titleAttribute();
        if (!model.hasAttribute(titleAttribute)) {
            issues.add(new Issue("/presentation/titleAttribute", "unknown attribute: " + titleAttribute));
        } else if (!TITLE_TYPES.contains(model.attribute(titleAttribute).type())) {
            issues.add(new Issue("/presentation/titleAttribute",
                    "title attribute must be a displayable scalar (text, number, date): " + titleAttribute));
        }
        var seen = new HashSet<String>();
        for (var name : presentation.listAttributes()) {
            if (!model.hasAttribute(name)) {
                issues.add(new Issue("/presentation/listAttributes", "unknown attribute: " + name));
            }
            if (!seen.add(name)) {
                issues.add(new Issue("/presentation/listAttributes", "duplicate attribute: " + name));
            }
        }
    }

    public static String featureAttribute(EntityModel model, String featureId) {
        String best = null;
        for (var attribute : model.attributes()) {
            var name = attribute.name();
            if (featureId.startsWith(name) && (best == null || name.length() > best.length())) {
                best = name;
            }
        }
        return best;
    }

    private static void checkAttributeUniqueness(EntityModel model, List<Issue> issues) {
        var seen = new ArrayList<String>();
        for (var attribute : model.attributes()) {
            if (seen.contains(attribute.name())) {
                issues.add(new Issue("/attributes", "duplicate attribute: " + attribute.name()));
            }
            seen.add(attribute.name());
        }
    }

    private static void checkSemanticTags(EntityModel model, List<Issue> issues) {
        for (var attribute : model.attributes()) {
            for (var tag : attribute.semanticTags()) {
                if (!SemanticTagDefaults.isKnown(tag)) {
                    issues.add(new Issue("/attributes",
                            "unknown semantic tag '" + tag + "' on attribute " + attribute.name()));
                }
            }
        }
    }

    /**
     * W7 link semantics: linkTarget/linkRole are additive and only valid on link attributes; the
     * canonical hierarchy is a single self-referencing link with role "parent" per entity type.
     */
    private static void checkLinkAttributes(EntityModel model, List<Issue> issues) {
        var parentAttributes = new ArrayList<String>();
        for (var attribute : model.attributes()) {
            if (attribute.linkTarget() != null || attribute.linkRole() != null) {
                if (attribute.type() != EntityModel.AttributeType.LINK) {
                    issues.add(new Issue("/attributes",
                            "linkTarget/linkRole on non-link attribute: " + attribute.name()));
                }
            }
            if ("parent".equals(attribute.linkRole())) {
                parentAttributes.add(attribute.name());
                if (!model.entityType().equals(attribute.linkTarget())) {
                    issues.add(new Issue("/attributes",
                            "parent role requires linkTarget to be the model's own entityType: " + attribute.name()));
                }
            }
        }
        if (parentAttributes.size() > 1) {
            issues.add(new Issue("/attributes",
                    "only one parent hierarchy attribute is allowed per entity type: " + parentAttributes));
        }
    }

    private static void checkMatchingCoverage(EntityModel model, List<Issue> issues) {
        if (model.matching().disabled()) return;
        if (!model.matching().features().isEmpty()) return;
        var taggedForMatching = model.attributes().stream()
                .flatMap(attribute -> attribute.semanticTags().stream())
                .anyMatch(tag -> SemanticTagDefaults.matchingKindFor(tag).isPresent());
        if (!taggedForMatching) {
            issues.add(new Issue("/matching/features",
                    "at least one matching feature is required, or a semantic tag that provides matching defaults"));
        }
    }

    private static void checkBlockingKeys(EntityModel model, List<Issue> issues) {
        if (model.matching().disabled()) {
            if (!model.matching().blockingKeys().isEmpty()) {
                issues.add(new Issue("/matching/blockingKeys",
                        "blockingKeys must be empty when matching is disabled"));
            }
            return;
        }
        for (var block : model.matching().blockingKeys()) {
            for (var field : block) {
                if (!model.hasAttribute(field)) {
                    issues.add(new Issue("/matching/blockingKeys", "unknown attribute: " + field));
                }
            }
        }
    }

    private static void checkFeatureBinding(EntityModel model, List<Issue> issues) {
        if (model.matching().disabled()) {
            if (!model.matching().features().isEmpty()) {
                issues.add(new Issue("/matching/features",
                        "features must be empty when matching is disabled"));
            }
            return;
        }
        for (var feature : model.matching().features()) {
            if (featureAttribute(model, feature.id()) == null) {
                issues.add(new Issue("/matching/features", "feature is not bound to a declared attribute by name prefix: " + feature.id()));
            }
        }
    }

    private static void checkConflictFeatures(EntityModel model, List<Issue> issues) {
        if (model.matching().disabled()) {
            if (!model.matching().decision().conflictFeatures().isEmpty()) {
                issues.add(new Issue("/matching/decision/conflictFeatures",
                        "conflictFeatures must be empty when matching is disabled"));
            }
            return;
        }
        var featureIds = model.matching().features().stream().map(EntityModel.RuleRef::id).toList();
        for (var conflictFeature : model.matching().decision().conflictFeatures()) {
            if (!featureIds.contains(conflictFeature)) {
                issues.add(new Issue("/matching/decision/conflictFeatures", "unknown feature: " + conflictFeature));
            }
        }
    }

    private static void checkSurvivorship(EntityModel model, List<Issue> issues) {
        for (var attributeName : model.survivorship().keySet()) {
            if (!model.hasAttribute(attributeName)) {
                issues.add(new Issue("/survivorship", "unknown attribute: " + attributeName));
            }
        }
    }

    private static void checkApprovalPolicies(EntityModel model, List<Issue> issues) {
        var declared = model.approvalPolicies().keySet();
        for (var transition : model.lifecycle().transitions()) {
            if (!declared.contains(transition.approvalPolicy())) {
                issues.add(new Issue("/lifecycle/transitions",
                        "transition '" + transition.event() + "' references undeclared approval policy: " + transition.approvalPolicy()));
            }
        }
    }

    private static void checkLifecycle(EntityModel model, List<Issue> issues) {
        var reachable = new ArrayList<String>();
        reachable.add(model.lifecycle().initialState());
        var changed = true;
        while (changed) {
            changed = false;
            for (var transition : model.lifecycle().transitions()) {
                if (reachable.contains(transition.from()) && !reachable.contains(transition.to())) {
                    reachable.add(transition.to());
                    changed = true;
                }
            }
        }
        for (var state : model.lifecycle().states()) {
            if (!reachable.contains(state)) {
                issues.add(new Issue("/lifecycle/states", "state is unreachable from initialState: " + state));
            }
        }
    }
}
