package io.datapulse.governance.api;

public final class TransitionRejectedException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    public TransitionRejectedException(String message) {
        super(message);
    }
}
