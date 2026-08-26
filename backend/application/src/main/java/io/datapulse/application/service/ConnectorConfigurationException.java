package io.datapulse.application.service;

/**
 * Configuration- or connector-side failure that belongs to one source object, not to the platform:
 * the pipeline classifier treats it as an event failure so it spends the bounded retry budget and
 * lands in the quarantine the operator can redrive.
 */
public class ConnectorConfigurationException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    public ConnectorConfigurationException(String message) {
        super(message);
    }

    public ConnectorConfigurationException(String message, Throwable cause) {
        super(message, cause);
    }
}
