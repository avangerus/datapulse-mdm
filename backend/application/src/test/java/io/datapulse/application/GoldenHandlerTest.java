package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.ModelService;
import io.datapulse.application.worker.GoldenHandler;
import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.kernel.EntityId;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.OverrideReadPort;
import io.datapulse.persistence.api.WorkerReadPort;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

final class GoldenHandlerTest {

    private static EntityModel model() {
        var definition = new HashMap<String, Object>();
        definition.put("apiVersion", "datapulse.io/v1");
        definition.put("domain", "procurement");
        definition.put("entityType", "supplier");
        definition.put("version", 1);
        definition.put("attributes", List.of(
                Map.of("name", "legalName", "type", "string", "required", true, "classification", "internal"),
                Map.of("name", "taxId", "type", "string", "required", true, "classification", "confidential")
        ));
        definition.put("matching", Map.of(
                "blockingKeys", List.of(List.of("taxId")),
                "features", List.of(Map.of("id", "taxIdExact", "version", 1, "kind", "exact", "weight", 100)),
                "maxClusterSize", 25,
                "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of("taxIdExact"))
        ));
        definition.put("survivorship", Map.of(
                "legalName", Map.of("id", "r-legal", "version", 1, "kind", "mostRecent"),
                "taxId", Map.of("id", "r-tax", "version", 1, "kind", "mostRecent")
        ));
        definition.put("lifecycle", Map.of(
                "initialState", "draft",
                "states", List.of("draft", "published"),
                "transitions", List.of(Map.of(
                        "event", "publish", "from", "draft", "to", "published",
                        "guards", List.of("noCriticalIssues"), "approvalPolicy", "steward"))
        ));
        definition.put("quality", List.of(
                Map.of("id", "taxIdRequired", "severity", "critical", "kind", "required", "attribute", "taxId")
        ));
        return EntityModel.parse(definition);
    }

    @Test
    void alreadyLinkedRecordTriggersRecalculationButNeverPublishes() {
        var worker = mock(WorkerReadPort.class);
        var overrides = mock(OverrideReadPort.class);
        var models = mock(ModelService.class);
        var gateway = mock(CommandGateway.class);

        var tenantId = new TenantId(UUID.randomUUID());
        var masterEntityId = UUID.randomUUID();
        var sourceRecordId = UUID.randomUUID();
        var sourceRecordVersionId = UUID.randomUUID();

        var originalPayload = Map.<String, Object>of("legalName", "ООО Альфа", "taxId", "7707083893");
        var normalizedPayload = Map.<String, Object>of("legalName", "альфа", "taxId", "7707083893");

        var event = new EventEnvelope(
                UUID.randomUUID(),
                "source-record.received.v1",
                tenantId,
                "source-record-version",
                new EntityId(UUID.randomUUID()),
                1,
                Instant.parse("2026-07-10T12:00:00Z"),
                UUID.randomUUID(),
                UUID.randomUUID(),
                Map.of("sourceRecordVersionId", sourceRecordVersionId)
        );

        var sourceVersionRow = new WorkerReadPort.SourceVersionRow(
                sourceRecordVersionId, sourceRecordId, "erp", "supplier", 1, 1,
                Instant.parse("2026-07-09T00:00:00Z"), originalPayload, normalizedPayload);

        when(worker.sourceVersionById(tenantId, sourceRecordVersionId)).thenReturn(Optional.of(sourceVersionRow));
        when(worker.masterOf(tenantId, sourceRecordId)).thenReturn(Optional.of(masterEntityId));
        when(worker.activeMembers(tenantId, masterEntityId)).thenReturn(List.of(
                new WorkerReadPort.MemberRow(sourceRecordId, sourceRecordVersionId, "erp",
                        Instant.parse("2026-07-09T00:00:00Z"), originalPayload, normalizedPayload)
        ));
        when(worker.latestSourceVersion(tenantId, sourceRecordId)).thenReturn(Optional.of(sourceVersionRow));
        when(models.publishedModel(tenantId, "supplier")).thenReturn(Optional.of(model()));
        when(overrides.activeOverrides(tenantId, masterEntityId)).thenReturn(List.of());
        when(worker.latestGoldenVersion(tenantId, masterEntityId)).thenReturn(Optional.of(1L));
        when(gateway.execute(any())).thenReturn(UUID.randomUUID());

        new GoldenHandler(worker, overrides, models, gateway, List.of("erp")).handle(event);

        var captor = ArgumentCaptor.forClass(CommandGateway.Command.class);
        verify(gateway, times(2)).execute(captor.capture());
        var commands = captor.getAllValues();
        var operations = commands.stream().map(CommandGateway.Command::operation).toList();

        assertEquals(2, operations.size());
        assertTrue(operations.contains("calculate-golden-record"));
        assertTrue(operations.contains("reconcile-validation-issues"));
        assertFalse(operations.contains("publish-golden-record"));

        var calculateCommand = commands.stream()
                .filter(command -> "calculate-golden-record".equals(command.operation()))
                .findFirst()
                .orElseThrow();
        @SuppressWarnings("unchecked")
        var calculatedPayload = (Map<String, Object>) calculateCommand.payload().get("payload");
        assertEquals("ООО Альфа", calculatedPayload.get("legalName"));
    }

    @Test
    void membershipAddedEventTriggersRecalculation() {
        var worker = mock(WorkerReadPort.class);
        var overrides = mock(OverrideReadPort.class);
        var models = mock(ModelService.class);
        var gateway = mock(CommandGateway.class);

        var tenantId = new TenantId(UUID.randomUUID());
        var masterEntityId = UUID.randomUUID();
        var sourceRecordId = UUID.randomUUID();
        var sourceRecordVersionId = UUID.randomUUID();

        var originalPayload = Map.<String, Object>of("legalName", "ООО Альфа", "taxId", "7707083893");
        var normalizedPayload = Map.<String, Object>of("legalName", "альфа", "taxId", "7707083893");

        var event = new EventEnvelope(
                UUID.randomUUID(),
                "entity.membership-added.v1",
                tenantId,
                "master-entity",
                new EntityId(masterEntityId),
                1,
                Instant.parse("2026-07-10T12:00:00Z"),
                UUID.randomUUID(),
                UUID.randomUUID(),
                Map.of()
        );

        var sourceVersionRow = new WorkerReadPort.SourceVersionRow(
                sourceRecordVersionId, sourceRecordId, "erp", "supplier", 1, 1,
                Instant.parse("2026-07-09T00:00:00Z"), originalPayload, normalizedPayload);

        when(worker.activeMembers(tenantId, masterEntityId)).thenReturn(List.of(
                new WorkerReadPort.MemberRow(sourceRecordId, sourceRecordVersionId, "erp",
                        Instant.parse("2026-07-09T00:00:00Z"), originalPayload, normalizedPayload)
        ));
        when(worker.latestSourceVersion(tenantId, sourceRecordId)).thenReturn(Optional.of(sourceVersionRow));
        when(models.publishedModel(tenantId, "supplier")).thenReturn(Optional.of(model()));
        when(overrides.activeOverrides(tenantId, masterEntityId)).thenReturn(List.of());
        when(worker.latestGoldenVersion(tenantId, masterEntityId)).thenReturn(Optional.of(1L));
        when(gateway.execute(any())).thenReturn(UUID.randomUUID());

        new GoldenHandler(worker, overrides, models, gateway, List.of("erp")).handle(event);

        var captor = ArgumentCaptor.forClass(CommandGateway.Command.class);
        verify(gateway, times(2)).execute(captor.capture());
        var operations = captor.getAllValues().stream().map(CommandGateway.Command::operation).toList();
        assertTrue(operations.contains("calculate-golden-record"));
    }

    @Test
    void unlinkedRecordNeverInvokesGateway() {
        var worker = mock(WorkerReadPort.class);
        var overrides = mock(OverrideReadPort.class);
        var models = mock(ModelService.class);
        var gateway = mock(CommandGateway.class);

        var tenantId = new TenantId(UUID.randomUUID());
        var sourceRecordId = UUID.randomUUID();
        var sourceRecordVersionId = UUID.randomUUID();

        var event = new EventEnvelope(
                UUID.randomUUID(),
                "source-record.received.v1",
                tenantId,
                "source-record-version",
                new EntityId(UUID.randomUUID()),
                1,
                Instant.parse("2026-07-10T12:00:00Z"),
                UUID.randomUUID(),
                UUID.randomUUID(),
                Map.of("sourceRecordVersionId", sourceRecordVersionId)
        );

        var sourceVersionRow = new WorkerReadPort.SourceVersionRow(
                sourceRecordVersionId, sourceRecordId, "erp", "supplier", 1, 1,
                Instant.parse("2026-07-09T00:00:00Z"), Map.of(), Map.of());

        when(worker.sourceVersionById(tenantId, sourceRecordVersionId)).thenReturn(Optional.of(sourceVersionRow));
        when(worker.masterOf(tenantId, sourceRecordId)).thenReturn(Optional.empty());

        new GoldenHandler(worker, overrides, models, gateway, List.of("erp")).handle(event);

        verify(gateway, never()).execute(any());
        verifyNoInteractions(models);
    }
}
