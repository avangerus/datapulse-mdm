package io.datapulse.application.worker;

import io.datapulse.application.service.QualityBlockedException;
import io.datapulse.application.service.ConnectorConfigurationException;
import io.datapulse.controlplane.api.ModelFormatException;
import io.datapulse.governance.api.JsonPatchException;
import io.datapulse.governance.api.TransitionRejectedException;
import io.datapulse.persistence.api.PersistenceException;
import io.datapulse.persistence.api.PoolExhaustedException;
import java.io.IOException;
import java.time.DateTimeException;
import java.util.IdentityHashMap;
import org.springframework.stereotype.Component;

/**
 * Separates a failure that belongs to ONE EVENT from a failure that belongs to the
 * INFRASTRUCTURE underneath every event.
 *
 * <p>Before V0040 no such distinction existed anywhere: {@code PipelineWorker.drain} caught
 * {@code RuntimeException} wholesale and recorded the class name into an {@code error_code} that
 * nothing ever read back. That was harmless only because retries were unbounded. Once a bounded
 * budget decides when work is abandoned, the distinction becomes load-bearing — a database outage
 * must not spend the budget that belongs to a bad record.
 *
 * <p>The rule is an explicit allowlist in both directions, and an unrecognised failure falls
 * through to {@link FailureClass#INFRASTRUCTURE}. The asymmetry of cost decides that default:
 *
 * <ul>
 *   <li>defaulting to EVENT would silently bury real business work in an append-only outbox after
 *       a handful of ticks — irreversible by default, and invisible until someone reads a gauge;
 *   <li>defaulting to INFRASTRUCTURE degrades to a loud, bounded, self-healing stall: the event
 *       stays in the backlog gauge, the backlog-age alerts fire on the real product signal, and
 *       every hit increments {@code datapulse.pipeline.unclassified.failures}.
 * </ul>
 *
 * <p>Only an explicit event-class failure spends the event budget. That is deliberately a
 * fail-open choice for safety: an unknown or infrastructure failure remains visible in the
 * backlog and can be fixed without first recovering an event from irreversible quarantine.
 */
@Component
public class PipelineFailureClassifier {

    public enum FailureClass {
        EVENT("event"),
        INFRASTRUCTURE("infrastructure");

        private final String wireName;

        FailureClass(String wireName) {
            this.wireName = wireName;
        }

        /** The value written to {@code mdm_delivery.delivery_attempt.failure_class}. */
        public String wireName() {
            return wireName;
        }
    }

    /**
     * @param failureClass what the database is told, and therefore whether the event budget burns
     * @param errorCode    the diagnostic written to {@code delivery_attempt.error_code}
     * @param recognised   false when the classifier fell through to its default; counted and
     *                     alerted so its ignorance can never be silent
     */
    public record Classification(FailureClass failureClass, String errorCode, boolean recognised) {
    }

    public Classification classify(Throwable failure) {
        if (failure == null) {
            return new Classification(FailureClass.INFRASTRUCTURE, "unclassified:none", false);
        }
        var seen = new IdentityHashMap<Throwable, Boolean>();
        // A ConnectorConfigurationException is used for BOTH genuine configuration errors (EVENT)
        // and wrapped transport failures (INFRASTRUCTURE). The cause decides, not the wrapper
        // (audit A3 remediation): we remember the wrapper, keep walking the chain, and only fall
        // back to EVENT if the chain contains no infrastructure marker.
        Throwable connectorConfiguration = null;
        for (var cause = failure; cause != null && seen.put(cause, Boolean.TRUE) == null; cause = cause.getCause()) {
            // Pool saturation keeps its own dedicated type in the persistence layer and is
            // deliberately not folded into PersistenceException.isUnavailable().
            if (cause instanceof PoolExhaustedException) {
                return decided(FailureClass.INFRASTRUCTURE, "pool-exhausted");
            }
            if (cause instanceof PublicationNotConfiguredException) {
                return decided(FailureClass.INFRASTRUCTURE, "publication-not-configured");
            }
            if (cause instanceof PersistenceException persistence) {
                // Reuse the already-reviewed availability taxonomy rather than restating it.
                if (persistence.isUnavailable()) {
                    return decided(FailureClass.INFRASTRUCTURE, sqlStateLabel(persistence.sqlState()));
                }
                var bySqlState = bySqlState(persistence.sqlState());
                if (bySqlState != null) {
                    return decided(bySqlState, sqlStateLabel(persistence.sqlState()));
                }
            }
            if (isEventShaped(cause)) {
                return decided(FailureClass.EVENT, cause.getClass().getSimpleName());
            }
            // SocketTimeoutException, ConnectException, UnknownHostException and SSLException all
            // extend IOException, so one branch covers the whole transport family.
            if (cause instanceof IOException) {
                return decided(FailureClass.INFRASTRUCTURE, cause.getClass().getSimpleName());
            }
            if (cause instanceof ConnectorConfigurationException wrapper && connectorConfiguration == null) {
                connectorConfiguration = wrapper;
                continue;
            }
        }
        if (connectorConfiguration != null) {
            return decided(FailureClass.EVENT, "connector-configuration");
        }
        return new Classification(
                FailureClass.INFRASTRUCTURE, "unclassified:" + failure.getClass().getSimpleName(), false);
    }

    private static boolean isEventShaped(Throwable cause) {
        return cause instanceof ModelFormatException
                || cause instanceof JsonPatchException
                || cause instanceof TransitionRejectedException
                || cause instanceof QualityBlockedException
                // Jackson's own exception hierarchy is deliberately NOT named here: it is not on
                // this module's compile classpath. A raw parser/runtime failure falls through to
                // infrastructure so a deploy defect cannot bury an event irreversibly.
                || cause instanceof DateTimeException;
    }

    /**
     * SQLSTATE is the only failure signal PostgreSQL sets deterministically, so it decides first.
     * It is read from {@link PersistenceException} and never from a raw driver exception: every
     * database failure reaches this module already wrapped by the persistence layer, and the
     * architecture gate correctly forbids this module from importing JDBC directly.
     *
     * <p>Two choices here are deliberate and would otherwise look like mistakes. {@code 42501}
     * (insufficient_privilege) and the rest of class 42 are INFRASTRUCTURE: both existing
     * certification harnesses inject faults by revoking EXECUTE, and an {@code undefined_function}
     * is a deploy-wide defect affecting every event rather than a property of this one — burying
     * the whole backlog after a bad deploy would be the worse failure. {@code 55000} is EVENT
     * because it is what the cluster guards raise, which is precisely the deterministic,
     * for-ever-identical failure this whole correction exists to terminate.
     */
    private static FailureClass bySqlState(String raw) {
        if (raw == null) {
            return null;
        }
        var state = raw.trim();
        if (state.isEmpty()) {
            // Db reports an empty SQLSTATE for "connection pool is closed" and "interrupted while
            // waiting for a connection" — both infrastructure, neither the event's fault.
            return FailureClass.INFRASTRUCTURE;
        }
        // Exact codes before class prefixes: 55000 and 55P03 sit in the same class and differ.
        switch (state) {
            // 55000 is the explicit product guard state. The other event states are
            // narrow data-domain contracts, not the whole SQLSTATE class.
            case "55000", "22023", "22P02", "22007", "22001", "23514" -> {
                return FailureClass.EVENT;
            }
            case "55P03", "57014" -> {
                return FailureClass.INFRASTRUCTURE;
            }
            default -> {
                // fall through to the class-prefix rules
            }
        }
        var sqlClass = state.length() >= 2 ? state.substring(0, 2) : state;
        return switch (sqlClass) {
            // 08 connection, 40 rollback (serialization failure, deadlock), 42 syntax/access,
            // 53 insufficient resources, 57 operator intervention, 58 system error.
            case "08", "40", "42", "53", "57", "58" -> FailureClass.INFRASTRUCTURE;
            default -> null;
        };
    }

    private static String sqlStateLabel(String raw) {
        return raw == null || raw.isBlank() ? "no-sqlstate" : raw.trim();
    }

    private static Classification decided(FailureClass failureClass, String detail) {
        return new Classification(failureClass, failureClass.wireName() + ":" + detail, true);
    }
}
