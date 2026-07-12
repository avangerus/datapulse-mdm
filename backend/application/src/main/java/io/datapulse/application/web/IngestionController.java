package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.CommandGateway;
import io.datapulse.application.service.IngestionService;
import io.datapulse.persistence.api.IngestionReadPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.http.HttpStatus;

@RestController
@RequestMapping("/api/v1")
public class IngestionController {

    private static final String IDENTIFIER_PATTERN = "^[a-z][a-z0-9-]{1,62}$";
    private static final String CHECKSUM_PATTERN = "^[a-f0-9]{64}$";

    private final IngestionService ingestion;
    private final CommandGateway gateway;
    private final IngestionReadPort batches;
    private final RequestContexts requestContexts;

    public IngestionController(IngestionService ingestion, CommandGateway gateway, IngestionReadPort batches, RequestContexts requestContexts) {
        this.ingestion = ingestion;
        this.gateway = gateway;
        this.batches = batches;
        this.requestContexts = requestContexts;
    }

    @PostMapping("/source-records")
    @PreAuthorize("hasAuthority('SCOPE_mdm:ingest')")
    public ResponseEntity<AcceptedCommand> appendSourceRecord(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @Valid @RequestBody AppendSourceRecordRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var commandId = ingestion.appendSourceRecord(
                context,
                idempotencyKey,
                null,
                request.sourceSystem(),
                request.sourceEntityType(),
                request.externalId(),
                request.schemaVersion(),
                request.payload(),
                request.checksum()
        );
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/source-records/bulk")
    @PreAuthorize("hasAuthority('SCOPE_mdm:ingest')")
    public ResponseEntity<AcceptedCommand> appendSourceRecordsBulk(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @Valid @RequestBody AppendSourceRecordsBulkRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var records = request.records();
        for (var index = 0; index < records.size(); index++) {
            var record = records.get(index);
            try {
                var recordKey = UUID.nameUUIDFromBytes((idempotencyKey + "|" + index).getBytes(StandardCharsets.UTF_8));
                ingestion.appendSourceRecord(
                        context,
                        recordKey,
                        request.batchId(),
                        record.sourceSystem(),
                        record.sourceEntityType(),
                        record.externalId(),
                        record.schemaVersion(),
                        record.payload(),
                        record.checksum()
                );
            } catch (IllegalArgumentException exception) {
                var rejectKey = UUID.nameUUIDFromBytes((idempotencyKey + "|reject|" + index).getBytes(StandardCharsets.UTF_8));
                ingestion.rejectSourceRecord(
                        context,
                        rejectKey,
                        request.batchId(),
                        record.sourceSystem(),
                        record.sourceEntityType(),
                        record.externalId(),
                        "invalid-record",
                        exception.getMessage()
                );
            }
        }
        return ResponseEntity.accepted().body(new AcceptedCommand(idempotencyKey, "accepted"));
    }

    @PostMapping("/ingestion-batches")
    @PreAuthorize("hasAuthority('SCOPE_mdm:ingest')")
    public ResponseEntity<AcceptedCommand> createIngestionBatch(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @Valid @RequestBody CreateIngestionBatchRequest request
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var reason = "ingestion batch registration";
        var payload = new HashMap<String, Object>();
        payload.put("sourceSystem", request.sourceSystem());
        if (request.expectedRecordCount() != null) {
            payload.put("expectedCount", request.expectedRecordCount());
        }
        payload.put("reason", reason);
        var commandId = gateway.execute(new CommandGateway.Command(
                context,
                "register-ingestion-batch",
                "ingestion-batch",
                UUID.randomUUID(),
                "ingestion.batch-registered.v1",
                idempotencyKey,
                0,
                reason,
                payload
        ));
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @PostMapping("/ingestion-batches/{batchId}/close")
    @PreAuthorize("hasAuthority('SCOPE_mdm:ingest')")
    public ResponseEntity<AcceptedCommand> closeIngestionBatch(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID batchId,
            @Valid @RequestBody CloseIngestionBatchRequest request
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        // Accepted is server-authoritative (counted from persisted source-record versions); rejected is
        // whatever of the submitted total did not land, so the closed batch's totals are consistent.
        var accepted = batches.acceptedRecordCount(tenant, batchId);
        var submitted = request.submittedCount();
        var rejected = Math.max(0, submitted - accepted);
        var context = requestContexts.commandContext(jwt, correlationId);
        var reason = "ingestion batch close";
        var payload = new HashMap<String, Object>();
        payload.put("batchId", batchId);
        payload.put("submittedCount", submitted);
        payload.put("acceptedCount", accepted);
        payload.put("rejectedCount", rejected);
        payload.put("status", "closed");
        payload.put("reason", reason);
        var commandId = gateway.execute(new CommandGateway.Command(
                context, "close-ingestion-batch", "ingestion-batch", batchId,
                "ingestion.batch-closed.v1", idempotencyKey, 0, reason, payload));
        return ResponseEntity.accepted().body(new AcceptedCommand(commandId, "accepted"));
    }

    @GetMapping("/ingestion-batches/{batchId}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:read')")
    public IngestionBatchResponse getIngestionBatch(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID batchId) {
        var tenant = requestContexts.tenantOf(jwt);
        var view = batches.batch(tenant, batchId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Ingestion batch not found: " + batchId));
        return new IngestionBatchResponse(
                view.batchId(),
                view.sourceSystem(),
                view.status(),
                view.submittedCount(),
                view.acceptedCount(),
                view.rejectedCount(),
                view.createdAt().toString(),
                view.closedAt() == null ? null : view.closedAt().toString()
        );
    }

    public record AppendSourceRecordRequest(
            @NotBlank @Pattern(regexp = IDENTIFIER_PATTERN) String sourceSystem,
            @NotBlank @Pattern(regexp = IDENTIFIER_PATTERN) String sourceEntityType,
            @NotBlank @Size(min = 1, max = 255) String externalId,
            @Min(1) long schemaVersion,
            @NotNull Map<String, Object> payload,
            @NotBlank @Pattern(regexp = CHECKSUM_PATTERN) String checksum
    ) {
    }

    public record AppendSourceRecordsBulkRequest(
            UUID batchId,
            @NotEmpty @Size(min = 1, max = 500) List<@Valid AppendSourceRecordRequest> records
    ) {
    }

    public record CreateIngestionBatchRequest(
            @NotBlank @Pattern(regexp = IDENTIFIER_PATTERN) String sourceSystem,
            @Min(0) Long expectedRecordCount
    ) {
    }

    public record CloseIngestionBatchRequest(@Min(0) long submittedCount) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record IngestionBatchResponse(
            UUID batchId,
            String sourceSystem,
            String status,
            long submittedCount,
            long acceptedCount,
            long rejectedCount,
            String createdAt,
            String closedAt
    ) {
    }
}
