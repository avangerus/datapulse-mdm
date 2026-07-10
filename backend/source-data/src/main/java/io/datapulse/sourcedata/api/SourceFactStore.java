package io.datapulse.sourcedata.api;

import io.datapulse.kernel.AtomicMutation;

public interface SourceFactStore {
    AtomicMutation append(SourceRecordVersion fact);
}

