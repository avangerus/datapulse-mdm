package io.datapulse.kernel;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

public final class CanonicalJson {

    private CanonicalJson() {
    }

    public static String write(Object value) {
        var builder = new StringBuilder();
        append(builder, value);
        return builder.toString();
    }

    private static void append(StringBuilder builder, Object value) {
        switch (value) {
            case null -> builder.append("null");
            case String text -> appendString(builder, text);
            case Boolean flag -> builder.append(flag.booleanValue());
            case BigDecimal number -> builder.append(number.stripTrailingZeros().toPlainString());
            case BigInteger number -> builder.append(number.toString());
            case Integer number -> builder.append(number.intValue());
            case Long number -> builder.append(number.longValue());
            // Fallback for Double/Float only. Every value the ingestion boundary preserves as an exact JSON
            // number (BigDecimal for fractions, BigInteger for large integers) is matched above, so this
            // branch is never on the source-fact path — doubleValue() would silently lose precision otherwise.
            case Number number -> builder.append(BigDecimal.valueOf(number.doubleValue()).stripTrailingZeros().toPlainString());
            case Map<?, ?> map -> appendObject(builder, map);
            case List<?> list -> appendArray(builder, list);
            default -> throw new IllegalArgumentException("Unsupported JSON value type: " + value.getClass().getName());
        }
    }

    private static void appendObject(StringBuilder builder, Map<?, ?> map) {
        var sorted = new TreeMap<String, Object>();
        for (var entry : map.entrySet()) {
            if (!(entry.getKey() instanceof String key)) {
                throw new IllegalArgumentException("JSON object keys must be strings");
            }
            sorted.put(key, entry.getValue());
        }
        builder.append('{');
        var first = true;
        for (var entry : sorted.entrySet()) {
            if (!first) builder.append(',');
            first = false;
            appendString(builder, entry.getKey());
            builder.append(':');
            append(builder, entry.getValue());
        }
        builder.append('}');
    }

    private static void appendArray(StringBuilder builder, List<?> list) {
        builder.append('[');
        var first = true;
        for (var item : list) {
            if (!first) builder.append(',');
            first = false;
            append(builder, item);
        }
        builder.append(']');
    }

    private static void appendString(StringBuilder builder, String text) {
        builder.append('"');
        for (var i = 0; i < text.length(); i++) {
            var symbol = text.charAt(i);
            switch (symbol) {
                case '"' -> builder.append("\\\"");
                case '\\' -> builder.append("\\\\");
                case '\b' -> builder.append("\\b");
                case '\f' -> builder.append("\\f");
                case '\n' -> builder.append("\\n");
                case '\r' -> builder.append("\\r");
                case '\t' -> builder.append("\\t");
                default -> {
                    if (symbol < 0x20) {
                        builder.append(String.format("\\u%04x", (int) symbol));
                    } else {
                        builder.append(symbol);
                    }
                }
            }
        }
        builder.append('"');
    }
}
