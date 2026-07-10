package io.datapulse.persistence.internal;

import io.datapulse.kernel.CanonicalJson;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public final class JsonCodec {

    private JsonCodec() {
    }

    public static String write(Object value) {
        return CanonicalJson.write(value);
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> parseObject(String text) {
        var value = parse(text);
        if (value instanceof Map<?, ?> map) return (Map<String, Object>) map;
        throw new IllegalArgumentException("Expected a JSON object");
    }

    public static Object parse(String text) {
        var parser = new Parser(text);
        var value = parser.parseValue();
        parser.skipWhitespace();
        if (!parser.finished()) throw new IllegalArgumentException("Trailing characters after JSON value");
        return value;
    }

    private static final class Parser {
        private final String text;
        private int position;

        private Parser(String text) {
            this.text = text;
        }

        private boolean finished() {
            return position >= text.length();
        }

        private Object parseValue() {
            skipWhitespace();
            if (finished()) throw new IllegalArgumentException("Unexpected end of JSON");
            var symbol = text.charAt(position);
            return switch (symbol) {
                case '{' -> parseObjectValue();
                case '[' -> parseArray();
                case '"' -> parseString();
                case 't' -> parseLiteral("true", Boolean.TRUE);
                case 'f' -> parseLiteral("false", Boolean.FALSE);
                case 'n' -> parseLiteral("null", null);
                default -> parseNumber();
            };
        }

        private Map<String, Object> parseObjectValue() {
            expect('{');
            var result = new LinkedHashMap<String, Object>();
            skipWhitespace();
            if (peek() == '}') {
                position++;
                return result;
            }
            while (true) {
                skipWhitespace();
                var key = parseString();
                skipWhitespace();
                expect(':');
                result.put(key, parseValue());
                skipWhitespace();
                var next = read();
                if (next == '}') return result;
                if (next != ',') throw new IllegalArgumentException("Expected ',' or '}' at " + (position - 1));
            }
        }

        private List<Object> parseArray() {
            expect('[');
            var result = new ArrayList<Object>();
            skipWhitespace();
            if (peek() == ']') {
                position++;
                return result;
            }
            while (true) {
                result.add(parseValue());
                skipWhitespace();
                var next = read();
                if (next == ']') return result;
                if (next != ',') throw new IllegalArgumentException("Expected ',' or ']' at " + (position - 1));
            }
        }

        private String parseString() {
            expect('"');
            var builder = new StringBuilder();
            while (true) {
                if (finished()) throw new IllegalArgumentException("Unterminated string");
                var symbol = text.charAt(position++);
                if (symbol == '"') return builder.toString();
                if (symbol != '\\') {
                    builder.append(symbol);
                    continue;
                }
                if (finished()) throw new IllegalArgumentException("Unterminated escape");
                var escape = text.charAt(position++);
                switch (escape) {
                    case '"' -> builder.append('"');
                    case '\\' -> builder.append('\\');
                    case '/' -> builder.append('/');
                    case 'b' -> builder.append('\b');
                    case 'f' -> builder.append('\f');
                    case 'n' -> builder.append('\n');
                    case 'r' -> builder.append('\r');
                    case 't' -> builder.append('\t');
                    case 'u' -> {
                        if (position + 4 > text.length()) throw new IllegalArgumentException("Invalid unicode escape");
                        builder.append((char) Integer.parseInt(text, position, position + 4, 16));
                        position += 4;
                    }
                    default -> throw new IllegalArgumentException("Unsupported escape: \\" + escape);
                }
            }
        }

        private Object parseNumber() {
            var start = position;
            if (peek() == '-') position++;
            while (!finished()) {
                var symbol = text.charAt(position);
                if ((symbol >= '0' && symbol <= '9') || symbol == '.' || symbol == 'e' || symbol == 'E' || symbol == '+' || symbol == '-') {
                    position++;
                } else {
                    break;
                }
            }
            if (start == position) throw new IllegalArgumentException("Invalid JSON value at " + start);
            return new BigDecimal(text.substring(start, position));
        }

        private Object parseLiteral(String literal, Object value) {
            if (!text.startsWith(literal, position)) {
                throw new IllegalArgumentException("Invalid literal at " + position);
            }
            position += literal.length();
            return value;
        }

        private void skipWhitespace() {
            while (!finished() && Character.isWhitespace(text.charAt(position))) position++;
        }

        private char peek() {
            if (finished()) throw new IllegalArgumentException("Unexpected end of JSON");
            return text.charAt(position);
        }

        private char read() {
            if (finished()) throw new IllegalArgumentException("Unexpected end of JSON");
            return text.charAt(position++);
        }

        private void expect(char expected) {
            var actual = read();
            if (actual != expected) {
                throw new IllegalArgumentException("Expected '" + expected + "' but found '" + actual + "' at " + (position - 1));
            }
        }
    }
}
