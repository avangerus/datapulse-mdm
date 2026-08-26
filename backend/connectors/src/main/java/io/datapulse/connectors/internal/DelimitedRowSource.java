package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.PullException;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;

/**
 * Streaming CSV/TSV row source with quoted-field support and bounded memory.
 */
final class DelimitedRowSource extends RowSource {

    private final BufferedReader reader;
    private final char delimiter;
    private final boolean hasHeader;
    private List<String> columns;

    DelimitedRowSource(InputStream input, char delimiter, boolean hasHeader) {
        this.reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8));
        this.delimiter = delimiter;
        this.hasHeader = hasHeader;
    }

    @Override
    public boolean next() throws PullException {
        try {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) {
                    continue;
                }
                var fields = parseLine(line, delimiter);
                if (columns == null) {
                    columns = hasHeader ? fields : numbered(fields.size());
                    if (hasHeader) {
                        continue;
                    }
                }
                var values = new HashMap<String, Object>();
                for (int index = 0; index < columns.size(); index++) {
                    var value = index < fields.size() ? fields.get(index) : "";
                    if (!value.isBlank()) {
                        values.put(columns.get(index), value);
                    }
                }
                current = values;
                return true;
            }
            return false;
        } catch (IOException exception) {
            throw new PullException("delimited file read failed: " + exception.getMessage(), exception);
        }
    }

    @Override
    public void close() throws PullException {
        try {
            reader.close();
        } catch (IOException exception) {
            throw new PullException("delimited file close failed: " + exception.getMessage(), exception);
        }
    }

    private static List<String> numbered(int size) {
        var result = new ArrayList<String>(size);
        for (int index = 1; index <= size; index++) {
            result.add("column_" + index);
        }
        return result;
    }

    private static List<String> parseLine(String line, char delimiter) {
        var fields = new ArrayList<String>();
        var builder = new StringBuilder();
        var inQuotes = false;
        for (int index = 0; index < line.length(); index++) {
            var symbol = line.charAt(index);
            if (inQuotes) {
                if (symbol == '"') {
                    if (index + 1 < line.length() && line.charAt(index + 1) == '"') {
                        builder.append('"');
                        index++;
                    } else {
                        inQuotes = false;
                    }
                } else {
                    builder.append(symbol);
                }
            } else if (symbol == '"') {
                inQuotes = true;
            } else if (symbol == delimiter) {
                fields.add(builder.toString());
                builder.setLength(0);
            } else {
                builder.append(symbol);
            }
        }
        fields.add(builder.toString());
        return fields;
    }
}
