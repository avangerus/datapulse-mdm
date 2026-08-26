package io.datapulse.connectors.internal;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.datapulse.connectors.api.PullException;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Streaming newline-delimited JSON row source: one JSON object per line.
 */
final class NdjsonRowSource extends RowSource {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final TypeReference<LinkedHashMap<String, Object>> OBJECT_REFERENCE =
            new TypeReference<>() {
            };

    private final BufferedReader reader;

    NdjsonRowSource(InputStream input) {
        this.reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8));
    }

    @Override
    public boolean next() throws PullException {
        try {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) {
                    continue;
                }
                Map<String, Object> row;
                try {
                    row = MAPPER.readValue(line, OBJECT_REFERENCE);
                } catch (com.fasterxml.jackson.core.JsonProcessingException exception) {
                    throw new PullException("ndjson line is not a JSON object: " + exception.getMessage(), exception);
                }
                current = row;
                return true;
            }
            return false;
        } catch (IOException exception) {
            throw new PullException("ndjson read failed: " + exception.getMessage(), exception);
        }
    }

    @Override
    public void close() throws PullException {
        try {
            reader.close();
        } catch (IOException exception) {
            throw new PullException("ndjson close failed: " + exception.getMessage(), exception);
        }
    }
}
