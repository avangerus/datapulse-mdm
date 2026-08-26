package io.datapulse.connectors.internal;

import io.datapulse.connectors.api.PullResult;
import io.datapulse.connectors.api.PullRow;
import java.util.Map;

/**
 * Common base for streaming row sources: the current row is replaced by each {@code next()} and
 * exposed as an immutable {@link PullRow}.
 */
abstract class RowSource implements PullResult {

    protected Map<String, Object> current = Map.of();

    @Override
    public PullRow current() {
        return new PullRow(current);
    }
}
