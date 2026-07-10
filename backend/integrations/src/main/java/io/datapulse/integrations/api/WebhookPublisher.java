package io.datapulse.integrations.api;

import io.datapulse.delivery.api.EventEnvelope;

public interface WebhookPublisher {

    void publish(String url, EventEnvelope event);

    final class PublicationFailedException extends RuntimeException {

        private static final long serialVersionUID = 1L;

        public PublicationFailedException(String message, Throwable cause) {
            super(message, cause);
        }

        public PublicationFailedException(String message) {
            super(message);
        }
    }
}
