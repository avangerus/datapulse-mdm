package io.datapulse.persistence.api;

import io.datapulse.persistence.internal.Db;

public final class PersistenceFactory {

    private PersistenceFactory() {
    }

    public static Persistence create(String url, String user, String password, int poolSize) {
        return new Persistence(new Db(url, user, password, poolSize));
    }
}
