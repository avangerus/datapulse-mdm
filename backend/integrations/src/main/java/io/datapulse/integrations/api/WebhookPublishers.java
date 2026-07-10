package io.datapulse.integrations.api;

import io.datapulse.integrations.internal.HttpWebhookPublisher;
import java.time.Duration;

public final class WebhookPublishers {

    private WebhookPublishers() {
    }

    public static WebhookPublisher http(Duration timeout) {
        return new HttpWebhookPublisher(timeout);
    }
}
