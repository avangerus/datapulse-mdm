package io.datapulse.application.web;

import io.datapulse.controlplane.api.ModelFormatException;
import io.datapulse.governance.api.JsonPatchException;
import io.datapulse.governance.api.TransitionRejectedException;
import io.datapulse.persistence.api.PersistenceException;
import io.datapulse.persistence.api.PoolExhaustedException;
import java.net.URI;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.server.ResponseStatusException;

@RestControllerAdvice
public class ProblemDetailsHandler {

    private static final Logger log = LoggerFactory.getLogger(ProblemDetailsHandler.class);

    // Saturated connection pool is an infrastructure state, not a business rejection: answer
    // 503 (retryable) with its own title so it can never be misread as a 422 "Command
    // rejected". Declared before the base PersistenceException handler; Spring picks the most
    // specific exception type. (P2-I4)
    @ExceptionHandler(PoolExhaustedException.class)
    ProblemDetail poolExhausted(PoolExhaustedException exception) {
        return problem(HttpStatus.SERVICE_UNAVAILABLE, "Service temporarily unavailable",
                "The service is saturated; please retry shortly");
    }

    @ExceptionHandler(PersistenceException.class)
    ProblemDetail persistence(PersistenceException exception) {
        // P2-I5 (closes the P2-I4 residual): a torn or unavailable database connection must answer
        // 503, exactly like a saturated pool does — never the business-shaped 422 that told an
        // operator to look for a data problem while the database was down.
        if (exception.isUnavailable()) {
            return problem(HttpStatus.SERVICE_UNAVAILABLE, "Service temporarily unavailable",
                    "The database is not reachable; please retry shortly");
        }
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

    // P2-I4: every error that reaches the web layer must carry the request's requestId, or an
    // operator cannot correlate the user-visible failure with logs/audit. Anything unhandled is
    // a 500 whose detail deliberately stays generic (internal messages can echo SQL/state) —
    // the requestId is the pointer to the full story in the structured log.
    @ExceptionHandler(Exception.class)
    ProblemDetail unexpected(Exception exception) throws Exception {
        // Security decisions belong to the security filter chain (401/403), never to this
        // advice — rethrow so ExceptionTranslationFilter keeps its semantics.
        if (exception instanceof org.springframework.security.access.AccessDeniedException
                || exception instanceof org.springframework.security.core.AuthenticationException) {
            throw exception;
        }
        // The frozen numeric-boundary corpus PINS the parser-limit rejection to Spring's
        // default body-not-readable shape (no ProblemDetail type/detail): rethrow so
        // DefaultHandlerExceptionResolver keeps producing exactly that classic 400. The
        // response still carries X-Request-Id and the access log still records the requestId,
        // so operator correlation survives without touching the frozen contract.
        if (exception instanceof org.springframework.http.converter.HttpMessageNotReadableException) {
            throw exception;
        }
        // Framework web exceptions (missing header/parameter, unknown path, wrong method, ...)
        // already know their correct status and safe title/detail — keep them, only stamping
        // the correlating requestId; everything else is a generic 500.
        if (exception instanceof org.springframework.web.ErrorResponse errorResponse) {
            var body = errorResponse.getBody();
            return problem(HttpStatus.valueOf(errorResponse.getStatusCode().value()), body.getTitle(), body.getDetail());
        }
        log.error("unhandled exception: {}: {}", exception.getClass().getName(), exception.getMessage());
        return problem(HttpStatus.INTERNAL_SERVER_ERROR, "Unexpected error",
                "An unexpected error occurred; quote the requestId when reporting");
    }

    private static ProblemDetail problem(HttpStatus status, String title, String detail) {
        var problem = ProblemDetail.forStatus(status);
        problem.setType(URI.create("https://datapulse.io/problems/" + status.value()));
        problem.setTitle(title == null ? status.getReasonPhrase() : title);
        if (detail != null) {
            problem.setDetail(detail);
        }
        // The response requestId IS the MDC requestId of this request (set by MdcRequestFilter),
        // so an operator can find the matching structured log lines and audit rows by one id.
        // The log line carries status/title only — free-text details can echo database error
        // text and belong in the response, not the log. (P2-I4)
        var requestId = MDC.get(MdcRequestFilter.REQUEST_ID);
        if (requestId == null) {
            requestId = UUID.randomUUID().toString();
        }
        problem.setProperty("requestId", requestId);
        if (status.is5xxServerError()) {
            log.error("problem response status={} title=\"{}\" requestId={}", status.value(), problem.getTitle(), requestId);
        } else {
            log.warn("problem response status={} title=\"{}\" requestId={}", status.value(), problem.getTitle(), requestId);
        }
        return problem;
    }
}
