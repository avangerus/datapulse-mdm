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
import io.datapulse.persistence.api.ApprovalReadPort;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.QualityReadPort;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

final class LifecycleServiceTest {

    private static final Instant CALCULATED_AT = Instant.parse("2026-07-09T00:00:00Z");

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
                        "guards", List.of("noCriticalIssues", "validationPassed"), "approvalPolicy", "supplierPublication"))
        ));
        definition.put("approvalPolicies", Map.of(
                "supplierPublication", Map.of("requiredRoles", List.of("data_steward"), "minApprovals", 1)
        ));
        definition.put("quality", List.of(
                Map.of("id", "taxIdRequired", "severity", "critical", "kind", "required", "attribute", "taxId")
        ));
        return EntityModel.parse(definition);
    }

    private static MasterDataReadPort.GoldenRecordView goldenView(UUID entityId, long version) {
        return new MasterDataReadPort.GoldenRecordView(
                entityId, "supplier", version, 1,
                Map.of("legalName", "ООО Альфа", "taxId", "7707083893"),
                "draft", new BigDecimal("0.9"), "current", CALCULATED_AT, List.of()
        );
    }

    private static MasterDataReadPort.LineageEventView calculatedByGoldenWorker(UUID entityId) {
        return new MasterDataReadPort.LineageEventView(
                Instant.parse("2026-07-08T00:00:00Z"), "golden-record.calculated", "master-entity",
                entityId, "golden-worker", "survivorship recalculation", 1L, Map.of()
        );
    }

    private static ApprovalReadPort.ApprovalView approvalBy(String actor, String role) {
        return new ApprovalReadPort.ApprovalView(UUID.randomUUID(), actor, role, "согласовано", Instant.parse("2026-07-09T10:00:00Z"));
    }

    private record Fixture(
            MasterDataReadPort masterData,
            QualityReadPort quality,
            ApprovalReadPort approvals,
            ModelService models,
            CommandGateway gateway,
            LifecycleService service,
            TenantId tenantId,
            UUID entityId
    ) {
        static Fixture create() {
            var masterData = mock(MasterDataReadPort.class);
            var quality = mock(QualityReadPort.class);
            var approvals = mock(ApprovalReadPort.class);
            var models = mock(ModelService.class);
            var gateway = mock(CommandGateway.class);
            var tenantId = new TenantId(UUID.randomUUID());
            var entityId = UUID.randomUUID();
            when(models.publishedModel(tenantId, "supplier")).thenReturn(Optional.of(model()));
            when(gateway.execute(any())).thenReturn(UUID.randomUUID());
            return new Fixture(masterData, quality, approvals, models, gateway,
                    new LifecycleService(masterData, quality, approvals, models, gateway), tenantId, entityId);
        }

        CommandContext contextAs(String actor) {
            return new CommandContext(tenantId, actor, UUID.randomUUID(), UUID.randomUUID(), Instant.now());
        }

        void healthyGolden() {
            when(masterData.latestGolden(tenantId, "supplier", entityId)).thenReturn(Optional.of(goldenView(entityId, 2)));
            when(quality.hasBlockingIssues(tenantId, entityId)).thenReturn(false);
            when(quality.lastQualityEvaluationAt(tenantId, entityId)).thenReturn(Optional.of(CALCULATED_AT.plusSeconds(1)));
            when(masterData.lineage(tenantId, entityId)).thenReturn(List.of(calculatedByGoldenWorker(entityId)));
        }
    }

    @Test
    void publishesWhenGuardsPassAndStoredApprovalSatisfiesThePolicy() {
        var fixture = Fixture.create();
        fixture.healthyGolden();
        when(fixture.approvals().approvals(fixture.tenantId(), fixture.entityId(), "publish", 2))
                .thenReturn(List.of(approvalBy("steward-2", "data_steward")));

        fixture.service().transition(fixture.contextAs("steward-1"), UUID.randomUUID(), "supplier", fixture.entityId(), "publish", 2, "причина");

        var captor = ArgumentCaptor.forClass(CommandGateway.Command.class);
        verify(fixture.gateway()).execute(captor.capture());
        assertEquals("publish-golden-record", captor.getValue().operation());
        assertEquals(2L, captor.getValue().payload().get("baseVersion"));
    }

    @Test
    void missingStoredApprovalRejectsTheTransition() {
        var fixture = Fixture.create();
        fixture.healthyGolden();
        when(fixture.approvals().approvals(fixture.tenantId(), fixture.entityId(), "publish", 2)).thenReturn(List.of());

        var exception = assertThrows(TransitionRejectedException.class,
                () -> fixture.service().transition(fixture.contextAs("steward-1"), UUID.randomUUID(), "supplier", fixture.entityId(), "publish", 2, "причина"));
        assertEquals(true, exception.getMessage().contains("supplierPublication"));
    }

    @Test
    void approvalWithWrongRoleDoesNotSatisfyThePolicy() {
        var fixture = Fixture.create();
        fixture.healthyGolden();
        when(fixture.approvals().approvals(fixture.tenantId(), fixture.entityId(), "publish", 2))
                .thenReturn(List.of(approvalBy("editor-2", "data_editor")));

        assertThrows(TransitionRejectedException.class,
                () -> fixture.service().transition(fixture.contextAs("steward-1"), UUID.randomUUID(), "supplier", fixture.entityId(), "publish", 2, "причина"));
    }

    @Test
    void approvalByTheDataAuthorDoesNotCount() {
        var fixture = Fixture.create();
        fixture.healthyGolden();
        when(fixture.approvals().approvals(fixture.tenantId(), fixture.entityId(), "publish", 2))
                .thenReturn(List.of(approvalBy("golden-worker", "data_steward")));

        assertThrows(TransitionRejectedException.class,
                () -> fixture.service().transition(fixture.contextAs("steward-1"), UUID.randomUUID(), "supplier", fixture.entityId(), "publish", 2, "причина"));
    }

    @Test
    void staleQualityEvaluationFailsValidationPassedGuard() {
        var fixture = Fixture.create();
        fixture.healthyGolden();
        when(fixture.quality().lastQualityEvaluationAt(fixture.tenantId(), fixture.entityId()))
                .thenReturn(Optional.of(CALCULATED_AT.minusSeconds(60)));
        when(fixture.approvals().approvals(fixture.tenantId(), fixture.entityId(), "publish", 2))
                .thenReturn(List.of(approvalBy("steward-2", "data_steward")));

        var exception = assertThrows(TransitionRejectedException.class,
                () -> fixture.service().transition(fixture.contextAs("steward-1"), UUID.randomUUID(), "supplier", fixture.entityId(), "publish", 2, "причина"));
        assertEquals(true, exception.getMessage().contains("validationPassed"));
    }

    @Test
    void blockingQualityIssuesRejectTheTransition() {
        var fixture = Fixture.create();
        fixture.healthyGolden();
        when(fixture.quality().hasBlockingIssues(fixture.tenantId(), fixture.entityId())).thenReturn(true);
        when(fixture.approvals().approvals(fixture.tenantId(), fixture.entityId(), "publish", 2))
                .thenReturn(List.of(approvalBy("steward-2", "data_steward")));

        assertThrows(TransitionRejectedException.class,
                () -> fixture.service().transition(fixture.contextAs("steward-1"), UUID.randomUUID(), "supplier", fixture.entityId(), "publish", 2, "причина"));
    }

    @Test
    void staleBaseVersionRejectsTheTransition() {
        var fixture = Fixture.create();
        when(fixture.masterData().latestGolden(fixture.tenantId(), "supplier", fixture.entityId()))
                .thenReturn(Optional.of(goldenView(fixture.entityId(), 3)));

        assertThrows(TransitionRejectedException.class,
                () -> fixture.service().transition(fixture.contextAs("steward-1"), UUID.randomUUID(), "supplier", fixture.entityId(), "publish", 2, "причина"));
    }

    @Test
    void executorsOwnApprovalDoesNotSatisfyTheQuorum() {
        var fixture = Fixture.create();
        fixture.healthyGolden();
        when(fixture.approvals().approvals(fixture.tenantId(), fixture.entityId(), "publish", 2))
                .thenReturn(List.of(approvalBy("steward-1", "data_steward")));

        var exception = assertThrows(TransitionRejectedException.class,
                () -> fixture.service().transition(fixture.contextAs("steward-1"), UUID.randomUUID(), "supplier", fixture.entityId(), "publish", 2, "причина"));
        assertEquals(true, exception.getMessage().contains("supplierPublication"));
    }

    @Test
    void approveRecordsAPersistentApprovalWithAPolicyRole() {
        var fixture = Fixture.create();
        when(fixture.masterData().latestGolden(fixture.tenantId(), "supplier", fixture.entityId()))
                .thenReturn(Optional.of(goldenView(fixture.entityId(), 2)));
        fixture.service().approve(fixture.contextAs("steward-2"), Set.of("data_steward"), UUID.randomUUID(),
                "supplier", fixture.entityId(), "publish", 2, "проверено");

        var captor = ArgumentCaptor.forClass(CommandGateway.Command.class);
        verify(fixture.gateway()).execute(captor.capture());
        assertEquals("record-lifecycle-approval", captor.getValue().operation());
        assertEquals("data_steward", captor.getValue().payload().get("approverRole"));
    }

    @Test
    void approveWithoutARequiredRoleIsRejected() {
        var fixture = Fixture.create();
        when(fixture.masterData().latestGolden(fixture.tenantId(), "supplier", fixture.entityId()))
                .thenReturn(Optional.of(goldenView(fixture.entityId(), 2)));
        assertThrows(TransitionRejectedException.class,
                () -> fixture.service().approve(fixture.contextAs("editor-1"), Set.of("data_editor"), UUID.randomUUID(),
                        "supplier", fixture.entityId(), "publish", 2, "хочу согласовать"));
    }

    @Test
    void approveForANonExistentGoldenVersionIsRejected() {
        var fixture = Fixture.create();
        when(fixture.masterData().latestGolden(fixture.tenantId(), "supplier", fixture.entityId()))
                .thenReturn(Optional.of(goldenView(fixture.entityId(), 2)));
        assertThrows(TransitionRejectedException.class,
                () -> fixture.service().approve(fixture.contextAs("steward-2"), Set.of("data_steward"), UUID.randomUUID(),
                        "supplier", fixture.entityId(), "publish", 5, "будущая версия"));
    }
}
