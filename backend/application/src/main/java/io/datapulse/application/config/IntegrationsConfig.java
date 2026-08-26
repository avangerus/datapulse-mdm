package io.datapulse.application.config;

import io.datapulse.integrations.api.WebhookPublisher;
import io.datapulse.integrations.api.WebhookPublishers;
import io.datapulse.integrations.api.EmbeddingProvider;
import io.datapulse.integrations.api.EmbeddingProviders;
import io.datapulse.connectors.api.PullTransport;
import io.datapulse.connectors.api.PullTransports;
import io.datapulse.connectors.api.RestPullTransport;
import io.datapulse.connectors.api.RestPullTransports;
import io.datapulse.connectors.api.FilePullTransport;
import io.datapulse.connectors.api.FilePullTransports;
import io.datapulse.connectors.api.FilePushTransport;
import io.datapulse.connectors.api.FilePushTransports;
import io.datapulse.connectors.api.JdbcWriteTransport;
import io.datapulse.connectors.api.JdbcWriteTransports;
import io.datapulse.connectors.api.S3PullTransport;
import io.datapulse.connectors.api.S3PullTransports;
import io.datapulse.connectors.api.S3PushTransport;
import io.datapulse.connectors.api.S3PushTransports;
import io.datapulse.connectors.api.SmbPullTransport;
import io.datapulse.connectors.api.SmbPullTransports;
import io.datapulse.connectors.api.SmbPushTransport;
import io.datapulse.connectors.api.SmbPushTransports;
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

    // W5: Community-local deterministic embedding (no network). A heavier model is a second
    // implementation of the same port (T10); the feature is off until the proposed pgvector
    // stack is enabled (SEMANTIC_RECALL_ENABLED).
    @Bean
    EmbeddingProvider embeddingProvider() {
        return EmbeddingProviders.ngramHash();
    }

    @Bean
    PullTransport jdbcPullTransport() {
        return PullTransports.jdbc();
    }

    @Bean
    RestPullTransport restPullTransport() {
        return RestPullTransports.rest();
    }

    @Bean
    FilePullTransport sftpFilePullTransport() {
        return FilePullTransports.sftp();
    }

    @Bean
    S3PullTransport s3PullTransport() {
        return S3PullTransports.s3();
    }

    @Bean
    SmbPullTransport smbPullTransport() {
        return SmbPullTransports.smb();
    }

    @Bean
    SmbPushTransport smbPushTransport() {
        return SmbPushTransports.smb();
    }

    @Bean
    FilePushTransport sftpFilePushTransport() {
        return FilePushTransports.sftp();
    }

    @Bean
    S3PushTransport s3PushTransport() {
        return S3PushTransports.s3();
    }

    @Bean
    JdbcWriteTransport jdbcWriteTransport() {
        return JdbcWriteTransports.jdbc();
    }
}
