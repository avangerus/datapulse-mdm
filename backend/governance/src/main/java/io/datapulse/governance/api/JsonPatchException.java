package io.datapulse.governance.api;

public final class JsonPatchException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    private final String path;

    public JsonPatchException(String path, String message) {
        super(path + ": " + message);
        this.path = path;
    }

    public String path() {
        return path;
    }
}
