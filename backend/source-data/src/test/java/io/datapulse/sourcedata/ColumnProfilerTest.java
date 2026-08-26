package io.datapulse.sourcedata;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.sourcedata.api.ColumnProfiler;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

final class ColumnProfilerTest {

    private static Map<String, Object> row(String id, String name, String inn) {
        var map = new LinkedHashMap<String, Object>();
        map.put("id", id);
        map.put("name", name);
        map.put("inn", inn);
        return map;
    }

    @Test
    void aggregatesColumnsAndDetectsClassTagAndKeyCandidates() {
        var rows = List.of(
                row("1", "ООО Альфа Трейд", "7707083893"),
                row("2", "ООО Бета Логистика", "7707083894"),
                row("3", "ООО Гамма Снаб", "7707083895")
        );
        var profile = ColumnProfiler.profile(rows, false);
        assertEquals(3, profile.rowsScanned());
        assertFalse(profile.sampleTruncated());
        var byName = new java.util.HashMap<String, ColumnProfiler.ColumnProfile>();
        for (var column : profile.columns()) byName.put(column.column(), column);

        assertEquals("number", byName.get("id").classCandidate());
        assertTrue(byName.get("id").keyCandidate());
        assertEquals(3, byName.get("id").distinctEstimate());

        assertEquals("text", byName.get("name").classCandidate());
        assertTrue(byName.get("name").tagCandidates().contains("legal-name"));

        assertEquals("text", byName.get("inn").classCandidate());
        assertTrue(byName.get("inn").tagCandidates().contains("inn"));
        assertEquals(1.0, byName.get("inn").nonNullRatio());
    }

    @Test
    void rawValuesAreHiddenByDefaultAndExposedOnOptIn() {
        var rows = List.of(row("1", "ООО Альфа Трейд", "7707083893"));
        var hidden = ColumnProfiler.profile(rows, false).columns().getFirst();
        assertNull(hidden.topValues().getFirst().value());
        assertFalse(hidden.topValues().getFirst().fingerprint().isEmpty());

        var shown = ColumnProfiler.profile(rows, true).columns().getFirst();
        assertEquals("1", shown.topValues().getFirst().value());
    }

    @Test
    void missingKeysAndBlankValuesAreCountedAsNullAndEmpty() {
        var rows = new ArrayList<Map<String, Object>>();
        rows.add(row("1", "ООО Альфа Трейд", "7707083893"));
        var second = row("2", "   ", null);
        rows.add(second);
        var profile = ColumnProfiler.profile(rows, false);
        var inn = profile.columns().stream().filter(column -> column.column().equals("inn")).findFirst().orElseThrow();
        assertEquals(1, inn.nullCount());
        assertEquals(0.5, inn.nonNullRatio());
        var name = profile.columns().stream().filter(column -> column.column().equals("name")).findFirst().orElseThrow();
        assertEquals(1, name.emptyCount());
    }

    @Test
    void sampleIsBoundedAndTruncated() {
        var rows = new ArrayList<Map<String, Object>>();
        for (int index = 0; index < 1200; index++) {
            rows.add(row(String.valueOf(index), "ООО Фирма " + index, "7707083893"));
        }
        var profile = ColumnProfiler.profile(rows, 200, false);
        assertEquals(1200, profile.rowsScanned());
        assertTrue(profile.sampleTruncated());
        assertTrue(profile.columns().getFirst().distinctEstimate() > 0);
    }

    @Test
    void scanIsBoundedByMaxScanRows() {
        var rows = new ArrayList<Map<String, Object>>();
        for (int index = 0; index < 1200; index++) {
            rows.add(row(String.valueOf(index), "ООО Фирма " + index, "7707083893"));
        }
        var profile = ColumnProfiler.profile(rows, 200, 500, false);
        assertEquals(500, profile.rowsScanned());
        assertTrue(profile.sampleTruncated());
    }

    @Test
    void driftDetectsChangedTopKDwellWhenSmallSetsOverlap() {
        var baseline = ColumnProfiler.profile(List.of(
                row("1", "ООО Альфа", "7707083893"),
                row("2", "ООО Бета", "7707083894"),
                row("3", "ООО Гамма", "7707083895"),
                row("4", "ООО Дельта", "7707083896"),
                row("5", "ООО Эпсилон", "7707083897")
        ), false);
        var fresh = ColumnProfiler.profile(List.of(
                row("1", "ООО Игрек", "7707083893"),
                row("2", "ООО Зет", "7707083894"),
                row("3", "ООО Эта", "7707083895"),
                row("4", "ООО Тета", "7707083896"),
                row("5", "ООО Йота", "7707083897")
        ), false);
        var drifts = ColumnProfiler.drift(fresh, baseline);
        assertTrue(drifts.stream().anyMatch(item -> item.contains("top-K")), drifts.toString());
    }

    @Test
    void driftDetectsChangesAndIgnoresIdenticalParties() {
        var baselineRows = List.of(
                row("1", "ООО Альфа Трейд", "7707083893"),
                row("2", "ООО Бета Логистика", "7707083894"),
                row("3", "ООО Гамма Снаб", "7707083895")
        );
        var baseline = ColumnProfiler.profile(baselineRows, false);
        assertEquals(List.of(), ColumnProfiler.drift(ColumnProfiler.profile(baselineRows, false), baseline));

        var drifted = List.of(
                row("1", "ООО Альфа Трейд", "7707083893"),
                row("2", "ООО Бета Логистика", "не телефон"),
                row("3", "ООО Гамма Снаб", "тоже не телефон")
        );
        var drifts = ColumnProfiler.drift(ColumnProfiler.profile(drifted, false), baseline);
        assertTrue(drifts.stream().anyMatch(item -> item.contains("inn") && item.contains("теги")));
    }
}
