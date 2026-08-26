package io.datapulse.connectors.internal;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.datapulse.connectors.api.PullException;
import java.io.IOException;
import java.io.InputStream;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Streaming JSON array-of-objects row source. The root must be an array; every object becomes one
 * row keyed by its own field names.
 */
final class JsonArrayRowSource extends RowSource {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final TypeReference<LinkedHashMap<String, Object>> OBJECT_REFERENCE =
            new TypeReference<>() {
            };

    private final JsonParser parser;
    private boolean started;

    JsonArrayRowSource(InputStream input) throws PullException {
        try {
            this.parser = MAPPER.getFactory().createParser(input);
        } catch (IOException exception) {
            throw new PullException("json parse failed: " + exception.getMessage(), exception);
        }
    }

    @Override
    public boolean next() throws PullException {
        try {
            if (!started) {
                started = true;
                if (parser.nextToken() != JsonToken.START_ARRAY) {
                    throw new PullException("json root must be an array of objects");
                }
            }
            while (parser.nextToken() != JsonToken.END_ARRAY) {
                if (parser.currentToken() == JsonToken.START_OBJECT) {
                    Map<String, Object> row = MAPPER.readValue(parser, OBJECT_REFERENCE);
                    current = row;
                    return true;
                }
                if (parser.currentToken() != JsonToken.END_OBJECT) {
                    throw new PullException("json array may contain only objects");
                }
            }
            return false;
        } catch (IOException exception) {
            throw new PullException("json read failed: " + exception.getMessage(), exception);
        }
    }

    @Override
    public void close() throws PullException {
        try {
            parser.close();
        } catch (IOException exception) {
            throw new PullException("json close failed: " + exception.getMessage(), exception);
        }
    }
}
