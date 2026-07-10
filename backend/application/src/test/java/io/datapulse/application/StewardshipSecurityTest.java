package io.datapulse.application;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.jwt;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import io.datapulse.application.config.SecurityConfig;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.web.RequestContexts;
import io.datapulse.application.web.StewardshipController;
import io.datapulse.persistence.api.Page;
import io.datapulse.persistence.api.StewardshipReadPort;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.Mockito;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

@WebMvcTest(StewardshipController.class)
@Import({SecurityConfig.class, RequestContexts.class})
@TestPropertySource(properties = {
        "datapulse.security.tenant-claim=tenant_id",
        "OIDC_ISSUER_URI=https://identity.invalid",
        "DB_URL=jdbc:disabled",
        "DB_PASSWORD=dummy_pw",
        "PIPELINE_ENABLED=false"
})
final class StewardshipSecurityTest {

    private static final String TENANT = "11111111-1111-1111-1111-111111111111";

    @Autowired
    private MockMvc mockMvc;

    @MockitoBean
    private CommandGateway gateway;

    @MockitoBean
    private StewardshipReadPort stewardship;

    @MockitoBean
    private JwtDecoder jwtDecoder;

    @BeforeEach
    void stubPorts() {
        Mockito.when(stewardship.listMatchCases(any(), any(), anyInt(), anyInt()))
                .thenReturn(new Page<>(List.of(), Optional.empty()));
        Mockito.when(gateway.execute(any())).thenReturn(UUID.randomUUID());
    }

    @Test
    void anonymousRequestIsUnauthorized() throws Exception {
        mockMvc.perform(get("/api/v1/match-cases"))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void missingScopeIsForbidden() throws Exception {
        mockMvc.perform(get("/api/v1/match-cases")
                        .with(jwt().jwt(jwt -> jwt.claim("tenant_id", TENANT))))
                .andExpect(status().isForbidden());
    }

    @Test
    void readScopeListsMatchCases() throws Exception {
        mockMvc.perform(get("/api/v1/match-cases")
                        .with(jwt()
                                .authorities(new org.springframework.security.core.authority.SimpleGrantedAuthority("SCOPE_mdm:read"))
                                .jwt(jwt -> jwt.claim("tenant_id", TENANT))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items").isArray());
    }

    @Test
    void mergeWithoutIdempotencyKeyIsRejected() throws Exception {
        mockMvc.perform(post("/api/v1/match-cases/{id}/merge", UUID.randomUUID())
                        .with(jwt()
                                .authorities(new org.springframework.security.core.authority.SimpleGrantedAuthority("SCOPE_mdm:steward"))
                                .jwt(jwt -> jwt.claim("tenant_id", TENANT)))
                        .contentType("application/json")
                        .content("{\"reason\":\"проверка\"}"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void tokenWithoutTenantClaimIsForbidden() throws Exception {
        mockMvc.perform(get("/api/v1/match-cases")
                        .with(jwt().authorities(new org.springframework.security.core.authority.SimpleGrantedAuthority("SCOPE_mdm:read"))))
                .andExpect(status().isForbidden());
    }
}
