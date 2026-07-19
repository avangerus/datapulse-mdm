package io.datapulse.persistence.internal;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * Unit coverage for the generic, presentation-driven read projection. These are the distinguishing
 * negatives 6, 8 and 9: the summary is a strict allowlist, a legacy model without presentation gets
 * an honest generic fallback (no supplier-specific guessing), and a title-attribute drives the
 * display name without any hard-coded coalesce.
 */
final class PresentationProjectionTest {

    private static Map<String, Object> attribute(String name, String type, boolean searchable) {
        return Map.of("name", name, "type", type, "required", false, "classification", "internal", "searchable", searchable);
    }

    // Negative 6: an undeclared payload field must never leak into the summary projection.
    @Test
    void summaryIsAStrictAllowlist() {
        var definition = Map.<String, Object>of(
                "attributes", List.of(attribute("legalName", "string", true), attribute("taxId", "string", true)),
                "presentation", Map.of(
                        "domainLabel", "Закупки", "singularLabel", "Поставщик", "pluralLabel", "Поставщики",
                        "titleAttribute", "legalName", "listAttributes", List.of("taxId")));
        var projection = PresentationProjection.from(definition);
        var payload = Map.<String, Object>of("legalName", "ООО Альфа", "taxId", "7707083893", "secretField", "leak-me");
        var summary = projection.summaryValues(payload);
        assertEquals(List.of("taxId"), summary.stream().map(v -> v.attribute()).toList());
        assertEquals("7707083893", summary.getFirst().value());
        assertFalse(summary.stream().anyMatch(v -> "secretField".equals(v.attribute())),
                "undeclared payload fields must not appear in the summary");
    }

    // Negative 8: a legacy model (no presentation) yields a generic fallback with no title and no
    // list columns -- and crucially never guesses legalName/name/fullName as a display name.
    @Test
    void legacyModelWithoutPresentationHasNoGuessedDisplayName() {
        var payload = Map.<String, Object>of("legalName", "ООО Альфа", "name", "Альфа", "fullName", "Alpha LLC");
        assertNull(PresentationProjection.EMPTY.displayName(payload));
        assertEquals(List.of(), PresentationProjection.EMPTY.summaryValues(payload));
        assertEquals(List.of(), PresentationProjection.EMPTY.searchAttributes());

        // A published model that declares no presentation still yields no title guess.
        var definition = Map.<String, Object>of(
                "attributes", List.of(attribute("legalName", "string", true)));
        assertNull(PresentationProjection.from(definition).displayName(payload));
    }

    // Negative 9: a model whose title attribute is literally "title" (a position-like entity) derives
    // the display name from that attribute, not from any supplier-specific field.
    @Test
    void titleAttributeDrivesDisplayNameWithoutCoalesce() {
        var definition = Map.<String, Object>of(
                "attributes", List.of(attribute("title", "string", true), attribute("department", "string", false)),
                "presentation", Map.of(
                        "domainLabel", "Оргструктура", "singularLabel", "Должность", "pluralLabel", "Должности",
                        "titleAttribute", "title", "listAttributes", List.of("department")));
        var projection = PresentationProjection.from(definition);
        var payload = Map.<String, Object>of("title", "Главный инженер", "department", "R&D", "legalName", "ignored");
        assertEquals("Главный инженер", projection.displayName(payload));
        assertTrue(projection.searchAttributes().contains("title"), "the title attribute must be searchable");
    }

    // Search-allowlist distinguishing negative: searchAttributes() is exactly the declared searchable
    // attributes plus the title. A declared attribute that is NOT searchable and NOT the title must be
    // EXCLUDED. This makes the search allowlist load-bearing: dropping the searchable filter in
    // PresentationProjection.from (so every attribute becomes searchable) turns this test RED.
    @Test
    void searchAttributesExcludeNonSearchableNonTitleAttribute() {
        var definition = Map.<String, Object>of(
                "attributes", List.of(
                        attribute("legalName", "string", true),   // searchable + title
                        attribute("taxId", "string", true),        // searchable, not title
                        attribute("memo", "string", false)),       // NOT searchable, NOT title -> must be excluded
                "presentation", Map.of(
                        "domainLabel", "Закупки", "singularLabel", "Поставщик", "pluralLabel", "Поставщики",
                        "titleAttribute", "legalName", "listAttributes", List.of("taxId")));
        var searchAttributes = PresentationProjection.from(definition).searchAttributes();
        assertTrue(searchAttributes.contains("legalName"), "the title attribute is searchable");
        assertTrue(searchAttributes.contains("taxId"), "a declared searchable attribute is searchable");
        assertFalse(searchAttributes.contains("memo"),
                "a declared NON-searchable, non-title attribute must NOT be in the search allowlist");
    }

    // A structured (object/array) value must never be dumped as raw JSON into a scalar summary cell.
    @Test
    void structuredValuesCollapseToNullInSummary() {
        var definition = Map.<String, Object>of(
                "attributes", List.of(attribute("legalAddress", "object", false)),
                "presentation", Map.of(
                        "domainLabel", "d", "singularLabel", "s", "pluralLabel", "p",
                        "titleAttribute", "legalAddress", "listAttributes", List.of("legalAddress")));
        var projection = PresentationProjection.from(definition);
        var payload = Map.<String, Object>of("legalAddress", Map.of("city", "Москва"));
        assertNull(projection.summaryValues(payload).getFirst().value());
        assertNull(projection.displayName(payload));
    }

    // Negative 8, source guard: the generic read path must contain NO supplier-specific field
    // guessing. If anyone reintroduces a legalName/name/fullName coalesce this test fails loud.
    @Test
    void readPathContainsNoSupplierSpecificGuessing() throws Exception {
        for (var file : List.of(
                "src/main/java/io/datapulse/persistence/internal/JdbcMasterDataReadPort.java",
                "src/main/java/io/datapulse/persistence/internal/PresentationProjection.java")) {
            var path = Path.of(file);
            if (!Files.exists(path)) continue;
            var source = Files.readString(path);
            var body = source.replaceAll("(?s)//.*?\\n", "\n"); // ignore explanatory comments
            assertFalse(body.contains("'legalName'") || body.contains("\"legalName\""),
                    file + " must not coalesce a supplier-specific legalName");
            assertFalse(body.contains("'fullName'") || body.contains("\"fullName\""),
                    file + " must not coalesce a supplier-specific fullName");
            assertFalse(body.contains("->>'taxId'"),
                    file + " must not hard-code the supplier taxId projection");
        }
    }
}
