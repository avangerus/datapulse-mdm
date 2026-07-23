package io.datapulse.persistence.api;

import io.datapulse.persistence.internal.Db;

public final class PersistenceFactory {

    private PersistenceFactory() {
    }

    public static Persistence create(
            String url, String user, String password, int poolSize,
            String workerUrl, String workerUser, String workerPassword, int workerPoolSize,
            int deliveryCleanupChunkRows, int deliveryCleanupMaxChunksPerTick) {
        Db db = null;
        try {
            db = new Db("runtime", url, user, password, poolSize);
            return new Persistence(db, new Db("worker", workerUrl, workerUser, workerPassword, workerPoolSize),
                    deliveryCleanupChunkRows, deliveryCleanupMaxChunksPerTick);
        } catch (RuntimeException failure) {
            if (db != null) {
                db.close();
            }
            throw failure;
        }
    }
}
