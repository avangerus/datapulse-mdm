module io.datapulse.governance {
    requires transitive io.datapulse.kernel;
    requires transitive io.datapulse.controlplane;
    requires transitive io.datapulse.identity;
    requires transitive io.datapulse.masterdata;
    exports io.datapulse.governance.api;
}

