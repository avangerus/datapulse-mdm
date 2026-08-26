package io.datapulse.connectors.api;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * Minimal deterministic XLSX writer (OOXML workbook with inline strings) used by managed push
 * file exports. Deliberately has no POI dependency: one worksheet, string cells, the same layout
 * understood by the repository's XLSX pull reader. The returned bytes are exactly the payload the
 * push manifest byteCount/sha256 describe, so the writer keeps a fixed entry timestamp.
 */
public final class XlsxExport {

    private static final String CONTENT_TYPES =
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                    + "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">"
                    + "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>"
                    + "<Default Extension=\"xml\" ContentType=\"application/xml\"/>"
                    + "<Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>"
                    + "<Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>"
                    + "</Types>";

    private static final String ROOT_RELS =
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                    + "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
                    + "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/>"
                    + "</Relationships>";

    private static final String WORKBOOK =
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                    + "<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" "
                    + "xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">"
                    + "<sheets><sheet name=\"Export\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>";

    private static final String WORKBOOK_RELS =
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                    + "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
                    + "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>"
                    + "</Relationships>";

    private XlsxExport() {
    }

    /**
     * Writes one worksheet with the given header and string rows. Every row must have the same
     * length as the header; {@code null} cells become empty cells. Values are written as inline
     * strings, matching the pull-side reader.
     */
    public static byte[] write(List<String> headers, List<List<String>> rows) {
        Objects.requireNonNull(headers, "headers");
        if (headers.isEmpty() || headers.stream().anyMatch(header -> header == null || header.isBlank())) {
            throw new IllegalArgumentException("headers must be non-empty and non-blank");
        }
        var sheet = sheetXml(headers, rows == null ? List.of() : rows);
        try (var output = new ByteArrayOutputStream();
             var zip = new ZipOutputStream(output, StandardCharsets.UTF_8)) {
            addEntry(zip, "[Content_Types].xml", CONTENT_TYPES);
            addEntry(zip, "_rels/.rels", ROOT_RELS);
            addEntry(zip, "xl/workbook.xml", WORKBOOK);
            addEntry(zip, "xl/_rels/workbook.xml.rels", WORKBOOK_RELS);
            addEntry(zip, "xl/worksheets/sheet1.xml", sheet);
            zip.finish();
            return output.toByteArray();
        } catch (IOException exception) {
            throw new IllegalStateException("xlsx export failed: " + exception.getMessage(), exception);
        }
    }

    private static String sheetXml(List<String> headers, List<List<String>> rows) {
        var builder = new StringBuilder();
        builder.append("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>");
        builder.append("<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">");
        builder.append("<sheetData>");
        var maxWidth = headers.size();
        appendRow(builder, headers, 1);
        for (int rowIndex = 0; rowIndex < rows.size(); rowIndex++) {
            var row = rows.get(rowIndex);
            if (row == null || row.size() != maxWidth) {
                throw new IllegalArgumentException("row " + (rowIndex + 2) + " must have " + maxWidth + " cells");
            }
            appendRow(builder, row, rowIndex + 2);
        }
        builder.append("</sheetData></worksheet>");
        return builder.toString();
    }

    private static void appendRow(StringBuilder builder, List<String> cells, int rowNumber) {
        builder.append("<row r=\"").append(rowNumber).append("\">");
        for (int column = 0; column < cells.size(); column++) {
            builder.append("<c r=\"").append(columnLetters(column)).append(rowNumber)
                    .append("\" t=\"inlineStr\"><is><t xml:space=\"preserve\">")
                    .append(escapeXml(cells.get(column) == null ? "" : cells.get(column)))
                    .append("</t></is></c>");
        }
        builder.append("</row>");
    }

    private static String columnLetters(int index) {
        var letters = new ArrayList<Character>();
        var value = index + 1;
        while (value > 0) {
            value--;
            letters.add(0, (char) ('A' + value % 26));
            value /= 26;
        }
        var builder = new StringBuilder(letters.size());
        for (var letter : letters) {
            builder.append(letter);
        }
        return builder.toString();
    }

    private static String escapeXml(String value) {
        var builder = new StringBuilder(value.length());
        for (int index = 0; index < value.length(); index++) {
            var character = value.charAt(index);
            switch (character) {
                case '&' -> builder.append("&amp;");
                case '<' -> builder.append("&lt;");
                case '>' -> builder.append("&gt;");
                case '"' -> builder.append("&quot;");
                case '\'' -> builder.append("&apos;");
                default -> builder.append(character);
            }
        }
        return builder.toString();
    }

    private static void addEntry(ZipOutputStream zip, String name, String content) throws IOException {
        var entry = new ZipEntry(name);
        entry.setTime(0L);
        zip.putNextEntry(entry);
        zip.write(content.getBytes(StandardCharsets.UTF_8));
        zip.closeEntry();
    }
}
