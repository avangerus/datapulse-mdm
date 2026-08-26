package io.datapulse.application.config;

import io.datapulse.delivery.api.OutboxReadPort;
import io.datapulse.persistence.api.AtomicMutationStore;
import io.datapulse.persistence.api.ChangeReadPort;
import io.datapulse.persistence.api.DeliveryReadPort;
import io.datapulse.persistence.api.DeliveryPushPort;
import io.datapulse.persistence.api.IngestionReadPort;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.ApprovalReadPort;
import io.datapulse.persistence.api.ConnectorRunStore;
import io.datapulse.persistence.api.ConnectorAbsenceStore;
import io.datapulse.persistence.api.ConnectorManifestStore;
import io.datapulse.persistence.api.ConnectorSchedulerPort;
import io.datapulse.persistence.api.SemanticTokenStore;
import io.datapulse.persistence.api.ModelReadPort;
import io.datapulse.persistence.api.MasteringPolicyReadPort;
import io.datapulse.persistence.api.OpsReadPort;
import io.datapulse.persistence.api.OverrideReadPort;
import io.datapulse.persistence.api.Persistence;
import io.datapulse.persistence.api.PersistenceFactory;
import io.datapulse.persistence.api.QualityReadPort;
import io.datapulse.persistence.api.SourceConfigReadPort;
import io.datapulse.persistence.api.StructuresReadPort;
import io.datapulse.persistence.api.StewardshipReadPort;
import io.datapulse.persistence.api.WorkerReadPort;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class PersistenceConfig {

    @Bean(destroyMethod = "close")
    Persistence persistence(
            @Value("${datapulse.db.url}") String url,
            @Value("${datapulse.db.user}") String user,
            @Value("${datapulse.db.password}") String password,
            @Value("${datapulse.db.pool-size}") int poolSize,
            @Value("${datapulse.db-worker.url}") String workerUrl,
            @Value("${datapulse.db-worker.user}") String workerUser,
            @Value("${datapulse.db-worker.password}") String workerPassword,
            @Value("${datapulse.db-worker.pool-size}") int workerPoolSize,
            @Value("${datapulse.delivery.retention.cleanup-chunk-rows}") int deliveryCleanupChunkRows,
            @Value("${datapulse.delivery.retention.cleanup-max-chunks-per-tick}") int deliveryCleanupMaxChunksPerTick
    ) {
        // Two least-privilege pools: app_runtime for tenant-scoped commands, app_worker for
        // the global cross-tenant pipeline claim/expire functions (V0014 REVOKEs those from
        // app_runtime). The delivery retention cleanup chunk size / per-tick chunk cap (P3-I3-S3c)
        // bound the advisory-lock-free payload-delete sweep the app_worker pool drives each tick.
        return PersistenceFactory.create(url, user, password, poolSize, workerUrl, workerUser, workerPassword, workerPoolSize,
                deliveryCleanupChunkRows, deliveryCleanupMaxChunksPerTick);
    }

    @Bean
    AtomicMutationStore atomicMutationStore(Persistence persistence) {
        return persistence.mutations();
    }

    @Bean
    MasterDataReadPort masterDataReadPort(Persistence persistence) {
        return persistence.masterData();
    }

    @Bean
    StructuresReadPort structuresReadPort(Persistence persistence) {
        return persistence.structures();
    }

    @Bean
    StewardshipReadPort stewardshipReadPort(Persistence persistence) {
        return persistence.stewardship();
    }

    @Bean
    ChangeReadPort changeReadPort(Persistence persistence) {
        return persistence.changes();
    }

    @Bean
    DeliveryReadPort deliveryReadPort(Persistence persistence) {
        return persistence.delivery();
    }

    @Bean
    DeliveryPushPort deliveryPushPort(Persistence persistence) {
        return persistence.deliveryPush();
    }

    @Bean
    ModelReadPort modelReadPort(Persistence persistence) {
        return persistence.models();
    }

    @Bean
    IngestionReadPort ingestionReadPort(Persistence persistence) {
        return persistence.ingestion();
    }

    @Bean
    WorkerReadPort workerReadPort(Persistence persistence) {
        return persistence.worker();
    }

    @Bean
    OutboxReadPort outboxReadPort(Persistence persistence) {
        return persistence.outbox();
    }

    @Bean
    QualityReadPort qualityReadPort(Persistence persistence) {
        return persistence.quality();
    }

    @Bean
    OverrideReadPort overrideReadPort(Persistence persistence) {
        return persistence.overrides();
    }

    @Bean
    ApprovalReadPort approvalReadPort(Persistence persistence) {
        return persistence.approvals();
    }

    @Bean
    SourceConfigReadPort sourceConfigReadPort(Persistence persistence) {
        return persistence.sourceConfig();
    }

    @Bean
    ConnectorRunStore connectorRunStore(Persistence persistence) {
        return persistence.connectorRuns();
    }

    @Bean
    ConnectorAbsenceStore connectorAbsenceStore(Persistence persistence) {
        return persistence.connectorAbsences();
    }

    @Bean
    ConnectorManifestStore connectorManifestStore(Persistence persistence) {
        return persistence.connectorManifests();
    }

    @Bean
    ConnectorSchedulerPort connectorSchedulerPort(Persistence persistence) {
        return persistence.connectorScheduler();
    }

    @Bean
    SemanticTokenStore semanticTokenStore(Persistence persistence) {
        return persistence.semanticTokens();
    }

    @Bean
    OpsReadPort opsReadPort(Persistence persistence) {
        return persistence.ops();
    }

    @Bean
    io.datapulse.persistence.api.PipelineOpsPort pipelineOpsPort(Persistence persistence) {
        return persistence.pipelineOps();
    }

    @Bean
    MasteringPolicyReadPort masteringPolicyReadPort(Persistence persistence) {
        return persistence.masteringPolicies();
    }
}
