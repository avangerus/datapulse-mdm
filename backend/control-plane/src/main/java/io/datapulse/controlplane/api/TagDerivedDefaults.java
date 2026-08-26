package io.datapulse.controlplane.api;

import io.datapulse.controlplane.api.EntityModel.AttributeDef;
import io.datapulse.controlplane.api.EntityModel.QualityRule;
import io.datapulse.controlplane.api.EntityModel.RuleRef;
import io.datapulse.controlplane.api.SemanticTagDefaults.QualityTemplate;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Materialises tag defaults as EXPLICIT quality rules and matching features on the published model
 * read path. Derived ids carry the tag and the default version ({@code tag:inn:pattern:v1},
 * {@code legalNameTagInnExactV1}). A default is skipped when the model already declares a rule of
 * the same kind for the attribute or a feature bound to the attribute, so an explicit v1-equivalent
 * config and its tagged v2 form behave identically (dual-read).
 */
public final class TagDerivedDefaults {

    private TagDerivedDefaults() {
    }

    public static EntityModel augment(EntityModel model) {
        var quality = new ArrayList<QualityRule>(model.quality());
        var features = new ArrayList<RuleRef>(model.matching().features());
        var usedKinds = new HashSet<String>();
        for (var rule : quality) {
            for (var attribute : rule.attributes()) {
                usedKinds.add(rule.kind() + ":" + attribute);
            }
        }
        var boundAttributes = new HashSet<String>();
        for (var feature : features) {
            var bound = ModelValidation.featureAttribute(model, feature.id());
            if (bound != null) boundAttributes.add(bound);
        }
        var addedRules = new LinkedHashSet<String>();
        var addedFeatures = new LinkedHashSet<String>();
        for (var attribute : model.attributes()) {
            for (var tag : attribute.semanticTags()) {
                SemanticTagDefaults.qualityFor(tag).ifPresent(template -> addQualityRule(attribute, tag, template, quality, usedKinds, addedRules));
                SemanticTagDefaults.matchingKindFor(tag).ifPresent(kind -> addFeature(attribute, tag, kind, features, boundAttributes, addedFeatures));
            }
        }
        var matching = model.matching();
        var derivedMatching = new EntityModel.MatchingConfig(
                matching.blockingKeys(),
                features,
                matching.decision(),
                matching.maxClusterSize(),
                matching.disabled()
        );
        return new EntityModel(
                model.domain(),
                model.entityType(),
                model.version(),
                model.attributes(),
                derivedMatching,
                model.survivorship(),
                model.lifecycle(),
                quality,
                model.approvalPolicies(),
                model.presentation()
        );
    }

    private static void addQualityRule(AttributeDef attribute, String tag, QualityTemplate template,
                                       List<QualityRule> quality, Set<String> usedKinds, Set<String> added) {
        var key = template.kind() + ":" + attribute.name();
        if (usedKinds.contains(key) || added.contains(key)) return;
        quality.add(new QualityRule(
                SemanticTagDefaults.derivedQualityId(tag, template.kind()),
                template.severity(),
                template.kind(),
                List.of(attribute.name()),
                template.pattern(),
                template.message() + " (семантический тег " + tag + ", правило v1)"
        ));
        usedKinds.add(key);
        added.add(key);
    }

    private static void addFeature(AttributeDef attribute, String tag, String kind,
                                   List<RuleRef> features, Set<String> boundAttributes, Set<String> added) {
        if (boundAttributes.contains(attribute.name()) || added.contains(attribute.name() + ":" + kind)) return;
        features.add(new RuleRef(
                SemanticTagDefaults.derivedFeatureId(attribute.name(), tag, kind),
                1,
                kind,
                "exact".equals(kind) ? new BigDecimal("100") : new BigDecimal("25")
        ));
        boundAttributes.add(attribute.name());
        added.add(attribute.name() + ":" + kind);
    }
}
