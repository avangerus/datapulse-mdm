package io.datapulse.persistence.internal;

import io.datapulse.persistence.api.MasterDataReadPort.SummaryValue;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;

/**
 * The presentation-driven read projection derived from a published model definition. It is the
 * single source of human-readable list semantics and never guesses business fields: the record
 * title, the ordered list columns, and the searchable attribute set all come from the model's
 * declared presentation and attribute flags. A legacy model (or none) yields {@link #EMPTY}, an
 * honest generic fallback with no title, no list columns, and whole-payload search.
 */
public final class PresentationProjection {

    public static final PresentationProjection EMPTY =
            new PresentationProjection(null, List.of(), Map.of(), List.of());

    private final String titleAttribute;
    private final List<String> listAttributes;
    private final Map<String, String> labels;
    private final List<String> searchAttributes;

    private PresentationProjection(String titleAttribute, List<String> listAttributes,
                                   Map<String, String> labels, List<String> searchAttributes) {
        this.titleAttribute = titleAttribute;
        this.listAttributes = List.copyOf(listAttributes);
        this.labels = Map.copyOf(labels);
        this.searchAttributes = List.copyOf(searchAttributes);
    }

    @SuppressWarnings("unchecked")
    public static PresentationProjection from(Map<String, Object> definition) {
        var labels = new LinkedHashMap<String, String>();
        var searchable = new ArrayList<String>();
        if (definition.get("attributes") instanceof List<?> attributes) {
            for (var item : attributes) {
                if (item instanceof Map<?, ?> raw) {
                    var attribute = (Map<String, Object>) raw;
                    if (attribute.get("name") instanceof String name) {
                        if (attribute.get("label") instanceof String label) labels.put(name, label);
                        if (Boolean.TRUE.equals(attribute.get("searchable"))) searchable.add(name);
                    }
                }
            }
        }
        String title = null;
        var listAttributes = new ArrayList<String>();
        if (definition.get("presentation") instanceof Map<?, ?> raw) {
            var presentation = (Map<String, Object>) raw;
            if (presentation.get("titleAttribute") instanceof String value) title = value;
            if (presentation.get("listAttributes") instanceof List<?> declared) {
                for (var name : declared) {
                    if (name instanceof String value) listAttributes.add(value);
                }
            }
        }
        // The title participates in search so a record is findable by its own name.
        var searchAttributes = new LinkedHashSet<>(searchable);
        if (title != null) searchAttributes.add(title);
        return new PresentationProjection(title, listAttributes, labels, List.copyOf(searchAttributes));
    }

    /** Declared searchable attributes plus the title; empty for a legacy/no model (whole-payload fallback). */
    public List<String> searchAttributes() {
        return searchAttributes;
    }

    /** The record title taken from the declared title attribute, or null when none is declared. */
    public String displayName(Map<String, Object> payload) {
        return titleAttribute == null ? null : scalarText(payload.get(titleAttribute));
    }

    /** Ordered summary columns: exactly the declared list attributes (an allowlist), with labels and values. */
    public List<SummaryValue> summaryValues(Map<String, Object> payload) {
        var values = new ArrayList<SummaryValue>(listAttributes.size());
        for (var attribute : listAttributes) {
            values.add(new SummaryValue(attribute, labels.getOrDefault(attribute, attribute), scalarText(payload.get(attribute))));
        }
        return values;
    }

    // Render a payload value as a single display token. Structured values (objects/arrays) collapse to
    // null so the generic summary never dumps raw JSON; scalars render as their text.
    private static String scalarText(Object value) {
        return switch (value) {
            case null -> null;
            case String text -> text;
            case Map<?, ?> ignored -> null;
            case List<?> ignored -> null;
            default -> String.valueOf(value);
        };
    }
}
