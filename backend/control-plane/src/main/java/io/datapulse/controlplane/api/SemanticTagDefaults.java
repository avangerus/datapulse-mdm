package io.datapulse.controlplane.api;

import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Registry of semantic tags and their engine defaults (design 02-DOMAIN-MODEL-TYPES.md). A tag
 * never changes storage — only behaviour: which normalizer runs, which quality rules are derived
 * and which matching features are derived. Derived rule/feature ids explicitly carry the tag and
 * the default rule version so every automatic decision can reference them.
 */
public final class SemanticTagDefaults {

    private SemanticTagDefaults() {
    }

    public record QualityTemplate(String kind, String pattern, EntityModel.Severity severity, String message) {
    }

    private static final String EXACT = "exact";
    private static final String SIMILARITY = "similarity";

    private static final Map<String, QualityTemplate> QUALITY = Map.of(
            "inn", new QualityTemplate("pattern", "^[0-9]{10}$", EntityModel.Severity.ERROR, "ИНН: 10 цифр"),
            "email", new QualityTemplate("pattern", "\\S+@\\S+\\.\\S+", EntityModel.Severity.WARNING, "Некорректный e-mail"),
            "phone", new QualityTemplate("pattern", "^\\+?[0-9][0-9 ()-]{5,24}$", EntityModel.Severity.WARNING, "Некорректный телефон"),
            "legal-name", new QualityTemplate("required", null, EntityModel.Severity.ERROR, "Юридическое имя обязательно"),
            "person-name", new QualityTemplate("required", null, EntityModel.Severity.ERROR, "Имя обязательно")
    );

    private static final Map<String, String> MATCHING = Map.of(
            "inn", EXACT,
            "legal-name", SIMILARITY,
            "person-name", SIMILARITY
    );

    public static final Set<String> KNOWN_TAGS = Set.of("inn", "email", "phone", "legal-name", "person-name");

    public static boolean isKnown(String tag) {
        return KNOWN_TAGS.contains(tag);
    }

    public static Optional<QualityTemplate> qualityFor(String tag) {
        return Optional.ofNullable(QUALITY.get(tag));
    }

    public static Optional<String> matchingKindFor(String tag) {
        return Optional.ofNullable(MATCHING.get(tag));
    }

    /** PascalCase tag used inside generated matching feature ids. */
    public static String pascal(String tag) {
        var parts = tag.split("-");
        var builder = new StringBuilder();
        for (var part : parts) {
            builder.append(Character.toUpperCase(part.charAt(0))).append(part.substring(1));
        }
        return builder.toString();
    }

    public static String derivedQualityId(String tag, String kind) {
        return "tag:" + tag + ":" + kind + ":v1";
    }

    public static String derivedFeatureId(String attributeName, String tag, String kind) {
        return attributeName + "Tag" + pascal(tag) + pascal(kind) + "V1";
    }

    public static String kindLabel(String kind) {
        return switch (kind) {
            case EXACT -> "exact";
            case SIMILARITY -> "similarity";
            default -> kind.toLowerCase(Locale.ROOT);
        };
    }
}
