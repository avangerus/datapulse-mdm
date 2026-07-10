module io.datapulse.integrations {
    requires transitive io.datapulse.kernel;
    requires transitive io.datapulse.controlplane;
    requires transitive io.datapulse.sourcedata;
    requires transitive io.datapulse.masterdata;
    requires transitive io.datapulse.delivery;
    requires java.net.http;
    exports io.datapulse.integrations.api;
}

