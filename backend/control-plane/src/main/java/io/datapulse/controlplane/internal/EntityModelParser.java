package io.datapulse.controlplane.internal;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.controlplane.api.ModelFormatException;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;

public final class EntityModelParser {

    private static final String API_VERSION = "datapulse.io/v1";

    private EntityModelParser() {
    }

    public static EntityModel parse(Map<String, Object> definition) {
        if (!API_VERSION.equals(definition.get("apiVersion"))) {
            throw new ModelFormatException("/apiVersion", "expected " + API_VERSION);
        }
        var attributes = parseAttributes(list(definition, "attributes"));
        var matching = parseMatching(object(definition, "matching"));
        var survivorship = parseSurvivorship(object(definition, "survivorship"));
        var lifecycle = parseLifecycle(object(definition, "lifecycle"));
        var quality = parseQuality(definition.get("quality"));
        var approvalPolicies = parseApprovalPolicies(definition.get("approvalPolicies"));
        var presentation = parsePresentation(definition.get("presentation"));
        try {
            return new EntityModel(
                    text(definition, "domain"),
                    text(definition, "entityType"),
                    integer(definition, "version"),
                    attributes,
                    matching,
                    survivorship,
                    lifecycle,
                    quality,
                    approvalPolicies,
                    presentation
            );
        } catch (IllegalArgumentException exception) {
            throw new ModelFormatException("/", exception.getMessage());
        }
    }

    private static EntityModel.Presentation parsePresentation(Object section) {
        if (section == null) return null;
        var presentation = asObject(section, "/presentation");
        var listAttributes = new ArrayList<String>();
        for (var name : asList(required(presentation, "listAttributes"), "/presentation/listAttributes")) {
            listAttributes.add(asText(name, "/presentation/listAttributes"));
        }
        try {
            return new EntityModel.Presentation(
                    label(presentation, "domainLabel", "/presentation/domainLabel"),
                    label(presentation, "singularLabel", "/presentation/singularLabel"),
                    label(presentation, "pluralLabel", "/presentation/pluralLabel"),
                    asText(required(presentation, "titleAttribute"), "/presentation/titleAttribute"),
                    listAttributes
            );
        } catch (IllegalArgumentException exception) {
            throw new ModelFormatException("/presentation", exception.getMessage());
        }
    }

    private static Map<String, EntityModel.ApprovalPolicy> parseApprovalPolicies(Object section) {
        if (section == null) return Map.of();
        var policies = new LinkedHashMap<String, EntityModel.ApprovalPolicy>();
        for (var entry : asObject(section, "/approvalPolicies").entrySet()) {
            var policy = asObject(entry.getValue(), "/approvalPolicies/" + entry.getKey());
            var roles = new ArrayList<String>();
            for (var role : asList(required(policy, "requiredRoles"), "/approvalPolicies/" + entry.getKey())) {
                roles.add(asText(role, "/approvalPolicies/" + entry.getKey()));
            }
            try {
                policies.put(entry.getKey(), new EntityModel.ApprovalPolicy(
                        roles,
                        policy.containsKey("minApprovals") ? (int) integer(policy, "minApprovals") : 1
                ));
            } catch (IllegalArgumentException exception) {
                throw new ModelFormatException("/approvalPolicies/" + entry.getKey(), exception.getMessage());
            }
        }
        return policies;
    }

    private static List<EntityModel.QualityRule> parseQuality(Object section) {
        if (section == null) return List.of();
        var rules = new ArrayList<EntityModel.QualityRule>();
        for (var item : asList(section, "/quality")) {
            var rule = asObject(item, "/quality");
            var attributes = new ArrayList<String>();
            if (rule.get("attribute") != null) attributes.add(asText(rule.get("attribute"), "/quality/attribute"));
            for (var name : asList(rule.getOrDefault("attributes", List.of()), "/quality/attributes")) {
                attributes.add(asText(name, "/quality/attributes"));
            }
            try {
                rules.add(new EntityModel.QualityRule(
                        text(rule, "id"),
                        enumValue(EntityModel.Severity.class, text(rule, "severity"), "/quality/severity"),
                        text(rule, "kind"),
                        attributes,
                        rule.get("pattern") == null ? null : asText(rule.get("pattern"), "/quality/pattern"),
                        rule.get("message") == null ? null : asText(rule.get("message"), "/quality/message")
                ));
            } catch (IllegalArgumentException exception) {
                throw new ModelFormatException("/quality", exception.getMessage());
            }
        }
        return rules;
    }

    private static List<EntityModel.AttributeDef> parseAttributes(List<Object> items) {
        var attributes = new ArrayList<EntityModel.AttributeDef>(items.size());
        for (var item : items) {
            var attribute = asObject(item, "/attributes");
            attributes.add(new EntityModel.AttributeDef(
                    text(attribute, "name"),
                    enumValue(EntityModel.AttributeType.class, text(attribute, "type"), "/attributes/type"),
                    bool(attribute, "required", false),
                    enumValue(EntityModel.Classification.class, text(attribute, "classification"), "/attributes/classification"),
                    bool(attribute, "deprecated", false),
                    bool(attribute, "searchable", false),
                    attribute.get("label") == null ? null : label(attribute, "label", "/attributes/label")
            ));
        }
        return attributes;
    }

    private static EntityModel.MatchingConfig parseMatching(Map<String, Object> matching) {
        var blockingKeys = new ArrayList<List<String>>();
        for (var block : list(matching, "blockingKeys")) {
            var fields = new ArrayList<String>();
            for (var field : asList(block, "/matching/blockingKeys")) {
                fields.add(asText(field, "/matching/blockingKeys"));
            }
            blockingKeys.add(fields);
        }
        var features = new ArrayList<EntityModel.RuleRef>();
        for (var feature : list(matching, "features")) {
            features.add(parseRule(asObject(feature, "/matching/features"), "/matching/features"));
        }
        var decision = object(matching, "decision");
        var conflictFeatures = new LinkedHashSet<String>();
        for (var feature : list(decision, "conflictFeatures")) {
            conflictFeatures.add(asText(feature, "/matching/decision/conflictFeatures"));
        }
        try {
            return new EntityModel.MatchingConfig(
                    blockingKeys,
                    features,
                    new EntityModel.Decision(
                            decimal(decision, "autoMatchAt"),
                            decimal(decision, "reviewAt"),
                            conflictFeatures
                    ),
                    matching.containsKey("maxClusterSize") ? (int) integer(matching, "maxClusterSize") : 25
            );
        } catch (IllegalArgumentException exception) {
            throw new ModelFormatException("/matching", exception.getMessage());
        }
    }

    private static Map<String, EntityModel.RuleRef> parseSurvivorship(Map<String, Object> survivorship) {
        var rules = new LinkedHashMap<String, EntityModel.RuleRef>();
        for (var entry : survivorship.entrySet()) {
            rules.put(entry.getKey(), parseRule(asObject(entry.getValue(), "/survivorship/" + entry.getKey()), "/survivorship/" + entry.getKey()));
        }
        return rules;
    }

    private static EntityModel.RuleRef parseRule(Map<String, Object> rule, String path) {
        try {
            return new EntityModel.RuleRef(
                    text(rule, "id"),
                    integer(rule, "version"),
                    text(rule, "kind"),
                    rule.containsKey("weight") ? decimal(rule, "weight") : BigDecimal.ZERO
            );
        } catch (IllegalArgumentException exception) {
            throw new ModelFormatException(path, exception.getMessage());
        }
    }

    private static EntityModel.LifecycleConfig parseLifecycle(Map<String, Object> lifecycle) {
        var states = new LinkedHashSet<String>();
        for (var state : list(lifecycle, "states")) {
            states.add(asText(state, "/lifecycle/states"));
        }
        var transitions = new ArrayList<EntityModel.TransitionDef>();
        for (var item : list(lifecycle, "transitions")) {
            var transition = asObject(item, "/lifecycle/transitions");
            var guards = new ArrayList<String>();
            for (var guard : list(transition, "guards")) {
                guards.add(asText(guard, "/lifecycle/transitions/guards"));
            }
            try {
                transitions.add(new EntityModel.TransitionDef(
                        text(transition, "event"),
                        text(transition, "from"),
                        text(transition, "to"),
                        guards,
                        text(transition, "approvalPolicy")
                ));
            } catch (IllegalArgumentException exception) {
                throw new ModelFormatException("/lifecycle/transitions", exception.getMessage());
            }
        }
        try {
            return new EntityModel.LifecycleConfig(text(lifecycle, "initialState"), states, transitions);
        } catch (IllegalArgumentException exception) {
            throw new ModelFormatException("/lifecycle", exception.getMessage());
        }
    }

    private static Map<String, Object> object(Map<String, Object> parent, String key) {
        return asObject(required(parent, key), "/" + key);
    }

    private static List<Object> list(Map<String, Object> parent, String key) {
        return asList(required(parent, key), "/" + key);
    }

    private static String text(Map<String, Object> parent, String key) {
        return asText(required(parent, key), "/" + key);
    }

    // A presentation label is plain, human-readable text only: markup characters are rejected so a
    // published label can never carry HTML into a consumer's rendering surface.
    private static String label(Map<String, Object> parent, String key, String path) {
        var value = asText(required(parent, key), path);
        if (value.length() > 120) {
            throw new ModelFormatException(path, "label must not exceed 120 characters");
        }
        if (value.indexOf('<') >= 0 || value.indexOf('>') >= 0) {
            throw new ModelFormatException(path, "label must be plain text without markup");
        }
        return value;
    }

    private static long integer(Map<String, Object> parent, String key) {
        var value = required(parent, key);
        if (value instanceof Number number) return number.longValue();
        throw new ModelFormatException("/" + key, "expected an integer");
    }

    private static BigDecimal decimal(Map<String, Object> parent, String key) {
        var value = required(parent, key);
        return switch (value) {
            case BigDecimal number -> number;
            case Number number -> new BigDecimal(number.toString());
            default -> throw new ModelFormatException("/" + key, "expected a number");
        };
    }

    private static boolean bool(Map<String, Object> parent, String key, boolean fallback) {
        var value = parent.get(key);
        if (value == null) return fallback;
        if (value instanceof Boolean flag) return flag;
        throw new ModelFormatException("/" + key, "expected a boolean");
    }

    private static Object required(Map<String, Object> parent, String key) {
        var value = parent.get(key);
        if (value == null) throw new ModelFormatException("/" + key, "value is required");
        return value;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asObject(Object value, String path) {
        if (value instanceof Map<?, ?> map) return (Map<String, Object>) map;
        throw new ModelFormatException(path, "expected an object");
    }

    @SuppressWarnings("unchecked")
    private static List<Object> asList(Object value, String path) {
        if (value instanceof List<?> list) return (List<Object>) list;
        throw new ModelFormatException(path, "expected an array");
    }

    private static String asText(Object value, String path) {
        if (value instanceof String text && !text.isBlank()) return text;
        throw new ModelFormatException(path, "expected a non-empty string");
    }

    private static <E extends Enum<E>> E enumValue(Class<E> type, String value, String path) {
        try {
            return Enum.valueOf(type, value.toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException exception) {
            throw new ModelFormatException(path, "unsupported value: " + value);
        }
    }
}
