package io.datapulse.controlplane.api;

public final class ModelFormatException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    private final String path;

    public ModelFormatException(String path, String message) {
        super(path + ": " + message);
        this.path = path;
    }

    public String path() {
        return path;
    }
}
