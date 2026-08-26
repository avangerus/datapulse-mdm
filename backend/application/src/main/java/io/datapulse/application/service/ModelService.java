package io.datapulse.application.service;

import io.datapulse.controlplane.api.EntityModel;
import io.datapulse.controlplane.api.TagDerivedDefaults;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.ModelReadPort;
import java.util.Optional;
import org.springframework.stereotype.Service;

@Service
public class ModelService {

    private final ModelReadPort models;

    public ModelService(ModelReadPort models) {
        this.models = models;
    }

    public Optional<EntityModel> publishedModel(TenantId tenantId, String entityType) {
        return models.latestPublished(tenantId, entityType)
                .map(version -> TagDerivedDefaults.augment(EntityModel.parse(version.definition())));
    }
}
