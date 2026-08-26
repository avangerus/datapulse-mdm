package io.datapulse.application.service;

import io.datapulse.connectors.api.PullResult;
import io.datapulse.kernel.CommandContext;
import io.datapulse.kernel.TenantId;
import io.datapulse.controlplane.api.ModelValidation;
import io.datapulse.persistence.api.SourceConfigReadPort;
import io.datapulse.sourcedata.api.ColumnProfiler;
import io.datapulse.sourcedata.api.ColumnProfiler.ColumnProfile;
import io.datapulse.sourcedata.api.ColumnProfiler.ProfileSet;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.stereotype.Service;

/**
 * W2′ profiling contour: builds a one-pass column profile from a live source sample, stores it as
 * a versioned artifact, compares it with the previous reference profile (drift), and drafts a
 * suggested datapulse.io/v2 model from the profile. Raw sample values are never persisted unless
 * the caller explicitly opts in.
 */
@Service
public class ConnectorProfilingService {

    private final SourceConfigReadPort sources;
    private final ConnectorSourceOpener opener;
    private final CommandGateway gateway;

    public ConnectorProfilingService(SourceConfigReadPort sources, ConnectorSourceOpener opener, CommandGateway gateway) {
        this.sources = sources;
        this.opener = opener;
        this.gateway = gateway;
    }

    public ProfileResult profile(TenantId tenant, UUID sourceSystemId, UUID sourceObjectId,
                                 int maxRows, boolean includeRawSamples, CommandContext context,
                                 UUID idempotencyKey, String reason) {
        var system = sources.sourceSystem(tenant, sourceSystemId)
                .orElseThrow(() -> new ConnectorConfigurationException("source system not found: " + sourceSystemId));
        if (!"active".equals(system.status())) {
            throw new ConnectorConfigurationException("source is not active");
        }
        if (!(system.transportConfig() instanceof Map<?, ?> config)) {
            throw new ConnectorConfigurationException("transport config is missing for source " + system.code());
        }
        var object = sources.sourceObject(tenant, sourceObjectId)
                .filter(item -> item.sourceSystemId().equals(sourceSystemId))
                .orElseThrow(() -> new ConnectorConfigurationException("source object not found: " + sourceObjectId));
        ProfileSet fresh;
        try (var result = opener.open(system.connectionType(), config)) {
            // Onboarding must never walk an entire large source: the sample is bounded by
            // maxRows and scanning stops after a proportional cap (first N + reservoir).
            var maxScan = Math.max(1000L, maxRows * 10L);
            fresh = ColumnProfiler.profile(new PullResultIterable(result), maxRows, maxScan, includeRawSamples);
        } catch (ConnectorConfigurationException exception) {
            throw exception;
        } catch (Exception exception) {
            throw new ConnectorConfigurationException("connector profiling failed: " + exception.getMessage(), exception);
        }
        var previous = sources.latestProfile(tenant, object.id())
                .map(view -> ColumnProfiler.fromJson(view.profile()))
                .orElse(null);
        var drift = ColumnProfiler.drift(fresh, previous);
        var payload = new LinkedHashMap<String, Object>();
        payload.put("sourceObjectId", object.id());
        payload.put("profile", ColumnProfiler.toJson(fresh));
        payload.put("drift", drift);
        payload.put("reason", reason);
        var id = gateway.execute(new CommandGateway.Command(
                context,
                "save-connector-profile",
                "source-object",
                object.id(),
                "connector.profile.saved.v1",
                idempotencyKey,
                0,
                reason,
                payload
        ));
        return new ProfileResult(id, ColumnProfiler.toJson(fresh), drift, fresh.rowsScanned(), fresh.sampleTruncated());
    }

    public Map<String, Object> suggestModel(TenantId tenant, UUID sourceObjectId) {
        var profile = sources.latestProfile(tenant, sourceObjectId)
                .orElseThrow(() -> new ConnectorConfigurationException("no profile for source object " + sourceObjectId));
        var object = sources.sourceObject(tenant, sourceObjectId)
                .orElseThrow(() -> new ConnectorConfigurationException("source object not found: " + sourceObjectId));
        var columns = ColumnProfiler.fromJson(profile.profile()).columns().stream()
                .sorted(Comparator.comparing(ColumnProfile::column))
                .toList();
        if (columns.isEmpty()) {
            throw new ConnectorConfigurationException("profile has no columns to suggest a model from");
        }
        var attributes = new ArrayList<Map<String, Object>>();
        String keyColumn = null;
        for (var column : columns) {
            var attribute = new LinkedHashMap<String, Object>();
            attribute.put("name", column.column());
            attribute.put("type", "unknown".equals(column.classCandidate()) ? "text" : column.classCandidate());
            attribute.put("required", column.keyCandidate() || column.nonNullRatio() >= 0.98);
            attribute.put("classification", "internal");
            if (!column.tagCandidates().isEmpty()) {
                attribute.put("semanticTags", column.tagCandidates());
            }
            attributes.add(attribute);
            if (keyColumn == null && column.keyCandidate()) {
                keyColumn = column.column();
            }
        }
        if (keyColumn == null && !columns.isEmpty()) {
            keyColumn = columns.getFirst().column();
        }
        var survivorship = new LinkedHashMap<String, Object>();
        for (var column : columns) {
            survivorship.put(column.column(), Map.of(
                    "id", column.column() + "Recent",
                    "version", 1,
                    "kind", "mostRecent"));
        }
        var definition = new LinkedHashMap<String, Object>();
        definition.put("apiVersion", "datapulse.io/v2");
        definition.put("domain", "suggested");
        definition.put("entityType", object.code());
        definition.put("version", 1);
        definition.put("attributes", attributes);
        definition.put("matching", Map.of(
                "blockingKeys", List.of(List.of(keyColumn)),
                "features", List.of(),
                "maxClusterSize", 10,
                "decision", Map.of("autoMatchAt", 100, "reviewAt", 65, "conflictFeatures", List.of())));
        definition.put("survivorship", survivorship);
        definition.put("quality", List.of());
        definition.put("approvalPolicies", Map.of(
                "supplierPublication", Map.of("requiredRoles", List.of("data_steward"), "minApprovals", 1)));
        definition.put("lifecycle", Map.of(
                "initialState", "draft",
                "states", List.of("draft", "published"),
                "transitions", List.of(Map.of(
                        "event", "publish",
                        "from", "draft",
                        "to", "published",
                        "guards", List.of("noCriticalIssues", "reasonRequired", "validationPassed"),
                        "approvalPolicy", "supplierPublication"))));
        var issues = ModelValidation.validate(definition);
        if (!issues.isEmpty()) {
            throw new ConnectorConfigurationException("suggested model is invalid: "
                    + issues.getFirst().path() + " " + issues.getFirst().message());
        }
        return definition;
    }

    public record ProfileResult(UUID profileId, Map<String, Object> profile, List<String> drift,
                                long rowsScanned, boolean sampleTruncated) {
    }

    private static final class PullResultIterable implements Iterable<Map<String, Object>> {
        private final PullResult result;

        private PullResultIterable(PullResult result) {
            this.result = result;
        }

        @Override
        public Iterator<Map<String, Object>> iterator() {
            return new Iterator<>() {
                private boolean hasNext;
                private boolean advanced;

                private boolean advance() {
                    if (!advanced) {
                        try {
                            hasNext = result.next();
                        } catch (io.datapulse.connectors.api.PullException exception) {
                            throw new RuntimeException("connector profiling read failed: " + exception.getMessage(), exception);
                        }
                        advanced = true;
                    }
                    return hasNext;
                }

                @Override
                public boolean hasNext() {
                    return advance();
                }

                @Override
                public Map<String, Object> next() {
                    if (!advance()) throw new java.util.NoSuchElementException();
                    advanced = false;
                    return result.current().values();
                }
            };
        }
    }
}
