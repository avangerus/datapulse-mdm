package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.FileContent;
import io.datapulse.connectors.api.PullException;
import io.datapulse.connectors.api.PullResult;
import java.io.InputStream;

/**
 * Factory mapping the Community file-format matrix to streaming row sources.
 */
final class RowParsers {

    private RowParsers() {
    }

    static PullResult open(InputStream input, FileContent content) throws PullException {
        return switch (content.format()) {
            case "csv" -> new DelimitedRowSource(input, content.delimiter(), content.hasHeader());
            case "tsv" -> new DelimitedRowSource(input, '\t', content.hasHeader());
            case "json" -> new JsonArrayRowSource(input);
            case "ndjson" -> new NdjsonRowSource(input);
            case "xlsx" -> new XlsxRowSource(input, content.hasHeader());
            default -> throw new PullException("unsupported file format: " + content.format());
        };
    }
}
