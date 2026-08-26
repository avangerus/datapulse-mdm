package io.datapulse.persistence.api;

import io.datapulse.kernel.TenantId;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/** Read side of the W7 structures (reference books): steward ambiguity queue (T31). */
public interface StructuresReadPort {

    List<ReferenceAmbiguityView> openAmbiguities(TenantId tenantId);

    record ReferenceAmbiguityView(
            UUID id,
            String referencingEntityType,
            UUID referencingMasterEntityId,
            String attributeName,
            UUID recordedMasterEntityId,
            UUID survivorMasterEntityId,
            String explanation,
            Instant createdAt
    ) {
    }
}
