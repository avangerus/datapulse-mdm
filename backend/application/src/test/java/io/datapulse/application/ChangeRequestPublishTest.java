package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import io.datapulse.application.service.ChangeRequestService;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.ModelService;
import io.datapulse.application.service.QualityBlockedException;
import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ChangeReadPort;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.WorkerReadPort;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

final class ChangeRequestPublishTest {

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
                Map.of("id", "taxIdRequired", "severity", "critical", "kind", "required", "attribute", "taxId"),
                Map.of("id", "legalNameRequired", "severity", "error", "kind", "required", "attribute", "legalName")
        ));
        return EntityModel.parse(definition);
    }

    private record Fixture(
            TenantId tenantId,
            CommandContext context,
            UUID changeRequestId,
            UUID masterEntityId,
            ChangeReadPort changes,
            MasterDataReadPort masterData,
            WorkerReadPort worker,
            ModelService models,
            CommandGateway gateway,
            ChangeRequestService service
    ) {
    }

    private static Fixture fixture(List<Map<String, Object>> patch) {
        var changes = mock(ChangeReadPort.class);
        var masterData = mock(MasterDataReadPort.class);
        var worker = mock(WorkerReadPort.class);
        var models = mock(ModelService.class);
        var gateway = mock(CommandGateway.class);

        var tenantId = new TenantId(UUID.randomUUID());
        var context = new CommandContext(tenantId, "steward-1", UUID.randomUUID(), UUID.randomUUID(), Instant.now());
        var changeRequestId = UUID.randomUUID();
        var masterEntityId = UUID.randomUUID();
        var sourceRecordId = UUID.randomUUID();
        var sourceRecordVersionId = UUID.randomUUID();

        when(changes.changeRequest(tenantId, changeRequestId)).thenReturn(Optional.of(new ChangeReadPort.ChangeRequestView(
                changeRequestId,
                masterEntityId,
                "approved",
                2,
                "исходная причина",
                "requester-1",
                Instant.parse("2026-07-08T00:00:00Z"),
                "steward-1",
                Instant.parse("2026-07-09T00:00:00Z"),
                patch
        )));

        when(masterData.goldenVersion(tenantId, "supplier", masterEntityId, 2)).thenReturn(Optional.of(new MasterDataReadPort.GoldenRecordView(
                masterEntityId,
                "supplier",
                2,
                1,
                Map.of("legalName", "ООО Альфа", "taxId", "7707083893"),
                "published",
                new BigDecimal("0.9"),
                "current",
                Instant.parse("2026-07-09T00:00:00Z"),
                List.of(
                        new MasterDataReadPort.ProvenanceView("/legalName", "ООО Альфа", sourceRecordVersionId,
                                "source-priority", new BigDecimal("0.9"), false, Instant.parse("2026-07-09T00:00:00Z")),
                        new MasterDataReadPort.ProvenanceView("/taxId", "7707083893", sourceRecordVersionId,
                                "source-priority", new BigDecimal("0.9"), false, Instant.parse("2026-07-09T00:00:00Z"))
                )
        )));

        when(models.publishedModel(tenantId, "supplier")).thenReturn(Optional.of(model()));

        var normalizedPayload = Map.<String, Object>of("legalName", "альфа", "taxId", "7707083893");
        when(worker.activeMembers(tenantId, masterEntityId)).thenReturn(List.of(new WorkerReadPort.MemberRow(
                sourceRecordId, sourceRecordVersionId, "erp", Instant.parse("2026-07-08T00:00:00Z"),
                Map.of("legalName", "ООО Альфа", "taxId", "7707083893"), normalizedPayload)));
        when(worker.latestSourceVersion(tenantId, sourceRecordId)).thenReturn(Optional.of(new WorkerReadPort.SourceVersionRow(
                sourceRecordVersionId, sourceRecordId, "erp", "supplier", 1, 1,
                Instant.parse("2026-07-08T00:00:00Z"),
                Map.of("legalName", "ООО Альфа", "taxId", "7707083893"), normalizedPayload)));

        when(gateway.execute(any())).thenReturn(UUID.randomUUID());

        var service = new ChangeRequestService(gateway, changes, masterData, worker, models);
        return new Fixture(tenantId, context, changeRequestId, masterEntityId, changes, masterData, worker, models, gateway, service);
    }

    @Test
    void happyPathPublishesWithRecomputedQualityAndManualOverrideProvenance() {
        var patch = List.<Map<String, Object>>of(
                Map.<String, Object>of("op", "replace", "path", "/legalName", "value", "ООО Бета"));
        var fixture = fixture(patch);

        fixture.service().publish(fixture.context(), UUID.randomUUID(), fixture.changeRequestId(), "утверждено куратором");

        var captor = ArgumentCaptor.forClass(CommandGateway.Command.class);
        verify(fixture.gateway(), times(2)).execute(captor.capture());
        var commands = captor.getAllValues();
        var operations = commands.stream().map(CommandGateway.Command::operation).toList();
        assertTrue(operations.contains("reconcile-validation-issues"));
        assertTrue(operations.contains("publish-change-request"));

        var publishCommand = commands.stream()
                .filter(command -> "publish-change-request".equals(command.operation()))
                .findFirst()
                .orElseThrow();

        @SuppressWarnings("unchecked")
        var finalPayload = (Map<String, Object>) publishCommand.payload().get("finalPayload");
        assertEquals("ООО Бета", finalPayload.get("legalName"));

        assertInstanceOf(BigDecimal.class, publishCommand.payload().get("qualityScore"));

        @SuppressWarnings("unchecked")
        var provenance = (List<Map<String, Object>>) publishCommand.payload().get("provenance");
        var legalNameEntry = provenance.stream()
                .filter(entry -> "/legalName".equals(entry.get("attributePath")))
                .findFirst()
                .orElseThrow();
        assertEquals("manual-override", legalNameEntry.get("selectionRuleId"));
        assertEquals(true, legalNameEntry.get("manualOverride"));
    }

    @Test
    void patchRemovingRequiredAttributeBlocksPublication() {
        var patch = List.<Map<String, Object>>of(Map.<String, Object>of("op", "remove", "path", "/taxId"));
        var fixture = fixture(patch);

        assertThrows(QualityBlockedException.class,
                () -> fixture.service().publish(fixture.context(), UUID.randomUUID(), fixture.changeRequestId(), "утверждено куратором"));

        var captor = ArgumentCaptor.forClass(CommandGateway.Command.class);
        verify(fixture.gateway()).execute(captor.capture());
        assertEquals("reconcile-validation-issues", captor.getValue().operation());
    }
}
