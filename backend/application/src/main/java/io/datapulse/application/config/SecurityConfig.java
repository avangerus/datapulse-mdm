package io.datapulse.application.config;

import java.util.ArrayList;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter;
import org.springframework.security.oauth2.server.resource.authentication.JwtGrantedAuthoritiesConverter;
import org.springframework.security.web.SecurityFilterChain;

@Configuration
@EnableWebSecurity
@EnableMethodSecurity
public class SecurityConfig {

    @Bean
    SecurityFilterChain securityFilterChain(HttpSecurity http, JwtAuthenticationConverter jwtAuthenticationConverter) throws Exception {
        return http
                .csrf(csrf -> csrf.disable())
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers("/actuator/health/**", "/actuator/info", "/actuator/prometheus").permitAll()
                        .anyRequest().authenticated())
                .oauth2ResourceServer(oauth2 -> oauth2.jwt(jwt -> jwt.jwtAuthenticationConverter(jwtAuthenticationConverter)))
                .build();
    }

    /**
     * Authorities come from the OAuth {@code scope} claim (SCOPE_*) as usual, PLUS any {@code mdm:*}
     * realm role carried in the {@code realm_roles} claim, also mapped to a SCOPE_ authority. This lets a
     * capability like {@code mdm:configure} be granted per user by a server-side realm-role assignment
     * that the browser client cannot influence — a steward without the role is refused by the backend
     * regardless of the frontend or any requested scope. Only {@code mdm:*} roles are mapped, so the
     * default Keycloak realm roles never leak in as authorities.
     */
    @Bean
    JwtAuthenticationConverter jwtAuthenticationConverter() {
        var scopeAuthorities = new JwtGrantedAuthoritiesConverter();
        var converter = new JwtAuthenticationConverter();
        converter.setJwtGrantedAuthoritiesConverter(jwt -> {
            var authorities = new ArrayList<GrantedAuthority>(scopeAuthorities.convert(jwt));
            var realmRoles = jwt.getClaimAsStringList("realm_roles");
            if (realmRoles != null) {
                for (var role : realmRoles) {
                    if (role.startsWith("mdm:")) {
                        authorities.add(new SimpleGrantedAuthority("SCOPE_" + role));
                    }
                }
            }
            return authorities;
        });
        return converter;
    }
}
