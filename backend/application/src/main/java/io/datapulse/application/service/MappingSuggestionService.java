package io.datapulse.application.service;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ModelReadPort;
import io.datapulse.persistence.api.SourceConfigReadPort;
import io.datapulse.sourcedata.api.ColumnProfiler;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;

/**
 * Auto-mapping suggestions for the connector onboarding path. The server compares source column
 * names to published model attributes (exact, synonym, containment) and proposes target attributes
 * with confidence; the human confirms before activation. This is the first AI-ready layer: it
 * reduces mapping decisions, never makes them.
 */
@Service
public class MappingSuggestionService {

    private static final String EXTERNAL_ID = "__externalId__";
    private static final Set<String> EXTERNAL_ID_COLUMNS =
            Set.of("id", "externalid", "external_id", "code", "key", "recordid");
    private static final Map<String, String> SYNONYMS = Map.ofEntries(
            Map.entry("name", "legalName"),
            Map.entry("legalname", "legalName"),
            Map.entry("fullname", "legalName"),
            Map.entry("orgname", "legalName"),
            Map.entry("counterparty", "legalName"),
            Map.entry("inn", "taxId"),
            Map.entry("taxid", "taxId"),
            Map.entry("tin", "taxId"),
            Map.entry("registrationnumber", "registrationNumber"),
            Map.entry("registration", "registrationNumber"),
            Map.entry("regnumber", "registrationNumber")
    );

    private final SourceConfigReadPort sources;
    private final ModelReadPort models;

    public MappingSuggestionService(SourceConfigReadPort sources, ModelReadPort models) {
        this.sources = sources;
        this.models = models;
    }

    public List<MappingSuggestion> suggest(TenantId tenantId, UUID sourceObjectId, String targetEntityType) {
        var object = sources.sourceObject(tenantId, sourceObjectId)
                .orElseThrow(() -> new IllegalArgumentException("source object does not exist"));
        var model = models.latestPublished(tenantId, targetEntityType)
                .orElseThrow(() -> new IllegalArgumentException("no published model for " + targetEntityType));
        var attributes = modelAttributes(model.definition());
        var profileTags = new LinkedHashMap<String, List<String>>();
        sources.latestProfile(tenantId, sourceObjectId)
                .ifPresent(profile -> {
                    for (var column : ColumnProfiler.fromJson(profile.profile()).columns()) {
                        profileTags.put(column.column(), column.tagCandidates());
                    }
                });
        var suggestions = new ArrayList<MappingSuggestion>();
        for (var raw : columns(object.columns())) {
            var sourceColumn = String.valueOf(raw.get("name"));
            var normalized = normalize(sourceColumn);
            if (EXTERNAL_ID_COLUMNS.contains(normalized)) {
                suggestions.add(new MappingSuggestion(sourceColumn, EXTERNAL_ID, "trim", 0.95, "профиль: ключ/внешний ID"));
                continue;
            }
            String target = null;
            double confidence = 0.0;
            String basis = "—";
            var exact = attributes.get(normalized);
            if (exact != null) {
                target = exact;
                confidence = 0.98;
                basis = "совпадение имени";
            } else {
                var synonym = SYNONYMS.get(normalized);
                if (synonym != null && attributes.containsKey(normalize(synonym))) {
                    target = synonym;
                    confidence = 0.9;
                    basis = "синоним";
                } else {
                    var best = bestContainment(normalized, attributes);
                    if (best != null) {
                        target = best;
                        confidence = 0.75;
                        basis = "вхождение имени";
                    }
                }
            }
            var tags = profileTags.getOrDefault(sourceColumn, List.of());
            var reason = tags.isEmpty() ? basis : basis + "; профиль: " + String.join(", ", tags);
            suggestions.add(new MappingSuggestion(
                    sourceColumn,
                    target,
                    target == null || EXTERNAL_ID.equals(target) ? "none" : "trim",
                    confidence,
                    reason
            ));
        }
        return List.copyOf(suggestions);
    }

    private static String bestContainment(String normalized, Map<String, String> attributes) {
        String best = null;
        for (var entry : attributes.entrySet()) {
            if (normalized.contains(entry.getKey()) || entry.getKey().contains(normalized)) {
                best = entry.getValue();
                break;
            }
        }
        return best;
    }

    private static Map<String, String> modelAttributes(Map<String, Object> definition) {
        var result = new LinkedHashMap<String, String>();
        if (definition.get("attributes") instanceof List<?> list) {
            for (var element : list) {
                if (element instanceof Map<?, ?> map && map.get("name") instanceof String name) {
                    result.put(normalize(name), name);
                }
            }
        }
        return result;
    }

    private static List<Map<String, Object>> columns(Object columns) {
        if (!(columns instanceof List<?> list)) {
            return List.of();
        }
        var result = new ArrayList<Map<String, Object>>();
        for (var element : list) {
            if (element instanceof Map<?, ?> map) {
                @SuppressWarnings("unchecked")
                var typed = (Map<String, Object>) map;
                result.add(typed);
            }
        }
        return result;
    }

    private static String normalize(String value) {
        return value == null ? "" : value.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]", "");
    }

    public record MappingSuggestion(String sourceColumn, String targetAttribute, String transform, double confidence, String reason) {
    }
}
