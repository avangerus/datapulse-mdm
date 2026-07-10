package io.datapulse.identity.internal;

public final class StringSimilarity {

    private static final double WINKLER_SCALING = 0.1;
    private static final int WINKLER_PREFIX_LIMIT = 4;

    private StringSimilarity() {
    }

    public static double jaroWinkler(String left, String right) {
        var jaro = jaro(left, right);
        if (jaro <= 0.7) return jaro;
        var prefix = 0;
        var limit = Math.min(WINKLER_PREFIX_LIMIT, Math.min(left.length(), right.length()));
        while (prefix < limit && left.charAt(prefix) == right.charAt(prefix)) prefix++;
        return jaro + prefix * WINKLER_SCALING * (1 - jaro);
    }

    private static double jaro(String left, String right) {
        if (left.isEmpty() && right.isEmpty()) return 1.0;
        if (left.isEmpty() || right.isEmpty()) return 0.0;
        if (left.equals(right)) return 1.0;
        var window = Math.max(left.length(), right.length()) / 2 - 1;
        var leftMatched = new boolean[left.length()];
        var rightMatched = new boolean[right.length()];
        var matches = 0;
        for (var i = 0; i < left.length(); i++) {
            var from = Math.max(0, i - window);
            var to = Math.min(right.length() - 1, i + window);
            for (var j = from; j <= to; j++) {
                if (!rightMatched[j] && left.charAt(i) == right.charAt(j)) {
                    leftMatched[i] = true;
                    rightMatched[j] = true;
                    matches++;
                    break;
                }
            }
        }
        if (matches == 0) return 0.0;
        var transpositions = 0;
        var cursor = 0;
        for (var i = 0; i < left.length(); i++) {
            if (!leftMatched[i]) continue;
            while (!rightMatched[cursor]) cursor++;
            if (left.charAt(i) != right.charAt(cursor)) transpositions++;
            cursor++;
        }
        double m = matches;
        return (m / left.length() + m / right.length() + (m - transpositions / 2.0) / m) / 3.0;
    }
}
