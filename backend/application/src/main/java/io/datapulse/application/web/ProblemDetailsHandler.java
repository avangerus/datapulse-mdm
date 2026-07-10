package io.datapulse.application.web;

import io.datapulse.controlplane.api.ModelFormatException;
import io.datapulse.governance.api.JsonPatchException;
import io.datapulse.governance.api.TransitionRejectedException;
import io.datapulse.persistence.api.PersistenceException;
import java.net.URI;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.server.ResponseStatusException;

@RestControllerAdvice
public class ProblemDetailsHandler {

    @ExceptionHandler(PersistenceException.class)
    ProblemDetail persistence(PersistenceException exception) {
        if (exception.isConflict()) {
            return problem(HttpStatus.CONFLICT, "Conflicting change", exception.getMessage());
        }
        if (exception.isForbidden()) {
            return problem(HttpStatus.FORBIDDEN, "Operation forbidden by data policy", exception.getMessage());
        }
        return problem(HttpStatus.UNPROCESSABLE_CONTENT, "Command rejected", exception.getMessage());
    }

    @ExceptionHandler(TransitionRejectedException.class)
    ProblemDetail transition(TransitionRejectedException exception) {
        return problem(HttpStatus.CONFLICT, "Lifecycle transition rejected", exception.getMessage());
    }

    @ExceptionHandler(JsonPatchException.class)
    ProblemDetail patch(JsonPatchException exception) {
        return problem(HttpStatus.UNPROCESSABLE_CONTENT, "JSON patch cannot be applied", exception.getMessage());
    }

    @ExceptionHandler(io.datapulse.application.service.QualityBlockedException.class)
    ProblemDetail qualityBlocked(io.datapulse.application.service.QualityBlockedException exception) {
        return problem(HttpStatus.UNPROCESSABLE_CONTENT, "Blocked by data quality issues", exception.getMessage());
    }

    @ExceptionHandler(ModelFormatException.class)
    ProblemDetail model(ModelFormatException exception) {
        return problem(HttpStatus.UNPROCESSABLE_CONTENT, "Invalid entity model", exception.getMessage());
    }

    @ExceptionHandler(IllegalArgumentException.class)
    ProblemDetail badRequest(IllegalArgumentException exception) {
        return problem(HttpStatus.BAD_REQUEST, "Invalid request", exception.getMessage());
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    ProblemDetail invalidBody(MethodArgumentNotValidException exception) {
        return problem(HttpStatus.BAD_REQUEST, "Invalid request body", exception.getBody().getDetail());
    }

    @ExceptionHandler(ResponseStatusException.class)
    ProblemDetail status(ResponseStatusException exception) {
        return problem(HttpStatus.valueOf(exception.getStatusCode().value()), exception.getReason(), exception.getReason());
    }

    private static ProblemDetail problem(HttpStatus status, String title, String detail) {
        var problem = ProblemDetail.forStatus(status);
        problem.setType(URI.create("https://datapulse.io/problems/" + status.value()));
        problem.setTitle(title == null ? status.getReasonPhrase() : title);
        if (detail != null) {
            problem.setDetail(detail);
        }
        problem.setProperty("requestId", UUID.randomUUID().toString());
        return problem;
    }
}
