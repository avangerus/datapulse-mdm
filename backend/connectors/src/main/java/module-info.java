module io.datapulse.connectors {
    requires transitive io.datapulse.kernel;
    requires java.sql;
    requires java.xml;
    requires java.net.http;
    requires com.fasterxml.jackson.databind;
    exports io.datapulse.connectors.api;
}
