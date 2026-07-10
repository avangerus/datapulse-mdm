package io.datapulse.governance;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.governance.api.JsonPatch;
import io.datapulse.governance.api.JsonPatchException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class JsonPatchTest {

    private static Map<String, Object> op(String opName, String path, Object value) {
        var operation = new HashMap<String, Object>();
        operation.put("op", opName);
        operation.put("path", path);
        if (value != null) {
            operation.put("value", value);
        }
        return operation;
    }

    private static Map<String, Object> sampleDocument() {
        var document = new HashMap<String, Object>();
        document.put("name", "Acme Corp");
        var bankAccounts = new ArrayList<Map<String, Object>>();
        var account = new HashMap<String, Object>();
        account.put("accountNumber", "111");
        bankAccounts.add(account);
        document.put("bankAccounts", bankAccounts);
        document.put("tags", new ArrayList<>(List.of("alpha", "gamma")));
        return document;
    }

    @Test
    void addsMemberToMap() {
        var document = sampleDocument();
        var result = JsonPatch.apply(document, List.of(op("add", "/status", "active")));
        assertEquals("active", result.get("status"));
    }

    @Test
    void addsIntoListMiddle() {
        var document = sampleDocument();
        var result = JsonPatch.apply(document, List.of(op("add", "/tags/1", "beta")));
        assertEquals(List.of("alpha", "beta", "gamma"), result.get("tags"));
    }

    @Test
    void addsIntoListWithDashAppends() {
        var document = sampleDocument();
        var result = JsonPatch.apply(document, List.of(op("add", "/tags/-", "delta")));
        assertEquals(List.of("alpha", "gamma", "delta"), result.get("tags"));
    }

    @Test
    void removesMember() {
        var document = sampleDocument();
        var result = JsonPatch.apply(document, List.of(op("remove", "/tags/0", null)));
        assertEquals(List.of("gamma"), result.get("tags"));
    }

    @Test
    void removesMissingMemberThrows() {
        var document = sampleDocument();
        var exception = assertThrows(JsonPatchException.class,
                () -> JsonPatch.apply(document, List.of(op("remove", "/missing", null))));
        assertEquals("/missing", exception.path());
    }

    @Test
    void replacesExistingValue() {
        var document = sampleDocument();
        var result = JsonPatch.apply(document, List.of(op("replace", "/name", "Acme Corporation")));
        assertEquals("Acme Corporation", result.get("name"));
    }

    @Test
    void testSucceedsOnMatchingValue() {
        var document = sampleDocument();
        var result = JsonPatch.apply(document, List.of(op("test", "/name", "Acme Corp"),
                op("replace", "/name", "Renamed")));
        assertEquals("Renamed", result.get("name"));
    }

    @Test
    void testFailsThrowsOnMismatch() {
        var document = sampleDocument();
        var exception = assertThrows(JsonPatchException.class,
                () -> JsonPatch.apply(document, List.of(op("test", "/name", "Someone Else"))));
        assertEquals("/name", exception.path());
    }

    @Test
    void unescapesTildeAndSlashPointerSegments() {
        var document = new HashMap<String, Object>();
        document.put("a/b", "slash");
        document.put("m~n", "tilde");
        var result = JsonPatch.apply(document, List.of(
                op("replace", "/a~1b", "slash-updated"),
                op("replace", "/m~0n", "tilde-updated")));
        assertEquals("slash-updated", result.get("a/b"));
        assertEquals("tilde-updated", result.get("m~n"));
    }

    @Test
    void outOfRangeListIndexThrows() {
        var document = sampleDocument();
        var exception = assertThrows(JsonPatchException.class,
                () -> JsonPatch.apply(document, List.of(op("replace", "/tags/5", "x"))));
        assertEquals("/tags/5", exception.path());
    }

    @Test
    void nonNumericListIndexThrows() {
        var document = sampleDocument();
        assertThrows(JsonPatchException.class,
                () -> JsonPatch.apply(document, List.of(op("replace", "/tags/first", "x"))));
    }

    @Test
    void originalDocumentIsNeverMutated() {
        var document = sampleDocument();
        JsonPatch.apply(document, List.of(
                op("replace", "/name", "Changed"),
                op("add", "/tags/-", "new-tag"),
                op("replace", "/bankAccounts/0/accountNumber", "999")));
        assertEquals("Acme Corp", document.get("name"));
        assertEquals(List.of("alpha", "gamma"), document.get("tags"));
        @SuppressWarnings("unchecked")
        var bankAccounts = (List<Map<String, Object>>) document.get("bankAccounts");
        assertEquals("111", bankAccounts.get(0).get("accountNumber"));
    }

    @Test
    void appliesNestedPathIntoListOfMaps() {
        var document = sampleDocument();
        var result = JsonPatch.apply(document, List.of(op("replace", "/bankAccounts/0/accountNumber", "222")));
        @SuppressWarnings("unchecked")
        var bankAccounts = (List<Map<String, Object>>) result.get("bankAccounts");
        assertEquals("222", bankAccounts.get(0).get("accountNumber"));
        assertTrue(result.get("bankAccounts") instanceof List<?>);
    }
}
