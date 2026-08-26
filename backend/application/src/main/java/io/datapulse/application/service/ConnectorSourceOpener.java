package io.datapulse.application.service;

import io.datapulse.connectors.api.FileContent;
import io.datapulse.connectors.api.FilePullRequest;
import io.datapulse.connectors.api.FilePullTransport;
import io.datapulse.connectors.api.PullRequest;
import io.datapulse.connectors.api.PullResult;
import io.datapulse.connectors.api.PullTransport;
import io.datapulse.connectors.api.RestPullRequest;
import io.datapulse.connectors.api.RestPullTransport;
import io.datapulse.connectors.api.S3FilePullRequest;
import io.datapulse.connectors.api.S3PullTransport;
import io.datapulse.connectors.api.SmbFilePullRequest;
import io.datapulse.connectors.api.SmbPullTransport;
import java.util.Map;
import org.springframework.stereotype.Component;

/**
 * Opens a live pull result for one connector source. Shared by the ingestion worker and the
 * read-only preview endpoint, so both paths use exactly the same transport configuration and
 * fail in the same way. The opened result must be closed by the caller.
 */
@Component
public class ConnectorSourceOpener {

    private final PullTransport transport;
    private final FilePullTransport fileTransport;
    private final S3PullTransport s3Transport;
    private final SmbPullTransport smbTransport;
    private final RestPullTransport restTransport;
    private final ConnectorSecrets secrets;

    public ConnectorSourceOpener(
            PullTransport transport,
            FilePullTransport fileTransport,
            S3PullTransport s3Transport,
            SmbPullTransport smbTransport,
            RestPullTransport restTransport,
            ConnectorSecrets secrets
    ) {
        this.transport = transport;
        this.fileTransport = fileTransport;
        this.s3Transport = s3Transport;
        this.smbTransport = smbTransport;
        this.restTransport = restTransport;
        this.secrets = secrets;
    }

    public PullResult open(String connectionType, Map<?, ?> config) throws Exception {
        if ("jdbc-pull".equals(connectionType)) {
            var jdbcUrl = text(config, "jdbcUrl");
            var username = text(config, "username");
            var secretRef = text(config, "secretRef");
            var query = text(config, "query");
            return transport.pull(new PullRequest(jdbcUrl, username, secrets.resolve(secretRef), query));
        }
        if ("rest-api".equals(connectionType)) {
            var url = text(config, "url");
            var secretRef = text(config, "secretRef");
            var arrayPath = text(config, "arrayPath", null);
            var nextPagePath = text(config, "nextPagePath", null);
            return restTransport.pull(new RestPullRequest(url, secrets.resolve(secretRef), arrayPath, nextPagePath));
        }
        if ("file-sftp".equals(connectionType)) {
            var host = text(config, "host");
            var port = integer(config, "port", 22);
            var username = text(config, "username");
            var secretRef = text(config, "secretRef");
            var remotePath = text(config, "remotePath");
            return fileTransport.pull(new FilePullRequest(
                    host,
                    port,
                    username,
                    secrets.resolve(secretRef),
                    remotePath,
                    fileContent(config)
            ));
        }
        if ("file-smb".equals(connectionType)) {
            var host = text(config, "host");
            var port = integer(config, "port", 445);
            var share = text(config, "share");
            var username = text(config, "username");
            var secretRef = text(config, "secretRef");
            var remotePath = text(config, "remotePath");
            return smbTransport.pull(new SmbFilePullRequest(
                    host,
                    port,
                    share,
                    remotePath,
                    username,
                    secrets.resolve(secretRef),
                    fileContent(config)
            ));
        }
        var endpoint = text(config, "endpoint");
        var region = text(config, "region", null);
        var bucket = text(config, "bucket");
        var objectKey = text(config, "objectKey");
        var accessKey = text(config, "accessKey");
        var secretRef = text(config, "secretRef");
        return s3Transport.pull(new S3FilePullRequest(
                endpoint,
                region,
                bucket,
                objectKey,
                accessKey,
                secrets.resolve(secretRef),
                fileContent(config)
        ));
    }

    private static FileContent fileContent(Map<?, ?> config) {
        var format = text(config, "format", "csv");
        if (!"csv".equals(format) && !"tsv".equals(format) && !"xlsx".equals(format)
                && !"json".equals(format) && !"ndjson".equals(format)) {
            throw new ConnectorConfigurationException("unsupported file format: " + format);
        }
        var delimiter = "tsv".equals(format) ? "\t" : text(config, "delimiter", ",");
        var hasHeader = bool(config, "hasHeader", true);
        var sheetName = text(config, "sheetName", null);
        return new FileContent(
                format,
                delimiter.isEmpty() ? '\0' : delimiter.charAt(0),
                hasHeader,
                "xlsx".equals(format) ? sheetName : null
        );
    }

    private static String text(Map<?, ?> map, String key) {
        return text(map, key, null);
    }

    private static String text(Map<?, ?> map, String key, String fallback) {
        var value = map.get(key);
        if (value == null) {
            return fallback;
        }
        if (!(value instanceof String string) || string.isBlank()) {
            throw new ConnectorConfigurationException("transport config field " + key + " is required");
        }
        return string;
    }

    private static int integer(Map<?, ?> map, String key, int fallback) {
        var value = map.get(key);
        if (value == null) {
            return fallback;
        }
        if (value instanceof Number number) {
            return number.intValue();
        }
        throw new ConnectorConfigurationException("transport config field " + key + " must be an integer");
    }

    private static boolean bool(Map<?, ?> map, String key, boolean fallback) {
        var value = map.get(key);
        if (value == null) {
            return fallback;
        }
        if (value instanceof Boolean flag) {
            return flag;
        }
        throw new ConnectorConfigurationException("transport config field " + key + " must be a boolean");
    }
}
