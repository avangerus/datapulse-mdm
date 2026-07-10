package io.datapulse.application.config;

import io.datapulse.integrations.api.WebhookPublisher;
import io.datapulse.integrations.api.WebhookPublishers;
import java.time.Duration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;

@Configuration
@EnableScheduling
public class IntegrationsConfig {

    @Bean
    WebhookPublisher webhookPublisher() {
        return WebhookPublishers.http(Duration.ofSeconds(10));
    }
}
