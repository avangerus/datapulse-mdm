package io.datapulse.application;

import static org.hamcrest.Matchers.hasSize;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.jwt;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import io.datapulse.application.config.SecurityConfig;
import io.datapulse.application.web.PipelineController;
import io.datapulse.application.web.RequestContexts;
import io.datapulse.persistence.api.PipelineOpsPort;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.Mockito;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

/**
 * Redrive is the one lever that puts abandoned work back into the pipeline, so every rejection
 * path is asserted to have ZERO side effects, not merely the right status code. The port is a
 * mock: if authority were ever checked after the call instead of before it, {@code never()} fails
 * even though the HTTP status would still look correct.
 */
@WebMvcTest(PipelineController.class)
@Import({SecurityConfig.class, RequestContexts.class})
@TestPropertySource(properties = {
        "datapulse.security.tenant-claim=tenant_id",
        "OIDC_ISSUER_URI=https://identity.invalid",
        "DB_URL=jdbc:disabled",
        "DB_PASSWORD=dummy_pw",
        "PIPELINE_ENABLED=false"
})
final class PipelineSecurityTest {

    private static final String TENANT = "11111111-1111-1111-1111-111111111111";

    @Autowired
    private MockMvc mockMvc;

    @MockitoBean
    private PipelineOpsPort pipelineOps;

    @MockitoBean
    private JwtDecoder jwtDecoder;

    private static SimpleGrantedAuthority configure() {
        return new SimpleGrantedAuthority("SCOPE_mdm:configure");
    }

    private static String redrivePath() {
        return "/api/v1/pipeline/quarantine/" + UUID.randomUUID() + "/redrive";
    }

    @BeforeEach
    void stubPorts() {
        Mockito.when(pipelineOps.listQuarantine(any(), anyString(), anyInt(), any(), anyBoolean()))
                .thenReturn(new PipelineOpsPort.QuarantinePage(List.of(), null));
        Mockito.when(pipelineOps.redrive(any(), any(), anyString(), anyString(), anyString(), any()))
                .thenReturn(UUID.randomUUID());
    }

    // ------------------------------------------------------------------ inventory

    @Test
    void anonymousInventoryIsUnauthorized() throws Exception {
        mockMvc.perform(get("/api/v1/pipeline/quarantine"))
                .andExpect(status().isUnauthorized());

        verify(pipelineOps, never()).listQuarantine(any(), anyString(), anyInt(), any(), anyBoolean());
    }

    @Test
    void stewardScopeCannotReadTheOperatorInventory() throws Exception {
        // Daily stewardship is a different contour from administrative operation of the platform.
        mockMvc.perform(get("/api/v1/pipeline/quarantine")
                        .with(jwt()
                                .authorities(new SimpleGrantedAuthority("SCOPE_mdm:steward"))
                                .jwt(jwt -> jwt.claim("tenant_id", TENANT))))
                .andExpect(status().isForbidden());

        verify(pipelineOps, never()).listQuarantine(any(), anyString(), anyInt(), any(), anyBoolean());
    }

    @Test
    void configureScopeReadsTheInventory() throws Exception {
        mockMvc.perform(get("/api/v1/pipeline/quarantine")
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT))))
                .andExpect(status().isOk());
    }

    @Test
    void realmRoleClaimProvidesTheDatabaseRoleMappingUsedByRedrive() throws Exception {
        mockMvc.perform(post(redrivePath())
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT)
                                .claim("scope", "")
                                .claim("realm_roles", List.of("mdm:configure"))))
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .header("X-Correlation-Id", UUID.randomUUID().toString())
                        .contentType("application/json")
                        .content("{\"consumer\":\"matching\",\"reason\":\"модель исправлена\"}"))
                .andExpect(status().isAccepted());

        verify(pipelineOps).redrive(any(), any(), anyString(), anyString(), anyString(), any());
    }

    @Test
    void inventoryWithoutTenantClaimIsForbidden() throws Exception {
        mockMvc.perform(get("/api/v1/pipeline/quarantine")
                        .with(jwt().authorities(configure())))
                .andExpect(status().isForbidden());

        verify(pipelineOps, never()).listQuarantine(any(), anyString(), anyInt(), any(), anyBoolean());
    }

    @Test
    void anUnboundedInventoryRequestIsRejected() throws Exception {
        mockMvc.perform(get("/api/v1/pipeline/quarantine?limit=100000")
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT))))
                .andExpect(status().isBadRequest());

        verify(pipelineOps, never()).listQuarantine(any(), anyString(), anyInt(), any(), anyBoolean());
    }

    @Test
    void malformedPageTokenIsRejectedBeforeThePersistencePort() throws Exception {
        mockMvc.perform(get("/api/v1/pipeline/quarantine?limit=1&pageToken=not-a-cursor")
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT))))
                .andExpect(status().isBadRequest());

        verify(pipelineOps, never()).listQuarantine(any(), anyString(), anyInt(), any());
    }

    @Test
    void inventoryReturnsAStablePageEnvelopeAndOpaqueCursor() throws Exception {
        var eventId = UUID.randomUUID();
        var cursor = new PipelineOpsPort.QuarantineCursor(
                Instant.parse("2026-08-03T10:15:30Z"), UUID.randomUUID(), "matching");
        var event = new PipelineOpsPort.QuarantinedEvent(
                eventId, "matching", "source-record.received.v1", "source-record", UUID.randomUUID(),
                UUID.randomUUID(), Instant.parse("2026-08-03T10:00:00Z"), cursor.quarantinedAt(), 6,
                "event:55000", "event", 0);
        Mockito.when(pipelineOps.listQuarantine(any(), anyString(), anyInt(), any(), anyBoolean()))
                .thenReturn(new PipelineOpsPort.QuarantinePage(List.of(event), cursor));

        mockMvc.perform(get("/api/v1/pipeline/quarantine?limit=1")
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items", hasSize(1)))
                .andExpect(jsonPath("$.items[0].eventId").value(eventId.toString()))
                .andExpect(jsonPath("$.items[0].failureClass").value("event"))
                .andExpect(jsonPath("$.nextPageToken").isString());
    }

    @Test
    void configureOnlyInventoryOmitsBusinessReferenceAndDoesNotRequestEnrichment() throws Exception {
        var event = quarantinedSourceEvent(new PipelineOpsPort.BusinessReference(
                "ERP (erp) · 42", "Исходная запись", null));
        Mockito.when(pipelineOps.listQuarantine(any(), anyString(), anyInt(), any(), anyBoolean()))
                .thenReturn(new PipelineOpsPort.QuarantinePage(List.of(event), null));

        mockMvc.perform(get("/api/v1/pipeline/quarantine")
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items[0].businessReference").doesNotExist());

        verify(pipelineOps).listQuarantine(any(), anyString(), anyInt(), any(), org.mockito.ArgumentMatchers.eq(false));
    }

    @Test
    void rawReadScopeEnrichesBusinessReference() throws Exception {
        var event = quarantinedSourceEvent(new PipelineOpsPort.BusinessReference(
                "ERP (erp) · 42", "Исходная запись", null));
        Mockito.when(pipelineOps.listQuarantine(any(), anyString(), anyInt(), any(), anyBoolean()))
                .thenReturn(new PipelineOpsPort.QuarantinePage(List.of(event), null));

        mockMvc.perform(get("/api/v1/pipeline/quarantine")
                        .with(jwt().authorities(configure(), new SimpleGrantedAuthority("SCOPE_mdm:read"))
                                .jwt(jwt -> jwt.claim("tenant_id", TENANT).claim("scope", "mdm:read"))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items[0].businessReference.label").value("ERP (erp) · 42"))
                .andExpect(jsonPath("$.items[0].businessReference.context").value("Исходная запись"));

        verify(pipelineOps).listQuarantine(any(), anyString(), anyInt(), any(), org.mockito.ArgumentMatchers.eq(true));
    }

    private static PipelineOpsPort.QuarantinedEvent quarantinedSourceEvent(PipelineOpsPort.BusinessReference reference) {
        return new PipelineOpsPort.QuarantinedEvent(
                UUID.randomUUID(), "matching", "source-record.received.v1", "source-record", UUID.randomUUID(),
                UUID.randomUUID(), Instant.parse("2026-08-03T10:00:00Z"), Instant.parse("2026-08-03T10:15:30Z"), 6,
                "event:55000", "event", 0, reference);
    }

    // ------------------------------------------------------------------ redrive

    @Test
    void anonymousRedriveIsUnauthorizedWithNoSideEffect() throws Exception {
        mockMvc.perform(post(redrivePath())
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .header("X-Correlation-Id", UUID.randomUUID().toString())
                        .contentType("application/json")
                        .content("{\"consumer\":\"matching\",\"reason\":\"причина устранена\"}"))
                .andExpect(status().isUnauthorized());

        verify(pipelineOps, never()).redrive(any(), any(), anyString(), anyString(), anyString(), any());
    }

    @Test
    void stewardScopeCannotRedriveAndTouchesNothing() throws Exception {
        mockMvc.perform(post(redrivePath())
                        .with(jwt()
                                .authorities(new SimpleGrantedAuthority("SCOPE_mdm:steward"))
                                .jwt(jwt -> jwt.claim("tenant_id", TENANT)))
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .header("X-Correlation-Id", UUID.randomUUID().toString())
                        .contentType("application/json")
                        .content("{\"consumer\":\"matching\",\"reason\":\"причина устранена\"}"))
                .andExpect(status().isForbidden());

        verify(pipelineOps, never()).redrive(any(), any(), anyString(), anyString(), anyString(), any());
    }

    @Test
    void ingestScopeCannotRedriveAndTouchesNothing() throws Exception {
        mockMvc.perform(post(redrivePath())
                        .with(jwt()
                                .authorities(new SimpleGrantedAuthority("SCOPE_mdm:ingest"))
                                .jwt(jwt -> jwt.claim("tenant_id", TENANT)))
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .header("X-Correlation-Id", UUID.randomUUID().toString())
                        .contentType("application/json")
                        .content("{\"consumer\":\"matching\",\"reason\":\"причина устранена\"}"))
                .andExpect(status().isForbidden());

        verify(pipelineOps, never()).redrive(any(), any(), anyString(), anyString(), anyString(), any());
    }

    @Test
    void redriveWithoutIdempotencyKeyIsRejected() throws Exception {
        mockMvc.perform(post(redrivePath())
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT)
                                .claim("scope", "mdm:configure")))
                        .header("X-Correlation-Id", UUID.randomUUID().toString())
                        .contentType("application/json")
                        .content("{\"consumer\":\"matching\",\"reason\":\"причина устранена\"}"))
                .andExpect(status().isBadRequest());

        verify(pipelineOps, never()).redrive(any(), any(), anyString(), anyString(), anyString(), any());
    }

    @Test
    void redriveWithoutAReasonIsRejected() throws Exception {
        // The reason is what makes the audit row worth reading; an empty one is not a redrive.
        mockMvc.perform(post(redrivePath())
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT)
                                .claim("scope", "mdm:configure")))
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .header("X-Correlation-Id", UUID.randomUUID().toString())
                        .contentType("application/json")
                        .content("{\"consumer\":\"matching\",\"reason\":\"\"}"))
                .andExpect(status().isBadRequest());

        verify(pipelineOps, never()).redrive(any(), any(), anyString(), anyString(), anyString(), any());
    }

    @Test
    void redriveWithoutANamedConsumerIsRejected() throws Exception {
        // A redrive targets exactly one consumer; "all of them" is not an option the API offers.
        mockMvc.perform(post(redrivePath())
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT)
                                .claim("scope", "mdm:configure")))
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .header("X-Correlation-Id", UUID.randomUUID().toString())
                        .contentType("application/json")
                        .content("{\"reason\":\"причина устранена\"}"))
                .andExpect(status().isBadRequest());

        verify(pipelineOps, never()).redrive(any(), any(), anyString(), anyString(), anyString(), any());
    }

    @Test
    void configureScopeRedrivesOneConsumer() throws Exception {
        mockMvc.perform(post(redrivePath())
                        .with(jwt().authorities(configure()).jwt(jwt -> jwt.claim("tenant_id", TENANT)
                                .claim("scope", "mdm:configure")))
                        .header("Idempotency-Key", UUID.randomUUID().toString())
                        .header("X-Correlation-Id", UUID.randomUUID().toString())
                        .contentType("application/json")
                        .content("{\"consumer\":\"matching\",\"reason\":\"модель исправлена\"}"))
                .andExpect(status().isAccepted());

        verify(pipelineOps).redrive(any(), any(), anyString(), anyString(), anyString(), any());
    }
}
