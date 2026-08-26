package io.datapulse.connectors.api;

import java.util.Objects;
import java.util.Set;

/**
 * Content description of one file pull: format, delimiter/header for delimited files and the
 * optional sheet name for XLSX. Formats are deliberately limited to the Community matrix:
 * csv, tsv, xlsx, json and ndjson.
 */
public record FileContent(
        String format,
        char delimiter,
        boolean hasHeader,
        String sheetName
) {

    private static final Set<String> FORMATS = Set.of("csv", "tsv", "xlsx", "json", "ndjson");

    public FileContent {
        if (format == null || format.isBlank() || !FORMATS.contains(format)) {
            throw new IllegalArgumentException("unsupported file format: " + format);
        }
        if (("csv".equals(format) || "tsv".equals(format)) && delimiter == '\0') {
            throw new IllegalArgumentException("delimiter is required for " + format);
        }
        if (!"xlsx".equals(format) && sheetName != null && !sheetName.isBlank()) {
            throw new IllegalArgumentException("sheetName is only supported for xlsx");
        }
    }

    public static FileContent delimited(String format, char delimiter, boolean hasHeader) {
        return new FileContent(format, delimiter, hasHeader, null);
    }

    public static FileContent xlsx(String sheetName) {
        return new FileContent("xlsx", '\0', true, sheetName);
    }

    public static FileContent structured(String format) {
        Objects.requireNonNull(format, "format");
        return new FileContent(format, '\0', true, null);
    }
}
