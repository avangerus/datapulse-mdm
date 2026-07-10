package io.datapulse.persistence.api;

import io.datapulse.kernel.AtomicMutation;
import java.util.List;
import java.util.UUID;

public interface AtomicMutationStore {
    CommitReceipt commit(AtomicMutation mutation);

    record CommitReceipt(long newVersion, int changes, int auditFacts, int outboxFacts, List<UUID> resultIds) {
        public CommitReceipt {
            if (newVersion < 1 || changes < 1 || auditFacts < 1 || outboxFacts < 1) {
                throw new IllegalArgumentException("An atomic commit cannot be partial or empty");
            }
            resultIds = List.copyOf(resultIds);
        }
    }
}
