module io.datapulse.persistence {
    requires transitive io.datapulse.kernel;
    requires io.datapulse.controlplane;
    requires io.datapulse.sourcedata;
    requires io.datapulse.identity;
    requires io.datapulse.masterdata;
    requires io.datapulse.governance;
    requires transitive io.datapulse.delivery;
    requires java.sql;
    exports io.datapulse.persistence.api;
}
