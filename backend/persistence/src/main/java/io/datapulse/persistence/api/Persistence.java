package io.datapulse.persistence.api;

import io.datapulse.delivery.api.OutboxReadPort;
import io.datapulse.persistence.internal.Db;
import java.util.List;
import io.datapulse.persistence.internal.JdbcAtomicMutationStore;
import io.datapulse.persistence.internal.JdbcConnectorAbsenceStore;
import io.datapulse.persistence.internal.JdbcConnectorManifestStore;
import io.datapulse.persistence.internal.JdbcChangeReadPort;
import io.datapulse.persistence.internal.JdbcConnectorRunStore;
import io.datapulse.persistence.internal.JdbcConnectorSchedulerPort;
import io.datapulse.persistence.internal.JdbcDeliveryReadPort;
import io.datapulse.persistence.internal.JdbcDeliveryPushPort;
import io.datapulse.persistence.internal.JdbcOpsReadPort;
import io.datapulse.persistence.internal.JdbcIngestionReadPort;
import io.datapulse.persistence.internal.JdbcMasterDataReadPort;
import io.datapulse.persistence.internal.JdbcMasteringPolicyReadPort;
import io.datapulse.persistence.internal.JdbcModelReadPort;
import io.datapulse.persistence.internal.JdbcApprovalReadPort;
import io.datapulse.persistence.internal.JdbcOutboxPort;
import io.datapulse.persistence.internal.JdbcOverrideReadPort;
import io.datapulse.persistence.internal.JdbcPipelineOpsPort;
import io.datapulse.persistence.internal.JdbcQualityReadPort;
import io.datapulse.persistence.internal.JdbcSemanticTokenStore;
import io.datapulse.persistence.internal.JdbcSourceConfigReadPort;
import io.datapulse.persistence.internal.JdbcStructuresReadPort;
import io.datapulse.persistence.internal.JdbcStewardshipReadPort;
import io.datapulse.persistence.internal.JdbcWorkerReadPort;

public final class Persistence implements AutoCloseable {

    private final Db db;
    private final Db workerDb;
    private final AtomicMutationStore mutations;
    private final MasterDataReadPort masterData;
    private final StewardshipReadPort stewardship;
    private final ChangeReadPort changes;
    private final DeliveryReadPort delivery;
    private final DeliveryPushPort deliveryPush;
    private final ModelReadPort models;
    private final IngestionReadPort ingestion;
    private final WorkerReadPort worker;
    private final OutboxReadPort outbox;
    private final QualityReadPort quality;
    private final OverrideReadPort overrides;
    private final ApprovalReadPort approvals;
    private final SourceConfigReadPort sourceConfig;
    private final ConnectorRunStore connectorRuns;
    private final ConnectorAbsenceStore connectorAbsences;
    private final ConnectorManifestStore connectorManifests;
    private final ConnectorSchedulerPort connectorScheduler;
    private final SemanticTokenStore semanticTokens;
    private final OpsReadPort ops;
    private final PipelineOpsPort pipelineOps;
    private final MasteringPolicyReadPort masteringPolicies;
    private final StructuresReadPort structures;

    Persistence(Db db, Db workerDb, int deliveryCleanupChunkRows, int deliveryCleanupMaxChunksPerTick) {
        this.db = db;
        this.workerDb = workerDb;
        this.mutations = new JdbcAtomicMutationStore(db);
        this.masterData = new JdbcMasterDataReadPort(db);
        this.stewardship = new JdbcStewardshipReadPort(db);
        this.changes = new JdbcChangeReadPort(db);
        // Delivery reads run on app_runtime; the bounded retention reclaim/cleanup sweep alone uses
        // app_worker (P3-I3-S3c: transition tombstone + chunked, advisory-lock-free payload cleanup).
        this.delivery = new JdbcDeliveryReadPort(db, workerDb, deliveryCleanupChunkRows, deliveryCleanupMaxChunksPerTick);
        this.deliveryPush = new JdbcDeliveryPushPort(workerDb);
        this.models = new JdbcModelReadPort(db);
        this.ingestion = new JdbcIngestionReadPort(db);
        this.worker = new JdbcWorkerReadPort(db);
        // Only the global cross-tenant worker calls (claim/expire) run on the app_worker pool.
        this.outbox = new JdbcOutboxPort(workerDb);
        this.quality = new JdbcQualityReadPort(db);
        this.overrides = new JdbcOverrideReadPort(db, workerDb);
        this.approvals = new JdbcApprovalReadPort(db);
        this.sourceConfig = new JdbcSourceConfigReadPort(db);
        this.connectorRuns = new JdbcConnectorRunStore(workerDb);
        this.connectorAbsences = new JdbcConnectorAbsenceStore(workerDb);
        this.connectorManifests = new JdbcConnectorManifestStore(workerDb);
        this.connectorScheduler = new JdbcConnectorSchedulerPort(workerDb);
        this.semanticTokens = new JdbcSemanticTokenStore(db);
        // Cross-tenant read-only observability aggregates (V0039) run on the worker pool too.
        this.ops = new JdbcOpsReadPort(workerDb);
        // The operator's quarantine inventory and redrive are tenant-bound and actor-bound, so
        // unlike the fleet-wide ops aggregates they run on the runtime pool.
        this.pipelineOps = new JdbcPipelineOpsPort(db);
        this.masteringPolicies = new JdbcMasteringPolicyReadPort(db);
        this.structures = new JdbcStructuresReadPort(db);
    }

    public AtomicMutationStore mutations() {
        return mutations;
    }

    public MasterDataReadPort masterData() {
        return masterData;
    }

    public StewardshipReadPort stewardship() {
        return stewardship;
    }

    public ChangeReadPort changes() {
        return changes;
    }

    public DeliveryReadPort delivery() {
        return delivery;
    }

    public DeliveryPushPort deliveryPush() {
        return deliveryPush;
    }

    public ModelReadPort models() {
        return models;
    }

    public IngestionReadPort ingestion() {
        return ingestion;
    }

    public WorkerReadPort worker() {
        return worker;
    }

    public OutboxReadPort outbox() {
        return outbox;
    }

    public QualityReadPort quality() {
        return quality;
    }

    public PipelineOpsPort pipelineOps() {
        return pipelineOps;
    }

    public MasteringPolicyReadPort masteringPolicies() {
        return masteringPolicies;
    }

    public StructuresReadPort structures() {
        return structures;
    }

    public OverrideReadPort overrides() {
        return overrides;
    }

    public ApprovalReadPort approvals() {
        return approvals;
    }

    public SourceConfigReadPort sourceConfig() {
        return sourceConfig;
    }

    public ConnectorRunStore connectorRuns() {
        return connectorRuns;
    }

    public ConnectorAbsenceStore connectorAbsences() {
        return connectorAbsences;
    }

    public ConnectorManifestStore connectorManifests() {
        return connectorManifests;
    }

    public ConnectorSchedulerPort connectorScheduler() {
        return connectorScheduler;
    }

    public SemanticTokenStore semanticTokens() {
        return semanticTokens;
    }

    public OpsReadPort ops() {
        return ops;
    }

    /** Observability snapshots of both pools (runtime first, worker second). */
    public List<PoolStats> poolStats() {
        return List.of(db.stats(), workerDb.stats());
    }

    /** Fresh out-of-pool SELECT 1 on the runtime credentials; throws when the database is unreachable. */
    public void probeRuntimeDatabase() {
        db.probe();
    }

    /** Fresh out-of-pool SELECT 1 on the worker credentials; throws when the database is unreachable. */
    public void probeWorkerDatabase() {
        workerDb.probe();
    }

    Db db() {
        return db;
    }

    @Override
    public void close() {
        try {
            db.close();
        } finally {
            workerDb.close();
        }
    }
}
