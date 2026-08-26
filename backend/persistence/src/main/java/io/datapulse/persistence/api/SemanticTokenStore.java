package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.util.List;
import java.util.UUID;

/**
 * Inverted semantic-recall index (V0050). The matching worker stores current n-gram tokens per
 * source record and asks for candidate records sharing tokens, so typo/transliteration cases that
 * miss blocking keys still reach the scorer and the steward queue.
 */
public interface SemanticTokenStore {

    void replace(TenantId tenantId, UUID sourceRecordId, String modelVersion, List<String> tokens);

    List<UUID> candidates(TenantId tenantId, UUID sourceRecordId, String entityType,
                          List<String> tokens, int limit);
}
