module io.datapulse.delivery {
    requires transitive io.datapulse.kernel;
    requires transitive io.datapulse.controlplane;
    requires transitive io.datapulse.masterdata;
    exports io.datapulse.delivery.api;
}

