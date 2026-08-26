package io.datapulse.connectors.api;

import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.Test;

class PullRequestTest {

    @Test
    void rejectsMultiStatementQueries() {
        assertThrows(IllegalArgumentException.class, () -> new PullRequest(
                "jdbc:postgresql://db:5432/source",
                "reader",
                "secret",
                "SELECT * FROM t; DROP TABLE t"
        ));
    }

    @Test
    void acceptsReadOnlyQuery() {
        new PullRequest(
                "jdbc:postgresql://db:5432/source",
                "reader",
                "secret",
                "SELECT id, name FROM counterparties"
        );
    }
}
