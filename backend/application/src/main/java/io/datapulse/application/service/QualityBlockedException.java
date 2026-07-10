package io.datapulse.application.service;

public final class QualityBlockedException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    public QualityBlockedException(String message) {
        super(message);
    }
}
