module io.datapulse.masterdata {
    requires transitive io.datapulse.kernel;
    requires transitive io.datapulse.controlplane;
    requires transitive io.datapulse.sourcedata;
    requires transitive io.datapulse.identity;
    exports io.datapulse.masterdata.api;
}

