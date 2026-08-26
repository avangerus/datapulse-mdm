package io.datapulse.application;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.datapulse.application.worker.PipelineFailureClassifier;
import io.datapulse.application.worker.PipelineFailureClassifier.FailureClass;
import io.datapulse.application.worker.PublicationNotConfiguredException;
import io.datapulse.application.service.ConnectorConfigurationException;
import io.datapulse.persistence.api.PersistenceException;
import io.datapulse.persistence.api.PoolExhaustedException;
import java.io.IOException;
import java.net.SocketTimeoutException;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

/**
 * The classifier decides whether a failure spends the event's bounded retry budget, so a wrong
 * answer here either buries healthy business work (too eager) or restores unbounded retries (too
 * lax). Both directions are pinned by an explicit table.
 */
final class PipelineFailureClassifierTest {

    private final PipelineFailureClassifier classifier = new PipelineFailureClassifier();

    // Every database failure reaches the application module already wrapped by the persistence
    // layer, which is why the classifier reads the SQLSTATE from here and never imports JDBC.
    private static PersistenceException persistence(String sqlState) {
        return new PersistenceException("boom", sqlState, new IllegalStateException("driver failure"));
    }

    @ParameterizedTest(name = "SQLSTATE {0} is an event-class failure")
    @CsvSource({
            // The cluster guards — the deterministic, for-ever-identical failure that this whole
            // correction exists to terminate.
            "55000",
            // This codebase's own invalid-input raises.
            "22023",
            "22P02",
            "22007",
            "22001",
            // The V0037/V0038 domain-label conflict is an explicit check violation.
            "23514",
    })
    void eventClassSqlStatesBurnTheBudget(String sqlState) {
        var classification = classifier.classify(persistence(sqlState));

        assertEquals(FailureClass.EVENT, classification.failureClass());
        assertTrue(classification.recognised());
        assertTrue(classification.errorCode().contains(sqlState),
                "the diagnostic must carry the SQLSTATE so an operator can act on it: " + classification.errorCode());
    }

    @ParameterizedTest(name = "SQLSTATE {0} is infrastructure and must not burn the budget")
    @CsvSource({
            // Connection exceptions.
            "08006",
            "08001",
            // Server going away / out of capacity.
            "57P01",
            "53300",
            // Serialization failure and deadlock: retrying is exactly the right answer.
            "40001",
            "40P01",
            // Lock not available, statement cancelled.
            "55P03",
            "57014",
            // A revoked EXECUTE is how both existing certification harnesses inject faults, and a
            // mis-run GRANT is an operator accident — burying master-data events for it would be
            // unrecoverable by default.
            "42501",
            // A deploy-wide defect affects every event, not this one.
            "42883",
            "42601",
            // System/IO error.
            "58030",
    })
    void infrastructureSqlStatesDoNotBurnTheBudget(String sqlState) {
        var classification = classifier.classify(persistence(sqlState));

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass());
        assertTrue(classification.recognised());
    }

    @Test
    void poolSaturationIsInfrastructure() {
        var classification = classifier.classify(new PoolExhaustedException("no connection available"));

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass());
        assertTrue(classification.recognised());
    }

    @Test
    void anEmptySqlStateIsInfrastructure() {
        // Db reports an empty SQLSTATE for "connection pool is closed" and "interrupted while
        // waiting for a connection".
        var classification = classifier.classify(persistence(""));

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass());
        assertTrue(classification.recognised());
    }

    @Test
    void transportFailuresAnywhereInTheCauseChainAreInfrastructure() {
        var wrapped = new IllegalStateException("publish failed",
                new IOException("connection reset", new SocketTimeoutException("read timed out")));

        var classification = classifier.classify(wrapped);

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass());
        assertTrue(classification.recognised());
    }

    @Test
    void genericMalformedRuntimeDefaultsToInfrastructure() {
        var classification = classifier.classify(new IllegalArgumentException("blocking key is absent"));

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass());
        assertFalse(classification.recognised());
    }

    @Test
    void aSqlStateDeeperInTheChainStillDecides() {
        var wrapped = new IllegalStateException("command failed", persistence("55000"));

        var classification = classifier.classify(wrapped);

        assertEquals(FailureClass.EVENT, classification.failureClass());
    }

    // ---------------------------------------------------------------------------------------
    // The default branch. This is the distinguishing negative for the anti-rot mechanism: if the
    // default ever flips to EVENT, a novel driver exception during a rolling restart would
    // quarantine real business events; if the counter stops firing, that ignorance becomes silent.
    // ---------------------------------------------------------------------------------------

    private static final class UnknownRuntimeException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        UnknownRuntimeException() {
            super("a failure type this classifier has never seen");
        }
    }

    @Test
    void anUnrecognisedFailureDefaultsToInfrastructureAndIsReportedAsUnclassified() {
        var classification = classifier.classify(new UnknownRuntimeException());

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass(),
                "defaulting to EVENT would silently bury real business work in an append-only outbox");
        assertFalse(classification.recognised(),
                "the classifier's ignorance must be countable, or a new exception type restores unbounded retries in silence");
        assertEquals("unclassified:UnknownRuntimeException", classification.errorCode());
    }

    @Test
    void aCyclicCauseChainTerminates() {
        var first = new IllegalStateException("first");
        var second = new IllegalStateException("second", first);
        first.initCause(second);

        var classification = classifier.classify(second);

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass());
        assertFalse(classification.recognised());
    }

    @Test
    void aPlainConnectorConfigurationErrorRemainsEventClass() {
        var classification = classifier.classify(new ConnectorConfigurationException("source object not found"));

        assertEquals(FailureClass.EVENT, classification.failureClass());
        assertTrue(classification.recognised());
    }

    @Test
    void aConnectorWrapperAroundTransportFailureIsInfrastructure() {
        var wrapped = new ConnectorConfigurationException("connector pull failed", new IOException("connection reset"));

        var classification = classifier.classify(wrapped);

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass(),
                "the wrapper must not mask the transport cause (audit A3 remediation)");
        assertTrue(classification.recognised());
    }

    @Test
    void aConnectorWrapperAroundDbUnavailabilityIsInfrastructure() {
        var wrapped = new ConnectorConfigurationException("delivery push failed", persistence("08006"));

        var classification = classifier.classify(wrapped);

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass());
        assertTrue(classification.recognised());
    }

    @Test
    void publicationNotConfiguredIsInfrastructureAndRecognised() {
        var classification = classifier.classify(new PublicationNotConfiguredException("webhook-urls is empty"));

        assertEquals(FailureClass.INFRASTRUCTURE, classification.failureClass());
        assertTrue(classification.recognised());
        assertEquals("infrastructure:publication-not-configured", classification.errorCode());
    }
}
