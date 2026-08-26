package io.datapulse.application.worker;

/**
 * Publication delivery is enabled but no webhook endpoint is configured. This is a deployment
 * configuration defect, not an event defect: it must be visible (backlog/alert) and must NOT spend
 * the event retry budget (audit A5 remediation: silence must not look like success).
 */
public final class PublicationNotConfiguredException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    public PublicationNotConfiguredException(String message) {
        super(message);
    }
}
