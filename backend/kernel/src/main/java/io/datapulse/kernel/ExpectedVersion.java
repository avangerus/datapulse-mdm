package io.datapulse.kernel;

public record ExpectedVersion(long value) {
    public ExpectedVersion {
        if (value < 0) throw new IllegalArgumentException("Version cannot be negative");
    }
}

