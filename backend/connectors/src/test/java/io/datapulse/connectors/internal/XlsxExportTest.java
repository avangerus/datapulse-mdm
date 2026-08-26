package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.XlsxExport;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class XlsxExportTest {

    @Test
    void roundTripThroughPullReader() throws Exception {
        var headers = List.of("entityId", "legalName", "taxId");
        var rows = List.of(
                List.of("11111111-1111-1111-1111-111111111111", "ООО Альфа Трейд", "7707083893"),
                List.of("22222222-2222-2222-2222-222222222222", "ООО Бета & <Логистика>", "7707083894"),
                List.of("33333333-3333-3333-3333-333333333333", "", "7707083895"));
        var bytes = XlsxExport.write(headers, rows);

        assertTrue(bytes.length > 100);
        assertEquals("PK", new String(bytes, 0, 2, StandardCharsets.UTF_8));
        assertArrayEquals(bytes, XlsxExport.write(headers, rows), "xlsx export must be deterministic");

        var source = new XlsxRowSource(new ByteArrayInputStream(bytes), true);
        var found = new ArrayList<io.datapulse.connectors.api.PullRow>();
        while (source.next()) {
            found.add(source.current());
        }
        assertEquals(3, found.size());
        assertEquals("11111111-1111-1111-1111-111111111111", found.get(0).value("entityId"));
        assertEquals("ООО Альфа Трейд", found.get(0).value("legalName"));
        assertEquals("ООО Бета & <Логистика>", found.get(1).value("legalName"));
        assertFalse(found.get(2).values().containsKey("legalName"), "blank cells are omitted by the pull reader");
        assertEquals("7707083895", found.get(2).value("taxId"));
    }

    @Test
    void wideSheetUsesLetterColumns() throws Exception {
        var headers = new ArrayList<String>();
        var row = new ArrayList<String>();
        for (int index = 0; index < 28; index++) {
            headers.add("C" + index);
            row.add("v" + index);
        }
        var bytes = XlsxExport.write(headers, List.of(row));

        var source = new XlsxRowSource(new ByteArrayInputStream(bytes), true);
        assertTrue(source.next());
        assertEquals(28, source.current().values().size());
        assertEquals("v26", source.current().value("C26"));
    }
}
