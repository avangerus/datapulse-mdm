package io.datapulse.application.service;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ModelReadPort;
import io.datapulse.persistence.api.SourceConfigReadPort;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class MappingSuggestionServiceTest {

    private final TenantId tenant = new TenantId(UUID.randomUUID());
    private final UUID objectId = UUID.randomUUID();

    @Test
    void suggestsExternalIdAndSemanticAttributes() {
        var sources = mock(SourceConfigReadPort.class);
        var models = mock(ModelReadPort.class);
        when(sources.sourceObject(tenant, objectId)).thenReturn(Optional.of(new SourceConfigReadPort.SourceObjectView(
                objectId,
                UUID.randomUUID(),
                "obj-1",
                "Контрагенты",
                List.of(
                        Map.of("name", "id", "type", "number"),
                        Map.of("name", "name", "type", "string"),
                        Map.of("name", "inn", "type", "string")
                ),
                Instant.now()
        )));
        when(models.latestPublished(tenant, "supplier")).thenReturn(Optional.of(new ModelReadPort.ModelVersionView(
                "supplier",
                1,
                "published",
                "a".repeat(64),
                Instant.now(),
                Map.of("attributes", List.of(
                        Map.of("name", "legalName", "required", true),
                        Map.of("name", "taxId", "required", true)
                ))
        )));

        var service = new MappingSuggestionService(sources, models);
        var suggestions = service.suggest(tenant, objectId, "supplier");
        assertEquals(3, suggestions.size());
        var byColumn = suggestions.stream().collect(java.util.stream.Collectors.toMap(
                MappingSuggestionService.MappingSuggestion::sourceColumn,
                suggestion -> suggestion
        ));
        assertEquals("__externalId__", byColumn.get("id").targetAttribute());
        assertEquals("legalName", byColumn.get("name").targetAttribute());
        assertEquals("taxId", byColumn.get("inn").targetAttribute());
        assertTrue(byColumn.get("name").confidence() >= 0.9);
    }
}
