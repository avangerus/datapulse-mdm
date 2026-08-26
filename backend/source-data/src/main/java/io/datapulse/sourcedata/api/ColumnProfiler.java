package io.datapulse.sourcedata.api;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * One-pass, bounded-memory column profiler (W2′, design 02 §2). Input is a stream of rows: a
 * reservoir sample of up to {@code sampleCap} rows is kept, and every aggregate is computed over
 * that sample. Scanning is bounded by {@code maxScanRows} so onboarding never walks an entire
 * large source. Raw sample values are kept in memory during profiling but are NEVER returned or
 * persisted unless {@code includeRawSamples} is set; otherwise only fingerprints are exposed.
 */
public final class ColumnProfiler {

    private static final int DEFAULT_SAMPLE_CAP = 500;
    private static final int DISTINCT_CAP = 10_000;
    private static final int TOP_K = 10;

    private static final Pattern INN = Pattern.compile("^\\d{10}$");
    private static final Pattern EMAIL = Pattern.compile("^\\S+@\\S+\\.\\S+$");
    private static final Pattern PHONE = Pattern.compile("^\\+?[0-9][0-9 ()-]{5,24}$");
    private static final Pattern DATE_ISO = Pattern.compile("^\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?(Z|[+-]\\d{2}:?\\d{2})?)?$");
    private static final Set<String> BOOLEANS = Set.of("true", "false", "да", "нет", "1", "0");
    private static final Set<String> LEGAL_FORMS = Set.of("ооо", "зао", "пао", "ао", "ип", "оао", "оо");
    private static final String[] TAG_PATTERNS = {
            "inn", "email", "phone", "legal-name", "person-name",
    };

    private ColumnProfiler() {
    }

    public static ProfileSet profile(Iterable<Map<String, Object>> rows, boolean includeRawSamples) {
        return profile(rows, DEFAULT_SAMPLE_CAP, Long.MAX_VALUE, includeRawSamples);
    }

    public static ProfileSet profile(Iterable<Map<String, Object>> rows, int sampleCap, boolean includeRawSamples) {
        return profile(rows, sampleCap, Long.MAX_VALUE, includeRawSamples);
    }

    public static ProfileSet profile(Iterable<Map<String, Object>> rows, int sampleCap, long maxScanRows, boolean includeRawSamples) {
        Objects.requireNonNull(rows, "rows");
        if (sampleCap < 1) throw new IllegalArgumentException("sampleCap must be positive");
        if (maxScanRows < 1) throw new IllegalArgumentException("maxScanRows must be positive");
        var reservoir = new ArrayList<Map<String, Object>>();
        var seed = new java.util.Random(0x5EED);
        long scanned = 0;
        var iterator = rows.iterator();
        while (iterator.hasNext() && scanned < maxScanRows) {
            var row = iterator.next();
            if (row == null) continue;
            scanned++;
            if (reservoir.size() < sampleCap) {
                reservoir.add(row);
            } else {
                var index = seed.nextLong(scanned);
                if (index < sampleCap) {
                    reservoir.set((int) index, row);
                }
            }
        }
        var columns = new LinkedHashMap<String, Accumulator>();
        for (var row : reservoir) {
            for (var entry : row.entrySet()) {
                columns.computeIfAbsent(entry.getKey(), Accumulator::new).accept(entry.getValue());
            }
        }
        var result = new ArrayList<ColumnProfile>(columns.size());
        for (var accumulator : columns.values()) {
            result.add(accumulator.snapshot(reservoir.size(), includeRawSamples));
        }
        return new ProfileSet(List.copyOf(result), scanned, scanned > sampleCap);
    }

    /** Compares a fresh profile against the previous reference profile and lists drifts. */
    public static List<String> drift(ProfileSet fresh, ProfileSet reference) {
        if (reference == null) return List.of();
        var drifts = new ArrayList<String>();
        var byName = new HashMap<String, ColumnProfile>();
        for (var column : reference.columns()) byName.put(column.column(), column);
        for (var column : fresh.columns()) {
            var previous = byName.get(column.column());
            if (previous == null) continue;
            if (Math.abs(previous.nonNullRatio() - column.nonNullRatio()) > 0.1) {
                drifts.add(column.column() + ": доля непустых изменилась "
                        + String.format(Locale.ROOT, "%.2f", previous.nonNullRatio()) + " -> "
                        + String.format(Locale.ROOT, "%.2f", column.nonNullRatio()));
            }
            var overlap = topFingerprintOverlap(previous.topValues(), column.topValues());
            var smallest = Math.min(previous.topValues().size(), column.topValues().size());
            if (smallest >= 3 && overlap * 2 < smallest) {
                drifts.add(column.column() + ": состав top-K изменился "
                        + previous.topValues().size() + " -> " + column.topValues().size());
            }
            if (!previous.classCandidate().equals(column.classCandidate())) {
                drifts.add(column.column() + ": класс изменился " + previous.classCandidate() + " -> " + column.classCandidate());
            }
            if (!previous.tagCandidates().equals(column.tagCandidates())) {
                drifts.add(column.column() + ": семантические теги изменились " + previous.tagCandidates() + " -> " + column.tagCandidates());
            }
        }
        return List.copyOf(drifts);
    }

    private static long topFingerprintOverlap(List<TopValue> previous, List<TopValue> fresh) {
        var freshFingerprints = new java.util.HashSet<String>();
        for (var value : fresh) freshFingerprints.add(value.fingerprint());
        long overlap = 0;
        for (var value : previous) {
            if (freshFingerprints.contains(value.fingerprint())) overlap++;
        }
        return overlap;
    }

    /** Canonical JSON-ready representation of a profile set (aggregates only). */
    public static Map<String, Object> toJson(ProfileSet profile) {
        var columns = new ArrayList<Map<String, Object>>();
        for (var column : profile.columns()) {
            var entry = new LinkedHashMap<String, Object>();
            entry.put("column", column.column());
            entry.put("nonNullCount", column.nonNullCount());
            entry.put("nullCount", column.nullCount());
            entry.put("emptyCount", column.emptyCount());
            entry.put("minLength", column.minLength());
            entry.put("maxLength", column.maxLength());
            entry.put("avgLength", column.avgLength());
            entry.put("topValues", column.topValues().stream().map(value -> {
                var top = new LinkedHashMap<String, Object>();
                top.put("fingerprint", value.fingerprint());
                top.put("value", value.value());
                top.put("count", value.count());
                return top;
            }).toList());
            entry.put("distinctEstimate", column.distinctEstimate());
            entry.put("distinctOverflow", column.distinctOverflow());
            entry.put("classCandidate", column.classCandidate());
            entry.put("tagCandidates", column.tagCandidates());
            entry.put("keyCandidate", column.keyCandidate());
            entry.put("nonNullRatio", column.nonNullRatio());
            columns.add(entry);
        }
        var result = new LinkedHashMap<String, Object>();
        result.put("columns", columns);
        result.put("rowsScanned", profile.rowsScanned());
        result.put("sampleTruncated", profile.sampleTruncated());
        return result;
    }

    @SuppressWarnings("unchecked")
    public static ProfileSet fromJson(Object value) {
        if (!(value instanceof Map<?, ?> map)) {
            throw new IllegalArgumentException("profile must be an object");
        }
        var columns = new ArrayList<ColumnProfile>();
        if (map.get("columns") instanceof List<?> list) {
            for (var item : list) {
                if (!(item instanceof Map<?, ?> m)) continue;
                columns.add(new ColumnProfile(
                        asText(m.get("column")),
                        asLong(m.get("nonNullCount")),
                        asLong(m.get("nullCount")),
                        asLong(m.get("emptyCount")),
                        (int) asLong(m.get("minLength")),
                        (int) asLong(m.get("maxLength")),
                        asDouble(m.get("avgLength")),
                        topValues(m.get("topValues")),
                        asLong(m.get("distinctEstimate")),
                        Boolean.TRUE.equals(m.get("distinctOverflow")),
                        asText(m.get("classCandidate")),
                        stringList(m.get("tagCandidates")),
                        Boolean.TRUE.equals(m.get("keyCandidate")),
                        asDouble(m.get("nonNullRatio"))
                ));
            }
        }
        return new ProfileSet(columns, asLong(map.get("rowsScanned")), Boolean.TRUE.equals(map.get("sampleTruncated")));
    }

    @SuppressWarnings("unchecked")
    private static List<TopValue> topValues(Object value) {
        var result = new ArrayList<TopValue>();
        if (value instanceof List<?> list) {
            for (var item : list) {
                if (!(item instanceof Map<?, ?> m)) continue;
                result.add(new TopValue(asText(m.get("fingerprint")), m.get("value") == null ? null : asText(m.get("value")), asLong(m.get("count"))));
            }
        }
        return List.copyOf(result);
    }

    private static List<String> stringList(Object value) {
        if (!(value instanceof List<?> list)) return List.of();
        var result = new ArrayList<String>();
        for (var item : list) {
            if (item instanceof String text) result.add(text);
        }
        return List.copyOf(result);
    }

    private static String asText(Object value) {
        return value instanceof String text ? text : "";
    }

    private static long asLong(Object value) {
        return value instanceof Number number ? number.longValue() : 0L;
    }

    private static double asDouble(Object value) {
        return value instanceof Number number ? number.doubleValue() : 0.0;
    }

    public record ProfileSet(List<ColumnProfile> columns, long rowsScanned, boolean sampleTruncated) {
        public ProfileSet {
            columns = List.copyOf(columns);
        }
    }

    public record ColumnProfile(
            String column,
            long nonNullCount,
            long nullCount,
            long emptyCount,
            int minLength,
            int maxLength,
            double avgLength,
            List<TopValue> topValues,
            long distinctEstimate,
            boolean distinctOverflow,
            String classCandidate,
            List<String> tagCandidates,
            boolean keyCandidate,
            double nonNullRatio
    ) {
    }

    public record TopValue(String fingerprint, String value, long count) {
    }

    private static final class Accumulator {
        private final String column;
        private long nonNull;
        private long empty;
        private long totalLength;
        private int minLength = Integer.MAX_VALUE;
        private int maxLength;
        private final Map<String, Long> counts = new LinkedHashMap<>();
        private final Map<String, String> rawSamples = new HashMap<>();
        private final Set<String> distinct = new java.util.HashSet<>();
        private boolean distinctOverflow;
        private boolean allNumeric = true;
        private boolean allDate = true;
        private boolean allBoolean = true;
        private final Map<String, Long> tagHits = new HashMap<>();

        private Accumulator(String column) {
            this.column = column;
        }

        private void accept(Object raw) {
            if (raw == null) return;
            nonNull++;
            var text = raw instanceof String string ? string.trim() : String.valueOf(raw);
            if (text.isEmpty()) {
                empty++;
                return;
            }
            var length = text.length();
            totalLength += length;
            if (length < minLength) minLength = length;
            if (length > maxLength) maxLength = length;
            var fp = fingerprint(text);
            counts.merge(fp, 1L, Long::sum);
            if (!rawSamples.containsKey(fp)) {
                rawSamples.put(fp, text);
            }
            if (distinct.size() < DISTINCT_CAP) {
                distinct.add(fp);
            } else {
                distinctOverflow = true;
            }
            if (!isNumeric(text)) allNumeric = false;
            if (!DATE_ISO.matcher(text).matches()) allDate = false;
            if (!BOOLEANS.contains(text.toLowerCase(Locale.ROOT))) allBoolean = false;
            for (var tag : TAG_PATTERNS) {
                if (matchesTag(tag, text)) tagHits.merge(tag, 1L, Long::sum);
            }
        }

        private ColumnProfile snapshot(long sampleSize, boolean includeRawSamples) {
            var topValues = counts.entrySet().stream()
                    .sorted(Map.Entry.<String, Long>comparingByValue(Comparator.reverseOrder())
                            .thenComparing(Map.Entry.comparingByKey()))
                    .limit(TOP_K)
                    .map(entry -> new TopValue(
                            entry.getKey(),
                            includeRawSamples ? rawSamples.get(entry.getKey()) : null,
                            entry.getValue()))
                    .toList();
            var classCandidate = !allNumeric ? (allDate ? "date" : (allBoolean ? "flag" : "text"))
                    : (nonNull == 0 ? "unknown" : "number");
            var tags = tagHits.entrySet().stream()
                    .filter(entry -> entry.getValue() * 2 >= nonNull)
                    .map(Map.Entry::getKey)
                    .sorted()
                    .toList();
            // A semantic tag (inn/email/phone/name) marks the column as text-like even when the
            // values look numeric (e.g. 10-digit tax ids) — the tag describes the meaning, not
            // arithmetic value.
            if (!tags.isEmpty() && "number".equals(classCandidate)) {
                classCandidate = "text";
            }
            var ratio = sampleSize == 0 ? 0.0 : (double) (nonNull - empty) / sampleSize;
            var keyCandidate = ratio == 1.0 && !distinctOverflow && distinct.size() == nonNull && nonNull > 1;
            return new ColumnProfile(
                    column,
                    nonNull,
                    Math.max(0, sampleSize - nonNull),
                    empty,
                    minLength == Integer.MAX_VALUE ? 0 : minLength,
                    maxLength,
                    nonNull == 0 ? 0.0 : (double) totalLength / nonNull,
                    topValues,
                    distinctOverflow ? DISTINCT_CAP : distinct.size(),
                    distinctOverflow,
                    classCandidate,
                    tags,
                    keyCandidate,
                    Math.round(ratio * 100.0) / 100.0
            );
        }
    }

    private static boolean isNumeric(String text) {
        try {
            new BigDecimal(text);
            return true;
        } catch (NumberFormatException exception) {
            return false;
        }
    }

    private static boolean matchesTag(String tag, String text) {
        var lowered = text.toLowerCase(Locale.ROOT);
        return switch (tag) {
            case "inn" -> INN.matcher(text).matches() || INN.matcher(text.replaceAll("\\D", "")).matches();
            case "email" -> EMAIL.matcher(text).matches();
            case "phone" -> PHONE.matcher(text).matches();
            case "legal-name" -> LEGAL_FORMS.stream().anyMatch(lowered::contains) && hasCyrillic(lowered);
            case "person-name" -> !LEGAL_FORMS.stream().anyMatch(lowered::contains)
                    && hasCyrillic(lowered) && lowered.trim().split("\\s+").length >= 2;
            default -> false;
        };
    }

    private static boolean hasCyrillic(String text) {
        return text.codePoints().anyMatch(codePoint -> codePoint >= 0x0410 && codePoint <= 0x044F);
    }

    private static String fingerprint(String text) {
        try {
            var digest = MessageDigest.getInstance("SHA-256");
            var bytes = digest.digest(text.getBytes(StandardCharsets.UTF_8));
            var hex = new StringBuilder(16);
            for (int index = 0; index < 8; index++) {
                hex.append(String.format(Locale.ROOT, "%02x", bytes[index]));
            }
            return hex.toString();
        } catch (java.security.NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
