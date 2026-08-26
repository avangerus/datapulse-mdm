package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.PullException;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.zip.ZipInputStream;
import javax.xml.stream.XMLInputFactory;
import javax.xml.stream.XMLStreamConstants;
import javax.xml.stream.XMLStreamException;
import javax.xml.stream.XMLStreamReader;

/**
 * Streaming XLSX row source for the first worksheet. Shared strings are loaded when the zip entry
 * appears before the sheet (the common writer order); inline strings and numeric cells are fully
 * supported. Only the first worksheet is read; row memory stays bounded.
 */
final class XlsxRowSource extends RowSource {

    private final ZipInputStream zip;
    private final boolean hasHeader;
    private final List<String> sharedStrings = new ArrayList<>();
    private XMLStreamReader sheetReader;
    private List<String> columns;
    private boolean headerPending = true;
    private boolean finished;

    XlsxRowSource(InputStream input, boolean hasHeader) throws PullException {
        this.zip = new ZipInputStream(input);
        this.hasHeader = hasHeader;
        try {
            var entry = zip.getNextEntry();
            while (entry != null) {
                var name = entry.getName();
                if ("xl/sharedStrings.xml".equals(name)) {
                    parseSharedStrings();
                } else if (isWorksheet(name) && sheetReader == null) {
                    sheetReader = XMLInputFactory.newFactory().createXMLStreamReader(zip, "UTF-8");
                    break;
                }
                entry = zip.getNextEntry();
            }
            if (sheetReader == null) {
                throw new PullException("xlsx does not contain a worksheet");
            }
        } catch (IOException | XMLStreamException exception) {
            throw new PullException("xlsx open failed: " + exception.getMessage(), exception);
        }
    }

    @Override
    public boolean next() throws PullException {
        if (finished) {
            return false;
        }
        try {
            while (sheetReader.hasNext()) {
                var event = sheetReader.next();
                if (event == XMLStreamConstants.START_ELEMENT && "row".equals(sheetReader.getLocalName())) {
                    var cells = readRow();
                    if (columns == null) {
                        columns = hasHeader ? names(cells) : numbered(cells.size());
                        if (hasHeader) {
                            continue;
                        }
                    }
                    var values = new HashMap<String, Object>();
                    for (int index = 0; index < columns.size(); index++) {
                        var value = index < cells.size() ? cells.get(index) : "";
                        if (!value.isBlank()) {
                            values.put(columns.get(index), value);
                        }
                    }
                    current = values;
                    return true;
                }
                if (event == XMLStreamConstants.END_ELEMENT && "sheetData".equals(sheetReader.getLocalName())) {
                    finished = true;
                    return false;
                }
            }
            finished = true;
            return false;
        } catch (XMLStreamException exception) {
            throw new PullException("xlsx sheet read failed: " + exception.getMessage(), exception);
        }
    }

    @Override
    public void close() throws PullException {
        try {
            zip.close();
        } catch (IOException exception) {
            throw new PullException("xlsx close failed: " + exception.getMessage(), exception);
        }
        if (sheetReader != null) {
            try {
                sheetReader.close();
            } catch (XMLStreamException ignored) {
                // best-effort: the zip stream is already closed
            }
        }
    }

    private void parseSharedStrings() throws XMLStreamException {
        var reader = XMLInputFactory.newFactory().createXMLStreamReader(zip, "UTF-8");
        // The shared-strings reader must NOT be closed explicitly: closing a StAX reader created
        // over a stream may close the underlying ZipInputStream, which is still needed for the
        // worksheet entry.
        while (reader.hasNext()) {
            if (reader.next() == XMLStreamConstants.START_ELEMENT && "si".equals(reader.getLocalName())) {
                sharedStrings.add(readSharedString(reader));
            }
        }
    }

    private String readSharedString(XMLStreamReader reader) throws XMLStreamException {
        var builder = new StringBuilder();
        while (reader.hasNext()) {
            var event = reader.next();
            if (event == XMLStreamConstants.START_ELEMENT && "t".equals(reader.getLocalName())) {
                builder.append(reader.getElementText());
            } else if (event == XMLStreamConstants.END_ELEMENT && "si".equals(reader.getLocalName())) {
                return builder.toString();
            }
        }
        return builder.toString();
    }

    private List<String> readRow() throws XMLStreamException {
        List<String> values = new ArrayList<>();
        while (sheetReader.hasNext()) {
            var event = sheetReader.next();
            if (event == XMLStreamConstants.START_ELEMENT && "c".equals(sheetReader.getLocalName())) {
                var reference = sheetReader.getAttributeValue(null, "r");
                var type = sheetReader.getAttributeValue(null, "t");
                values = ensureSize(values, columnIndex(reference) + 1);
                values.set(columnIndex(reference), readCellValue(type));
            } else if (event == XMLStreamConstants.END_ELEMENT && "row".equals(sheetReader.getLocalName())) {
                return values;
            }
        }
        return values;
    }

    private String readCellValue(String type) throws XMLStreamException {
        if ("s".equals(type)) {
            while (sheetReader.hasNext()) {
                var event = sheetReader.next();
                if (event == XMLStreamConstants.START_ELEMENT && "v".equals(sheetReader.getLocalName())) {
                    var index = Integer.parseInt(sheetReader.getElementText().trim());
                    return index >= 0 && index < sharedStrings.size() ? sharedStrings.get(index) : "";
                }
                if (event == XMLStreamConstants.END_ELEMENT && "c".equals(sheetReader.getLocalName())) {
                    return "";
                }
            }
            return "";
        }
        if ("inlineStr".equals(type)) {
            var builder = new StringBuilder();
            while (sheetReader.hasNext()) {
                var event = sheetReader.next();
                if (event == XMLStreamConstants.START_ELEMENT && "t".equals(sheetReader.getLocalName())) {
                    builder.append(sheetReader.getElementText());
                } else if (event == XMLStreamConstants.END_ELEMENT && "c".equals(sheetReader.getLocalName())) {
                    return builder.toString();
                }
            }
            return builder.toString();
        }
        while (sheetReader.hasNext()) {
            var event = sheetReader.next();
            if (event == XMLStreamConstants.START_ELEMENT && "v".equals(sheetReader.getLocalName())) {
                return sheetReader.getElementText().trim();
            }
            if (event == XMLStreamConstants.END_ELEMENT && "c".equals(sheetReader.getLocalName())) {
                return "";
            }
        }
        return "";
    }

    private static List<String> names(List<String> cells) {
        var names = new ArrayList<String>(cells.size());
        for (var cell : cells) {
            names.add(cell.isBlank() ? "column_" + (names.size() + 1) : cell);
        }
        return names;
    }

    private static List<String> numbered(int size) {
        var result = new ArrayList<String>(size);
        for (int index = 1; index <= size; index++) {
            result.add("column_" + index);
        }
        return result;
    }

    private static List<String> ensureSize(List<String> values, int size) {
        while (values.size() < size) {
            values.add("");
        }
        return values;
    }

    private static boolean isWorksheet(String name) {
        return name.startsWith("xl/worksheets/") && name.endsWith(".xml");
    }

    private static int columnIndex(String reference) {
        if (reference == null || reference.isEmpty()) {
            return 0;
        }
        int index = 0;
        for (int position = 0; position < reference.length(); position++) {
            var symbol = reference.charAt(position);
            if (symbol >= 'A' && symbol <= 'Z') {
                index = index * 26 + (symbol - 'A' + 1);
            } else {
                break;
            }
        }
        return Math.max(0, index - 1);
    }
}
