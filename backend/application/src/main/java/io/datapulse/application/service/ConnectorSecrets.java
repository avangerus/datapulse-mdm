package io.datapulse.application.service;

import java.util.Locale;
import org.springframework.stereotype.Component;

/**
 * Resolves a connector secret reference to a value held outside the database and outside the
 * repository (environment). The secret itself never enters the API, audit, logs or transport config.
 */
@Component
public class ConnectorSecrets {

    private static final String PREFIX = "DATAPULSE_CONNECTOR_SECRET_";

    public String resolve(String secretRef) {
        if (secretRef == null || secretRef.isBlank()) {
            throw new ConnectorConfigurationException("secret reference is required for a JDBC pull");
        }
        var envName = PREFIX + secretRef
                .trim()
                .toUpperCase(Locale.ROOT)
                .replaceAll("[^A-Z0-9]+", "_");
        var value = System.getenv(envName);
        if (value == null || value.isEmpty()) {
            throw new ConnectorConfigurationException("connector secret " + secretRef + " is not configured");
        }
        return value;
    }
}
