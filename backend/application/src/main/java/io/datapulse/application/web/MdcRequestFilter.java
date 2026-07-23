package io.datapulse.application.web;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Establishes the per-request diagnostic context (P2-I4): a server-generated requestId and the
 * caller's X-Correlation-Id (when parseable) go into the MDC, so every structured log line of
 * the request — including the Problem response log — carries both. The requestId is echoed as
 * the X-Request-Id response header and reused by RequestContexts/ProblemDetailsHandler, which
 * makes "find the logs for this failed response" a single-id search. One INFO access line per
 * completed request records method, path, status and duration; the query string is deliberately
 * excluded (it may carry business data). Actuator traffic (scrapes, healthchecks) is skipped.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class MdcRequestFilter extends OncePerRequestFilter {

    public static final String REQUEST_ID = "requestId";
    public static final String CORRELATION_ID = "correlationId";

    private static final Logger log = LoggerFactory.getLogger(MdcRequestFilter.class);

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return request.getRequestURI().startsWith("/actuator/");
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        var requestId = UUID.randomUUID().toString();
        var started = System.nanoTime();
        MDC.put(REQUEST_ID, requestId);
        var correlationHeader = request.getHeader("X-Correlation-Id");
        if (correlationHeader != null) {
            try {
                MDC.put(CORRELATION_ID, UUID.fromString(correlationHeader.trim()).toString());
            } catch (IllegalArgumentException ignored) {
                // Controllers that require the header still reject it; an unparseable value
                // must not break correlation of the rejection log itself.
            }
        }
        response.setHeader("X-Request-Id", requestId);
        try {
            chain.doFilter(request, response);
        } finally {
            var durationMs = (System.nanoTime() - started) / 1_000_000;
            log.info("http {} {} status={} durationMs={}",
                    request.getMethod(), request.getRequestURI(), response.getStatus(), durationMs);
            MDC.clear();
        }
    }
}
