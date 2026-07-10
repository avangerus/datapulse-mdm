package io.datapulse.governance.api;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

public final class JsonPatch {

    private JsonPatch() {
    }

    public static Map<String, Object> apply(Map<String, Object> document, List<Map<String, Object>> operations) {
        var working = deepCopyDocument(document);
        for (var operation : operations) {
            applyOperation(working, operation);
        }
        return unmodifiableDocument(working);
    }

    private static void applyOperation(Map<String, Object> document, Map<String, Object> operation) {
        var pathValue = operation.get("path");
        if (!(pathValue instanceof String path) || !path.startsWith("/")) {
            throw new JsonPatchException(String.valueOf(pathValue), "Path must start with '/'");
        }
        var opValue = operation.get("op");
        if (!(opValue instanceof String op)) {
            throw new JsonPatchException(path, "Operation is missing an 'op' string");
        }
        var tokens = parsePointer(path);
        switch (op) {
            case "add" -> add(document, tokens, path, operation.get("value"));
            case "remove" -> remove(document, tokens, path);
            case "replace" -> replace(document, tokens, path, operation.get("value"));
            case "test" -> test(document, tokens, path, operation.get("value"));
            default -> throw new JsonPatchException(path, "Unsupported operation '" + op + "'");
        }
    }

    private static List<String> parsePointer(String path) {
        var tokens = new ArrayList<String>();
        for (var raw : path.substring(1).split("/", -1)) {
            tokens.add(raw.replace("~1", "/").replace("~0", "~"));
        }
        return tokens;
    }

    private static void add(Map<String, Object> document, List<String> tokens, String fullPath, Object rawValue) {
        var value = deepCopy(rawValue);
        var container = containerAt(document, tokens, fullPath);
        var lastToken = tokens.get(tokens.size() - 1);
        if (container instanceof Map<?, ?> mapView) {
            putInto(mapView, lastToken, value);
            return;
        }
        if (container instanceof List<?> listView) {
            insertInto(listView, parseInsertIndex(lastToken, listView.size(), fullPath), value);
            return;
        }
        throw new JsonPatchException(fullPath, "Cannot add into a scalar value");
    }

    private static void remove(Map<String, Object> document, List<String> tokens, String fullPath) {
        var container = containerAt(document, tokens, fullPath);
        var lastToken = tokens.get(tokens.size() - 1);
        if (container instanceof Map<?, ?> mapView) {
            if (!mapView.containsKey(lastToken)) {
                throw new JsonPatchException(fullPath, "No such member '" + lastToken + "'");
            }
            removeFrom(mapView, lastToken);
            return;
        }
        if (container instanceof List<?> listView) {
            removeFrom(listView, parseReadIndex(lastToken, listView.size(), fullPath));
            return;
        }
        throw new JsonPatchException(fullPath, "Cannot remove from a scalar value");
    }

    private static void replace(Map<String, Object> document, List<String> tokens, String fullPath, Object rawValue) {
        var value = deepCopy(rawValue);
        var container = containerAt(document, tokens, fullPath);
        var lastToken = tokens.get(tokens.size() - 1);
        if (container instanceof Map<?, ?> mapView) {
            if (!mapView.containsKey(lastToken)) {
                throw new JsonPatchException(fullPath, "No such member '" + lastToken + "'");
            }
            putInto(mapView, lastToken, value);
            return;
        }
        if (container instanceof List<?> listView) {
            setInto(listView, parseReadIndex(lastToken, listView.size(), fullPath), value);
            return;
        }
        throw new JsonPatchException(fullPath, "Cannot replace within a scalar value");
    }

    private static void test(Map<String, Object> document, List<String> tokens, String fullPath, Object expected) {
        var container = containerAt(document, tokens, fullPath);
        var lastToken = tokens.get(tokens.size() - 1);
        Object actual;
        if (container instanceof Map<?, ?> mapView) {
            if (!mapView.containsKey(lastToken)) {
                throw new JsonPatchException(fullPath, "No such member '" + lastToken + "'");
            }
            actual = mapView.get(lastToken);
        } else if (container instanceof List<?> listView) {
            actual = listView.get(parseReadIndex(lastToken, listView.size(), fullPath));
        } else {
            throw new JsonPatchException(fullPath, "Cannot test within a scalar value");
        }
        if (!Objects.equals(actual, expected)) {
            throw new JsonPatchException(fullPath, "Test failed: value does not match");
        }
    }

    private static Object containerAt(Object root, List<String> tokens, String fullPath) {
        var current = root;
        for (var i = 0; i < tokens.size() - 1; i++) {
            current = descend(current, tokens.get(i), fullPath);
        }
        return current;
    }

    private static Object descend(Object current, String token, String fullPath) {
        if (current instanceof Map<?, ?> map) {
            if (!map.containsKey(token)) {
                throw new JsonPatchException(fullPath, "No such member '" + token + "'");
            }
            return map.get(token);
        }
        if (current instanceof List<?> list) {
            return list.get(parseReadIndex(token, list.size(), fullPath));
        }
        throw new JsonPatchException(fullPath, "Cannot navigate into a scalar value");
    }

    private static int parseReadIndex(String token, int size, String fullPath) {
        var index = parseInt(token, fullPath);
        if (index < 0 || index >= size) {
            throw new JsonPatchException(fullPath, "List index '" + token + "' out of range");
        }
        return index;
    }

    private static int parseInsertIndex(String token, int size, String fullPath) {
        if ("-".equals(token)) {
            return size;
        }
        var index = parseInt(token, fullPath);
        if (index < 0 || index > size) {
            throw new JsonPatchException(fullPath, "List index '" + token + "' out of range");
        }
        return index;
    }

    private static int parseInt(String token, String fullPath) {
        try {
            return Integer.parseInt(token);
        } catch (NumberFormatException e) {
            throw new JsonPatchException(fullPath, "List index '" + token + "' is not numeric");
        }
    }

    @SuppressWarnings("unchecked")
    private static void putInto(Map<?, ?> map, String key, Object value) {
        ((Map<String, Object>) map).put(key, value);
    }

    @SuppressWarnings("unchecked")
    private static void removeFrom(Map<?, ?> map, String key) {
        ((Map<String, Object>) map).remove(key);
    }

    @SuppressWarnings("unchecked")
    private static void insertInto(List<?> list, int index, Object value) {
        ((List<Object>) list).add(index, value);
    }

    @SuppressWarnings("unchecked")
    private static void removeFrom(List<?> list, int index) {
        ((List<Object>) list).remove(index);
    }

    @SuppressWarnings("unchecked")
    private static void setInto(List<?> list, int index, Object value) {
        ((List<Object>) list).set(index, value);
    }

    private static Map<String, Object> deepCopyDocument(Map<String, Object> document) {
        var copy = new LinkedHashMap<String, Object>();
        for (var entry : document.entrySet()) {
            copy.put(entry.getKey(), deepCopy(entry.getValue()));
        }
        return copy;
    }

    private static Object deepCopy(Object value) {
        if (value instanceof Map<?, ?> map) {
            var copy = new LinkedHashMap<String, Object>();
            for (var entry : map.entrySet()) {
                copy.put((String) entry.getKey(), deepCopy(entry.getValue()));
            }
            return copy;
        }
        if (value instanceof List<?> list) {
            var copy = new ArrayList<Object>();
            for (var element : list) {
                copy.add(deepCopy(element));
            }
            return copy;
        }
        return value;
    }

    private static Map<String, Object> unmodifiableDocument(Map<String, Object> document) {
        var wrapped = new LinkedHashMap<String, Object>();
        for (var entry : document.entrySet()) {
            wrapped.put(entry.getKey(), unmodifiableValue(entry.getValue()));
        }
        return Collections.unmodifiableMap(wrapped);
    }

    private static Object unmodifiableValue(Object value) {
        if (value instanceof Map<?, ?> map) {
            var wrapped = new LinkedHashMap<String, Object>();
            for (var entry : map.entrySet()) {
                wrapped.put((String) entry.getKey(), unmodifiableValue(entry.getValue()));
            }
            return Collections.unmodifiableMap(wrapped);
        }
        if (value instanceof List<?> list) {
            var wrapped = new ArrayList<Object>();
            for (var element : list) {
                wrapped.add(unmodifiableValue(element));
            }
            return Collections.unmodifiableList(wrapped);
        }
        return value;
    }
}
