package io.datapulse.application.service;

import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.SourceConfigReadPort;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;

/**
 * Read-only connector dry-run: opens the live source, applies the active mapping to the first
 * {@code maxRows} rows and returns the result WITHOUT writing anything. The same opener and mapper
 * as the ingestion worker guarantee the preview predicts the real load.
 */
@Service
public class ConnectorPreviewService {

    private final SourceConfigReadPort sources;
    private final ConnectorSourceOpener opener;
    private final ConnectorRecordMapper mapper;

    public ConnectorPreviewService(SourceConfigReadPort sources, ConnectorSourceOpener opener, ConnectorRecordMapper mapper) {
        this.sources = sources;
        this.opener = opener;
        this.mapper = mapper;
    }

    public Preview preview(TenantId tenant, UUID sourceSystemId, UUID sourceObjectId, int maxRows) {
        var system = sources.sourceSystem(tenant, sourceSystemId)
                .orElseThrow(() -> new ConnectorConfigurationException("source system not found: " + sourceSystemId));
        if (!"active".equals(system.status())) {
            throw new ConnectorConfigurationException("source is not active");
        }
        var connectionType = system.connectionType();
        if (!"jdbc-pull".equals(connectionType)
                && !"file-sftp".equals(connectionType)
                && !"file-s3".equals(connectionType)
                && !"file-smb".equals(connectionType)
                && !"rest-api".equals(connectionType)) {
            throw new ConnectorConfigurationException("source is not a supported connector type");
        }
        if (!(system.transportConfig() instanceof Map<?, ?> config)) {
            throw new ConnectorConfigurationException("transport config is missing for source " + system.code());
        }
        var object = sources.sourceObject(tenant, sourceObjectId)
                .filter(item -> item.sourceSystemId().equals(sourceSystemId))
                .orElseThrow(() -> new ConnectorConfigurationException("source object not found: " + sourceObjectId));
        var mapping = activeMapping(tenant, object.id());
        try (var result = opener.open(connectionType, config)) {
            var rows = new ArrayList<PreviewRow>();
            var truncated = false;
            while (result.next()) {
                if (rows.size() == maxRows) {
                    truncated = true;
                    break;
                }
                var mapped = mapper.map(mapping.mappings(), result.current().values());
                var error = mapped.error();
                rows.add(new PreviewRow(
                        result.current().values(),
                        mapped.externalId(),
                        error == null ? "ready" : "rejected",
                        error == null ? mapped.payload() : null,
                        error
                ));
            }
            return new Preview(List.copyOf(rows), truncated);
        } catch (ConnectorConfigurationException exception) {
            throw exception;
        } catch (Exception exception) {
            throw new ConnectorConfigurationException("connector preview failed: " + exception.getMessage(), exception);
        }
    }

    private ActiveMapping activeMapping(TenantId tenant, UUID sourceObjectId) {
        var mapping = sources.listMappings(tenant).stream()
                .filter(item -> item.sourceObjectId().equals(sourceObjectId) && item.activeVersionId() != null)
                .findFirst()
                .orElseThrow(() -> new ConnectorConfigurationException("no active mapping for source object " + sourceObjectId));
        var version = sources.mappingVersion(tenant, mapping.activeVersionId())
                .orElseThrow(() -> new ConnectorConfigurationException("active mapping version not found"));
        return new ActiveMapping(mapping.targetEntityType(), version.mappings());
    }

    public record Preview(List<PreviewRow> rows, boolean truncated) {
    }

    public record PreviewRow(Map<String, Object> values, String externalId, String status,
                             Map<String, Object> payload, String error) {
    }

    private record ActiveMapping(String targetEntityType, Object mappings) {
    }
}
