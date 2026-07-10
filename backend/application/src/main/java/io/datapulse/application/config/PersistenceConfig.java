package io.datapulse.application.config;

import io.datapulse.delivery.api.OutboxReadPort;
import io.datapulse.persistence.api.AtomicMutationStore;
import io.datapulse.persistence.api.ChangeReadPort;
import io.datapulse.persistence.api.IngestionReadPort;
import io.datapulse.persistence.api.MasterDataReadPort;
import io.datapulse.persistence.api.ApprovalReadPort;
import io.datapulse.persistence.api.ModelReadPort;
import io.datapulse.persistence.api.OverrideReadPort;
import io.datapulse.persistence.api.Persistence;
import io.datapulse.persistence.api.PersistenceFactory;
import io.datapulse.persistence.api.QualityReadPort;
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
            @Value("${datapulse.db.pool-size}") int poolSize
    ) {
        return PersistenceFactory.create(url, user, password, poolSize);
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
    StewardshipReadPort stewardshipReadPort(Persistence persistence) {
        return persistence.stewardship();
    }

    @Bean
    ChangeReadPort changeReadPort(Persistence persistence) {
        return persistence.changes();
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
}
