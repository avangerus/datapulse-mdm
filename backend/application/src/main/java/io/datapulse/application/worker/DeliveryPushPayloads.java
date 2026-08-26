package io.datapulse.application.worker;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.datapulse.connectors.api.XlsxExport;
import io.datapulse.persistence.api.DeliveryPushPort;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;

/**
 * Deterministic file framing for managed push channels: NDJSON or CSV payload plus a JSON
 * manifest with item count, byte count and SHA-256. Both bytes are produced in memory and then
 * written through the file transport; the manifest always references the data object it describes.
 */
final class DeliveryPushPayloads {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private DeliveryPushPayloads() {
    }

    record ChannelPayload(byte[] dataBytes, byte[] manifestBytes) {
    }

    static ChannelPayload forChannel(String format, DeliveryPushPort.SnapshotPushView snapshot,
                                     List<DeliveryPushPort.PushItem> items) {
        var normalized = format == null ? "ndjson" : format;
        if (!"csv".equals(normalized) && !"ndjson".equals(normalized) && !"xlsx".equals(normalized)) {
            throw new IllegalArgumentException("unsupported push format: " + normalized);
        }
        var dataBytes = switch (normalized) {
            case "csv" -> csvBytes(items);
            case "xlsx" -> xlsxBytes(items);
            default -> ndjsonBytes(items);
        };
        var sha = sha256(dataBytes);
        var manifest = new LinkedHashMap<String, Object>();
        manifest.put("snapshotId", snapshot.snapshotId().toString());
        manifest.put("generation", snapshot.generation());
        manifest.put("format", normalized);
        manifest.put("itemCount", snapshot.itemCount());
        manifest.put("byteCount", dataBytes.length);
        manifest.put("sha256", sha);
        manifest.put("writtenAt", java.time.Instant.now().toString());
        return new ChannelPayload(dataBytes, writeJson(manifest).getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] ndjsonBytes(List<DeliveryPushPort.PushItem> items) {
        var builder = new StringBuilder();
        for (var item : items) {
            var row = new LinkedHashMap<String, Object>();
            row.put("entityId", item.entityId().toString());
            row.put("goldenVersion", item.goldenVersion());
            row.put("schemaVersion", item.schemaVersion());
            row.put("publishedAt", item.publishedAt());
            row.put("data", parseJson(item.payloadJson()));
            builder.append(writeJson(row)).append('\n');
        }
        return builder.toString().getBytes(StandardCharsets.UTF_8);
    }

    private static byte[] csvBytes(List<DeliveryPushPort.PushItem> items) {
        var columns = new LinkedHashSet<String>();
        var rows = new ArrayList<Map<String, Object>>();
        for (var item : items) {
            var data = parseJson(item.payloadJson());
            if (!(data instanceof Map<?, ?> map)) {
                throw new IllegalArgumentException("projected payload is not an object");
            }
            var row = new LinkedHashMap<String, Object>();
            row.put("entityId", item.entityId().toString());
            for (var entry : map.entrySet()) {
                row.put(String.valueOf(entry.getKey()), entry.getValue());
                columns.add(String.valueOf(entry.getKey()));
            }
            rows.add(row);
        }
        var header = new ArrayList<String>();
        header.add("entityId");
        header.addAll(columns);
        var builder = new StringBuilder();
        builder.append(header.stream().map(DeliveryPushPayloads::csvEscape).reduce((a, b) -> a + "," + b).orElse("")).append('\n');
        for (var row : rows) {
            builder.append(header.stream()
                    .map(column -> csvEscape(row.get(column)))
                    .reduce((a, b) -> a + "," + b).orElse(""))
                    .append('\n');
        }
        return builder.toString().getBytes(StandardCharsets.UTF_8);
    }

    private static byte[] xlsxBytes(List<DeliveryPushPort.PushItem> items) {
        var columns = new LinkedHashSet<String>();
        var rows = new ArrayList<Map<String, Object>>();
        for (var item : items) {
            var data = parseJson(item.payloadJson());
            if (!(data instanceof Map<?, ?> map)) {
                throw new IllegalArgumentException("projected payload is not an object");
            }
            var row = new LinkedHashMap<String, Object>();
            row.put("entityId", item.entityId().toString());
            for (var entry : map.entrySet()) {
                row.put(String.valueOf(entry.getKey()), entry.getValue());
                columns.add(String.valueOf(entry.getKey()));
            }
            rows.add(row);
        }
        var header = new ArrayList<String>();
        header.add("entityId");
        header.addAll(columns);
        var cellRows = new ArrayList<List<String>>();
        for (var row : rows) {
            var line = new ArrayList<String>();
            for (var column : header) {
                var value = row.get(column);
                line.add(value == null ? "" : value instanceof String string ? string : writeJson(value));
            }
            cellRows.add(line);
        }
        return XlsxExport.write(header, cellRows);
    }

    private static String csvEscape(Object value) {
        if (value == null) {
            return "";
        }
        var text = value instanceof String string ? string : writeJson(value);
        return text.contains(",") || text.contains("\"") || text.contains("\n") || text.contains("\r")
                ? "\"" + text.replace("\"", "\"\"") + "\""
                : text;
    }

    private static Object parseJson(String text) {
        try {
            return MAPPER.readValue(text, Object.class);
        } catch (JsonProcessingException exception) {
            throw new IllegalArgumentException("invalid projected payload: " + exception.getMessage(), exception);
        }
    }

    private static String writeJson(Object value) {
        try {
            return MAPPER.writeValueAsString(value);
        } catch (JsonProcessingException exception) {
            throw new IllegalArgumentException("cannot serialize payload: " + exception.getMessage(), exception);
        }
    }

    private static String sha256(byte[] bytes) {
        try {
            var digest = MessageDigest.getInstance("SHA-256").digest(bytes);
            var builder = new StringBuilder();
            for (var bite : digest) {
                builder.append(String.format("%02x", bite));
            }
            return builder.toString();
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("SHA-256 is unavailable", exception);
        }
    }
}
