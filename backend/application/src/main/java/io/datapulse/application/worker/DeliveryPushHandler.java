package io.datapulse.application.worker;

import io.datapulse.application.service.ConnectorConfigurationException;
import io.datapulse.application.service.ConnectorSecrets;
import io.datapulse.connectors.api.FilePushRequest;
import io.datapulse.connectors.api.FilePushTransport;
import io.datapulse.connectors.api.JdbcWriteRequest;
import io.datapulse.connectors.api.JdbcWriteTransport;
import io.datapulse.connectors.api.PullException;
import io.datapulse.connectors.api.S3PushRequest;
import io.datapulse.connectors.api.S3PushTransport;
import io.datapulse.connectors.api.SmbFilePushRequest;
import io.datapulse.connectors.api.SmbPushTransport;
import io.datapulse.delivery.api.ConsumerNames;
import io.datapulse.delivery.api.EventEnvelope;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.DeliveryPushPort;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Component;

/**
 * Pipeline consumer for {@code delivery.push.due.v1}. Reads the validated READY snapshot through
 * the delivery contract, writes it to the configured channel (JDBC replica or SFTP/S3 file
 * export), and records an append-only push attempt. Failures are recorded and rethrown so the
 * existing pipeline budget/quarantine/redrive applies.
 */
@Component
public class DeliveryPushHandler {

    private static final String SUCCEEDED = "succeeded";
    private static final String FAILED = "failed";

    private final DeliveryPushPort push;
    private final FilePushTransport filePush;
    private final S3PushTransport s3Push;
    private final SmbPushTransport smbPush;
    private final JdbcWriteTransport jdbcWrite;
    private final ConnectorSecrets secrets;

    public DeliveryPushHandler(DeliveryPushPort push, FilePushTransport filePush,
                               S3PushTransport s3Push, SmbPushTransport smbPush,
                               JdbcWriteTransport jdbcWrite, ConnectorSecrets secrets) {
        this.push = push;
        this.filePush = filePush;
        this.s3Push = s3Push;
        this.smbPush = smbPush;
        this.jdbcWrite = jdbcWrite;
        this.secrets = secrets;
    }

    public void handle(EventEnvelope event) {
        var tenant = event.tenantId();
        var subscriptionId = parseUuid(event.payload().get("subscriptionId"), "subscriptionId");
        var snapshotId = parseUuid(event.payload().get("snapshotId"), "snapshotId");
        var channel = push.channel(tenant, subscriptionId)
                .orElseThrow(() -> new ConnectorConfigurationException("no delivery channel for subscription " + subscriptionId));
        var snapshot = push.readySnapshot(tenant, subscriptionId)
                .orElseThrow(() -> new ConnectorConfigurationException("no ready snapshot for subscription " + subscriptionId));
        if (!snapshot.snapshotId().equals(snapshotId)) {
            throw new ConnectorConfigurationException("ready snapshot changed since enqueue");
        }
        var context = WorkerCommandContexts.contextFor(event, ConsumerNames.DELIVERY_PUSH);
        var actor = context.actorId();
        try {
            var bytesWritten = deliver(channel, snapshot, tenant);
            push.record(tenant, subscriptionId, snapshotId, SUCCEEDED, null, null, bytesWritten, actor,
                    "delivery push succeeded");
        } catch (RuntimeException | PullException failure) {
            push.record(tenant, subscriptionId, snapshotId, FAILED, failure.getClass().getSimpleName(),
                    firstLine(failure.getMessage()), null, actor, "delivery push failed");
            throw new ConnectorConfigurationException("delivery push failed: " + failure.getMessage(), failure);
        }
    }

    private Long deliver(DeliveryPushPort.ChannelView channel, DeliveryPushPort.SnapshotPushView snapshot,
                         TenantId tenant) throws PullException {
        var config = channel.transportConfig();
        return switch (channel.channelType()) {
            case "jdbc-write" -> {
                var items = push.items(tenant, snapshot.snapshotId());
                var rows = items.stream()
                        .map(item -> new JdbcWriteRequest.Row(item.entityId(), item.payloadJson()))
                        .toList();
                jdbcWrite.write(new JdbcWriteRequest(
                        text(config, "jdbcUrl"),
                        text(config, "username"),
                        secrets.resolve(text(config, "secretRef")),
                        text(config, "targetTable"),
                        rows
                ));
                yield null;
            }
            case "file-sftp" -> {
                var payload = DeliveryPushPayloads.forChannel(channel.format(), snapshot,
                        push.items(tenant, snapshot.snapshotId()));
                var base = text(config, "remotePath").replaceAll("/+$", "");
                var prefix = fileNamePrefix(snapshot);
                var extension = fileExtension(channel.format());
                filePush.push(new FilePushRequest(
                        text(config, "host"),
                        integer(config, "port", 22),
                        text(config, "username"),
                        secrets.resolve(text(config, "secretRef")),
                        base + "/" + prefix + "." + extension,
                        payload.dataBytes()
                ));
                filePush.push(new FilePushRequest(
                        text(config, "host"),
                        integer(config, "port", 22),
                        text(config, "username"),
                        secrets.resolve(text(config, "secretRef")),
                        base + "/" + prefix + ".manifest.json",
                        payload.manifestBytes()
                ));
                yield (long) payload.dataBytes().length + payload.manifestBytes().length;
            }
            case "file-smb" -> {
                var payload = DeliveryPushPayloads.forChannel(channel.format(), snapshot,
                        push.items(tenant, snapshot.snapshotId()));
                var base = text(config, "remotePath").replaceAll("/+$", "");
                var prefix = fileNamePrefix(snapshot);
                var extension = fileExtension(channel.format());
                smbPush.push(new SmbFilePushRequest(
                        text(config, "host"),
                        integer(config, "port", 445),
                        text(config, "share"),
                        base + "/" + prefix + "." + extension,
                        text(config, "username"),
                        secrets.resolve(text(config, "secretRef")),
                        payload.dataBytes()
                ));
                smbPush.push(new SmbFilePushRequest(
                        text(config, "host"),
                        integer(config, "port", 445),
                        text(config, "share"),
                        base + "/" + prefix + ".manifest.json",
                        text(config, "username"),
                        secrets.resolve(text(config, "secretRef")),
                        payload.manifestBytes()
                ));
                yield (long) payload.dataBytes().length + payload.manifestBytes().length;
            }
            case "file-s3" -> {
                var payload = DeliveryPushPayloads.forChannel(channel.format(), snapshot,
                        push.items(tenant, snapshot.snapshotId()));
                var base = text(config, "objectKey").replaceAll("/+$", "");
                var prefix = fileNamePrefix(snapshot);
                var extension = fileExtension(channel.format());
                var contentType = contentType(channel.format());
                s3Push.push(new S3PushRequest(
                        text(config, "endpoint"),
                        text(config, "region", null),
                        text(config, "bucket"),
                        base + "/" + prefix + "." + extension,
                        text(config, "accessKey"),
                        secrets.resolve(text(config, "secretRef")),
                        payload.dataBytes(),
                        contentType
                ));
                s3Push.push(new S3PushRequest(
                        text(config, "endpoint"),
                        text(config, "region", null),
                        text(config, "bucket"),
                        base + "/" + prefix + ".manifest.json",
                        text(config, "accessKey"),
                        secrets.resolve(text(config, "secretRef")),
                        payload.manifestBytes(),
                        "application/json"
                ));
                yield (long) payload.dataBytes().length + payload.manifestBytes().length;
            }
            default -> throw new ConnectorConfigurationException(
                    "unsupported channel type: " + channel.channelType());
        };
    }

    private static String fileNamePrefix(DeliveryPushPort.SnapshotPushView snapshot) {
        return "snapshot-" + snapshot.generation();
    }

    private static String fileExtension(String format) {
        return switch (format == null ? "ndjson" : format) {
            case "csv" -> "csv";
            case "xlsx" -> "xlsx";
            default -> "ndjson";
        };
    }

    private static String contentType(String format) {
        return switch (format == null ? "ndjson" : format) {
            case "csv" -> "text/csv; charset=utf-8";
            case "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
            default -> "application/x-ndjson";
        };
    }

    private static UUID parseUuid(Object value, String field) {
        if (value instanceof UUID uuid) {
            return uuid;
        }
        if (value instanceof String text) {
            try {
                return UUID.fromString(text);
            } catch (IllegalArgumentException exception) {
                throw new ConnectorConfigurationException(field + " is not a UUID");
            }
        }
        throw new ConnectorConfigurationException(field + " is missing");
    }

    private static String text(Map<String, Object> map, String key) {
        return text(map, key, null);
    }

    private static String text(Map<String, Object> map, String key, String fallback) {
        var value = map.get(key);
        if (value == null) {
            return fallback;
        }
        if (!(value instanceof String string) || string.isBlank()) {
            throw new ConnectorConfigurationException("channel config field " + key + " is required");
        }
        return string;
    }

    private static int integer(Map<String, Object> map, String key, int fallback) {
        var value = map.get(key);
        if (value == null) {
            return fallback;
        }
        if (value instanceof Number number) {
            return number.intValue();
        }
        throw new ConnectorConfigurationException("channel config field " + key + " must be an integer");
    }

    private static String firstLine(String message) {
        if (message == null) {
            return null;
        }
        var index = message.indexOf('\n');
        return index < 0 ? message : message.substring(0, index);
    }
}
