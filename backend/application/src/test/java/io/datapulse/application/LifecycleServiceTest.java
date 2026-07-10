package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.LifecycleService;
import io.datapulse.application.service.ModelService;
import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.governance.api.TransitionRejectedException;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.QualityReadPort;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

final class LifecycleServiceTest {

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

    private static MasterDataReadPort.GoldenRecordView goldenView(UUID entityId, long version) {
        return new MasterDataReadPort.GoldenRecordView(
                entityId,
                "supplier",
                version,
                1,
                Map.of("legalName", "ООО Альфа", "taxId", "7707083893"),
                "draft",
                new BigDecimal("0.9"),
                "current",
                Instant.parse("2026-07-09T00:00:00Z"),
                List.of()
        );
    }

    private static MasterDataReadPort.LineageEventView calculatedByGoldenWorker(UUID entityId) {
        return new MasterDataReadPort.LineageEventView(
                Instant.parse("2026-07-08T00:00:00Z"),
                "golden-record.calculated",
                "master-entity",
                entityId,
                "golden-worker",
                "survivorship recalculation",
                1L,
                Map.of()
        );
    }

    @Test
    void publishTransitionIssuesPublishCommandWhenGuardsAndApprovalAreSatisfied() {
        var masterData = mock(MasterDataReadPort.class);
        var quality = mock(QualityReadPort.class);
        var models = mock(ModelService.class);
        var gateway = mock(CommandGateway.class);

        var tenantId = new TenantId(UUID.randomUUID());
        var entityId = UUID.randomUUID();
        var context = new CommandContext(tenantId, "steward-1", UUID.randomUUID(), UUID.randomUUID(), Instant.now());

        when(masterData.latestGolden(tenantId, "supplier", entityId)).thenReturn(Optional.of(goldenView(entityId, 2)));
        when(models.publishedModel(tenantId, "supplier")).thenReturn(Optional.of(model()));
        when(quality.hasBlockingIssues(tenantId, entityId)).thenReturn(false);
        when(masterData.lineage(tenantId, entityId)).thenReturn(List.of(calculatedByGoldenWorker(entityId)));
        when(gateway.execute(any())).thenReturn(UUID.randomUUID());

        var service = new LifecycleService(masterData, quality, models, gateway);
        service.transition(context, UUID.randomUUID(), "supplier", entityId, "publish", 2, "причина");

        var captor = ArgumentCaptor.forClass(CommandGateway.Command.class);
        verify(gateway).execute(captor.capture());
        var command = captor.getValue();
        assertEquals("publish-golden-record", command.operation());
        assertEquals(2L, command.payload().get("baseVersion"));
    }

    @Test
    void blockingQualityIssuesRejectTheTransition() {
        var masterData = mock(MasterDataReadPort.class);
        var quality = mock(QualityReadPort.class);
        var models = mock(ModelService.class);
        var gateway = mock(CommandGateway.class);

        var tenantId = new TenantId(UUID.randomUUID());
        var entityId = UUID.randomUUID();
        var context = new CommandContext(tenantId, "steward-1", UUID.randomUUID(), UUID.randomUUID(), Instant.now());

        when(masterData.latestGolden(tenantId, "supplier", entityId)).thenReturn(Optional.of(goldenView(entityId, 2)));
        when(models.publishedModel(tenantId, "supplier")).thenReturn(Optional.of(model()));
        when(quality.hasBlockingIssues(tenantId, entityId)).thenReturn(true);

        var service = new LifecycleService(masterData, quality, models, gateway);
        assertThrows(TransitionRejectedException.class,
                () -> service.transition(context, UUID.randomUUID(), "supplier", entityId, "publish", 2, "причина"));
    }

    @Test
    void selfApprovalByTheLastCalculationActorIsRejected() {
        var masterData = mock(MasterDataReadPort.class);
        var quality = mock(QualityReadPort.class);
        var models = mock(ModelService.class);
        var gateway = mock(CommandGateway.class);

        var tenantId = new TenantId(UUID.randomUUID());
        var entityId = UUID.randomUUID();
        // The caller is the same actor that produced the last calculation - separation of duties must reject this.
        var context = new CommandContext(tenantId, "golden-worker", UUID.randomUUID(), UUID.randomUUID(), Instant.now());

        when(masterData.latestGolden(tenantId, "supplier", entityId)).thenReturn(Optional.of(goldenView(entityId, 2)));
        when(models.publishedModel(tenantId, "supplier")).thenReturn(Optional.of(model()));
        when(quality.hasBlockingIssues(tenantId, entityId)).thenReturn(false);
        when(masterData.lineage(tenantId, entityId)).thenReturn(List.of(calculatedByGoldenWorker(entityId)));

        var service = new LifecycleService(masterData, quality, models, gateway);
        assertThrows(TransitionRejectedException.class,
                () -> service.transition(context, UUID.randomUUID(), "supplier", entityId, "publish", 2, "причина"));
    }

    @Test
    void staleBaseVersionRejectsTheTransition() {
        var masterData = mock(MasterDataReadPort.class);
        var quality = mock(QualityReadPort.class);
        var models = mock(ModelService.class);
        var gateway = mock(CommandGateway.class);

        var tenantId = new TenantId(UUID.randomUUID());
        var entityId = UUID.randomUUID();
        var context = new CommandContext(tenantId, "steward-1", UUID.randomUUID(), UUID.randomUUID(), Instant.now());

        when(masterData.latestGolden(tenantId, "supplier", entityId)).thenReturn(Optional.of(goldenView(entityId, 3)));

        var service = new LifecycleService(masterData, quality, models, gateway);
        assertThrows(TransitionRejectedException.class,
                () -> service.transition(context, UUID.randomUUID(), "supplier", entityId, "publish", 2, "причина"));
    }
}
