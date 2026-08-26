package io.datapulse.application.web;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.datapulse.application.service.DeliveryService;
import io.datapulse.kernel.TenantId;
import io.datapulse.persistence.api.DeliveryReadPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.net.URI;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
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

/**
 * Consumer Delivery HTTP surface (V0024). Three contours:
 *   - delivery-admin (SCOPE_mdm:delivery-admin): register consumers/subscriptions/projections;
 *     it grants NO publication or withdrawal authority.
 *   - publication (SCOPE_mdm:steward): withdraw a master from the public set — the same authority
 *     that publishes, which a delivery-admin token does not hold.
 *   - consume (SCOPE_mdm:consume): a registered consumer builds and reads ONLY its own snapshots.
 * The consumer identity is the verified JWT (iss, sub) pair; username/client_id/aud are not authority.
 * GET never creates a snapshot; only POST triggers a build.
 */
@RestController
@RequestMapping("/api/v1/delivery")
public class DeliveryController {

    private static final String ENTITY_TYPE = "^[a-z][a-z0-9-]{1,62}$";
    private static final String CHANNEL_TYPE = "^(jdbc-write|file-sftp|file-s3|file-smb)$";
    private static final String CHANNEL_FORMAT = "^(csv|ndjson|xlsx)$";
    // Canonical one-segment JSON Pointer = "/" + model id. Hyphen and internal camelCase allowed;
    // underscore, uppercase-first and nested pointers rejected identically in DB/HTTP/OpenAPI.
    private static final String FIELD_POINTER = "^/[a-z][a-zA-Z0-9-]{1,62}$";
    private static final String ACK_OUTCOME = "^(INSTALLED|FAILED)$";

    private final DeliveryService delivery;
    private final DeliveryReadPort reads;
    private final RequestContexts requestContexts;

    public DeliveryController(DeliveryService delivery, DeliveryReadPort reads, RequestContexts requestContexts) {
        this.delivery = delivery;
        this.reads = reads;
        this.requestContexts = requestContexts;
    }

    // ------------------------------------------------------------------ admin

    @GetMapping("/consumers")
    @PreAuthorize("hasAuthority('SCOPE_mdm:delivery-admin')")
    public List<ConsumerResponse> listConsumers(@AuthenticationPrincipal Jwt jwt) {
        var tenant = requestContexts.tenantOf(jwt);
        return reads.listConsumers(tenant).stream().map(DeliveryController::toConsumer).toList();
    }

    @PostMapping("/consumers")
    @PreAuthorize("hasAuthority('SCOPE_mdm:delivery-admin')")
    public ResponseEntity<AcceptedCommand> registerConsumer(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @Valid @RequestBody RegisterConsumerBody body
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = delivery.registerConsumer(context, idempotencyKey, body.iss(), body.sub(), body.azp(), body.displayName());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @PostMapping("/consumers/{consumerId}/rebind")
    @PreAuthorize("hasAuthority('SCOPE_mdm:delivery-admin')")
    public ResponseEntity<AcceptedCommand> rebindConsumer(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID consumerId,
            @Valid @RequestBody RebindConsumerBody body
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = delivery.rebindConsumer(context, idempotencyKey, consumerId, body.iss(), body.sub(), body.azp());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @PostMapping("/consumers/{consumerId}/subscriptions")
    @PreAuthorize("hasAuthority('SCOPE_mdm:delivery-admin')")
    public ResponseEntity<AcceptedCommand> registerSubscription(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID consumerId,
            @Valid @RequestBody RegisterSubscriptionBody body
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = delivery.registerSubscription(context, idempotencyKey, consumerId, body.entityType(),
                body.targetFreshnessSeconds(), body.fieldAllowlist());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    /** Recoverable tenant-scoped inventory for the human delivery-admin console. */
    @GetMapping("/admin/subscriptions")
    @PreAuthorize("hasAuthority('SCOPE_mdm:delivery-admin')")
    public List<AdminSubscriptionResponse> listAdminSubscriptions(@AuthenticationPrincipal Jwt jwt) {
        var tenant = requestContexts.tenantOf(jwt);
        return reads.listAdminSubscriptions(tenant).stream().map(DeliveryController::toAdminSubscription).toList();
    }

    @PostMapping("/subscriptions/{subscriptionId}/projection")
    @PreAuthorize("hasAuthority('SCOPE_mdm:delivery-admin')")
    public ResponseEntity<AcceptedCommand> setProjection(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID subscriptionId,
            @Valid @RequestBody SetProjectionBody body
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = delivery.setProjection(context, idempotencyKey, subscriptionId, body.fieldAllowlist(), body.contractRevision());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @PostMapping("/subscriptions/{subscriptionId}/channel")
    @PreAuthorize("hasAuthority('SCOPE_mdm:delivery-admin')")
    public ResponseEntity<AcceptedCommand> saveChannel(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID subscriptionId,
            @Valid @RequestBody SaveChannelBody body
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = delivery.saveChannel(context, idempotencyKey, subscriptionId,
                body.channelType(), body.transportConfig(), body.format(), body.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    @GetMapping("/subscriptions/{subscriptionId}/channel")
    @PreAuthorize("hasAnyAuthority('SCOPE_mdm:delivery-admin', 'SCOPE_mdm:consume')")
    public ChannelResponse subscriptionChannel(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID subscriptionId) {
        var tenant = requestContexts.tenantOf(jwt);
        if (!requestContexts.hasScope(jwt, "mdm:delivery-admin")) {
            var consumerId = resolveConsumer(jwt, tenant);
            reads.subscriptionForConsumer(tenant, consumerId, subscriptionId)
                    .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Subscription not found for this consumer"));
        }
        var channel = reads.deliveryChannel(tenant, subscriptionId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "No delivery channel for this subscription"));
        return toChannel(channel, reads.pushAttempts(tenant, subscriptionId, 10));
    }

    @PostMapping("/subscriptions/{subscriptionId}/push")
    @PreAuthorize("hasAuthority('SCOPE_mdm:delivery-admin')")
    public ResponseEntity<AcceptedCommand> enqueuePush(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID subscriptionId,
            @Valid @RequestBody ReasonBody body
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = delivery.enqueuePush(context, idempotencyKey, subscriptionId, body.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    // ------------------------------------------------------------ publication

    // Record one qualifying approval for a withdrawal. The DB enforces model-versioned
    // policy + SoD quorum; delivery-admin/consumer tokens lack mdm:steward and cannot reach here.
    @PostMapping("/masters/{masterEntityId}/withdrawal-approvals")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> approveWithdrawal(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID masterEntityId,
            @Valid @RequestBody WithdrawalApprovalBody body
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = delivery.approveWithdrawal(context, idempotencyKey, masterEntityId, body.approverRole(), body.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    // Execute the withdrawal; the DB rejects it unless a qualifying quorum already exists.
    @PostMapping("/masters/{masterEntityId}/withdraw")
    @PreAuthorize("hasAuthority('SCOPE_mdm:steward')")
    public ResponseEntity<AcceptedCommand> withdrawMaster(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID masterEntityId,
            @Valid @RequestBody ReasonBody body
    ) {
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = delivery.executeWithdrawal(context, idempotencyKey, masterEntityId, body.reason());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    // --------------------------------------------------------------- consume

    @GetMapping("/subscriptions")
    @PreAuthorize("hasAuthority('SCOPE_mdm:consume')")
    public List<SubscriptionResponse> mySubscriptions(@AuthenticationPrincipal Jwt jwt) {
        var tenant = requestContexts.tenantOf(jwt);
        var consumerId = resolveConsumer(jwt, tenant);
        return reads.subscriptionsForConsumer(tenant, consumerId).stream().map(DeliveryController::toSubscription).toList();
    }

    @PostMapping("/subscriptions/{subscriptionId}/snapshots")
    @PreAuthorize("hasAuthority('SCOPE_mdm:consume')")
    public ResponseEntity<AcceptedCommand> buildSnapshot(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID subscriptionId,
            @RequestBody(required = false) Map<String, Object> body
    ) {
        // Snapshot framing (part count, part size) is server-owned. The request body carries no
        // parameters; any property (notably a caller-supplied page size) is rejected so the caller
        // can never influence framing. A typed empty record cannot enforce this because Spring Boot
        // disables FAIL_ON_UNKNOWN_PROPERTIES globally, so unknown fields would be silently dropped.
        if (body != null && !body.isEmpty()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                    "Snapshot framing is server-owned; the request body accepts no parameters");
        }
        var tenant = requestContexts.tenantOf(jwt);
        var consumerId = resolveConsumer(jwt, tenant);
        reads.subscriptionForConsumer(tenant, consumerId, subscriptionId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Subscription not found for this consumer"));
        var context = requestContexts.commandContext(jwt, correlationId);
        var snapshotId = delivery.buildSnapshot(context, idempotencyKey, consumerId, subscriptionId);
        return ResponseEntity.accepted()
                .location(URI.create("/api/v1/delivery/snapshots/" + snapshotId))
                .body(new AcceptedCommand(snapshotId, "accepted"));
    }

    @GetMapping("/subscriptions/{subscriptionId}/snapshots/current")
    @PreAuthorize("hasAuthority('SCOPE_mdm:consume')")
    public SnapshotManifest currentSnapshot(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID subscriptionId) {
        var tenant = requestContexts.tenantOf(jwt);
        var consumerId = resolveConsumer(jwt, tenant);
        var view = reads.currentSnapshot(tenant, consumerId, subscriptionId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "No ready snapshot for this subscription"));
        return manifest(tenant, consumerId, view);
    }

    @GetMapping("/snapshots/{snapshotId}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:consume')")
    public SnapshotManifest getSnapshot(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID snapshotId) {
        var tenant = requestContexts.tenantOf(jwt);
        var consumerId = resolveConsumer(jwt, tenant);
        var view = reads.snapshot(tenant, consumerId, snapshotId);
        if (view.isPresent()) {
            return manifest(tenant, consumerId, view.get());
        }
        // A snapshot whose payload has been reclaimed (retention GC) answers its OWN consumer
        // 410 Gone, inviting a re-resolve of current. The reclaimed check uses the SAME
        // ownership predicate, so a foreign tenant/consumer still gets the 404 below (no
        // existence leak). current never returns a RECLAIMED snapshot, so this path is only
        // reachable by asking for a specific reclaimed id.
        if (reads.isReclaimedForConsumer(tenant, consumerId, snapshotId)) {
            throw new ResponseStatusException(HttpStatus.GONE,
                    "Snapshot payload has been reclaimed; re-resolve the current snapshot for this subscription");
        }
        throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Snapshot not found");
    }

    @GetMapping("/snapshots/{snapshotId}/parts/{partNumber}")
    @PreAuthorize("hasAuthority('SCOPE_mdm:consume')")
    public ResponseEntity<byte[]> downloadPart(
            @AuthenticationPrincipal Jwt jwt,
            @PathVariable UUID snapshotId,
            @PathVariable int partNumber
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var consumerId = resolveConsumer(jwt, tenant);
        var part = reads.partBytes(tenant, consumerId, snapshotId, partNumber)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Part not found"));
        return ResponseEntity.ok()
                .header("X-Content-SHA256", part.sha256())
                .contentType(MediaType.parseMediaType(part.mediaType()))
                .body(part.content());
    }

    // Consumer-reported install outcome for one immutable snapshot. INSTALLED must be sent only
    // after the consumer's own local atomic replace has committed; FAILED reports an install error.
    // Authority is the SAME verified (iss, sub) identity as every other consume-contour endpoint:
    // resolveConsumer maps the token to the caller's CANONICAL consumer id (rejecting an
    // unregistered/inactive caller — which covers a delivery-admin token, denied a step earlier at
    // the SCOPE layer — with 403). That canonical id is threaded to the DB as the authorization
    // principal, so the ack is authorized by the EXACT (iss+sub-resolved) consumer, not by sub
    // alone; cross-tenant/cross-consumer ownership of the snapshot is decided by the database
    // (42501 -> 403), never by a pre-check that would leak a 404 for an authority violation.
    @PostMapping("/snapshots/{snapshotId}/ack")
    @PreAuthorize("hasAuthority('SCOPE_mdm:consume')")
    public ResponseEntity<AcceptedCommand> acknowledgeSnapshot(
            @AuthenticationPrincipal Jwt jwt,
            @RequestHeader("Idempotency-Key") UUID idempotencyKey,
            @RequestHeader("X-Correlation-Id") UUID correlationId,
            @PathVariable UUID snapshotId,
            @Valid @RequestBody AcknowledgeSnapshotBody body
    ) {
        var tenant = requestContexts.tenantOf(jwt);
        var consumerId = resolveConsumer(jwt, tenant);
        var context = requestContexts.commandContext(jwt, correlationId);
        var id = delivery.acknowledgeSnapshot(context, idempotencyKey, consumerId, snapshotId, body.outcome(), body.errorCode(), body.errorMessage());
        return ResponseEntity.accepted().body(new AcceptedCommand(id, "accepted"));
    }

    // Delivery health for one subscription: last acknowledgement, installed-snapshot freshness/age
    // and last error. The tenant-bound delivery-admin may read ANY subscription's status; a plain
    // consumer may read only its own (same ownership check as every other consume-contour read).
    // Side-effect-free.
    @GetMapping("/subscriptions/{subscriptionId}/status")
    @PreAuthorize("hasAnyAuthority('SCOPE_mdm:delivery-admin', 'SCOPE_mdm:consume')")
    public DeliveryStatusResponse subscriptionStatus(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID subscriptionId) {
        var tenant = requestContexts.tenantOf(jwt);
        if (!requestContexts.hasScope(jwt, "mdm:delivery-admin")) {
            var consumerId = resolveConsumer(jwt, tenant);
            reads.subscriptionForConsumer(tenant, consumerId, subscriptionId)
                    .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Subscription not found for this consumer"));
        }
        var status = reads.deliveryStatus(tenant, subscriptionId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Subscription not found"));
        return toStatus(status);
    }

    // Masters whose true latest publication decision is an unauthorized/legacy WITHDRAW (absent
    // from delivery; V0026 mdm_api.list_delivery_quarantine). Tenant-bound delivery-admin only —
    // mdm:consume alone gets no admin inventory. Side-effect-free.
    @GetMapping("/quarantine")
    @PreAuthorize("hasAuthority('SCOPE_mdm:delivery-admin')")
    public List<QuarantineEntryResponse> quarantine(@AuthenticationPrincipal Jwt jwt) {
        var tenant = requestContexts.tenantOf(jwt);
        return reads.listQuarantine(tenant, jwt.getSubject()).stream().map(DeliveryController::toQuarantineEntry).toList();
    }

    // --------------------------------------------------------------- helpers

    private UUID resolveConsumer(Jwt jwt, TenantId tenant) {
        var iss = jwt.getIssuer() != null ? jwt.getIssuer().toString() : jwt.getClaimAsString("iss");
        var sub = jwt.getSubject();
        if (iss == null || iss.isBlank() || sub == null || sub.isBlank()) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Token is missing issuer or subject");
        }
        return reads.consumerByIdentity(tenant, iss, sub)
                .filter(DeliveryReadPort.ConsumerView::active)
                .map(DeliveryReadPort.ConsumerView::consumerId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.FORBIDDEN, "Caller is not a registered active consumer"));
    }

    private SnapshotManifest manifest(TenantId tenant, UUID consumerId, DeliveryReadPort.SnapshotView view) {
        var parts = reads.parts(tenant, consumerId, view.snapshotId()).stream()
                .map(p -> new PartInfo(p.partNumber(), p.itemCount(), p.byteCount(), p.sha256()))
                .toList();
        return new SnapshotManifest(view.snapshotId(), view.subscriptionId(), view.state(), view.generation(),
                view.cutAt(), view.itemCount(), view.partCount(), view.byteCount(), view.streamSha256(),
                view.projectionRevision(), view.contractRevision(), view.entityType(), view.mediaType(),
                view.finalizedAt(), view.retainedAtLeastUntil(), parts);
    }

    private static ConsumerResponse toConsumer(DeliveryReadPort.ConsumerView v) {
        return new ConsumerResponse(v.consumerId(), v.iss(), v.sub(), v.displayName(), v.active());
    }

    private static SubscriptionResponse toSubscription(DeliveryReadPort.SubscriptionView v) {
        return new SubscriptionResponse(v.subscriptionId(), v.consumerId(), v.entityType(), v.active(),
                v.targetFreshnessSeconds(), v.projectionRevision(), v.contractRevision());
    }

    private static AdminSubscriptionResponse toAdminSubscription(DeliveryReadPort.AdminSubscriptionView v) {
        return new AdminSubscriptionResponse(v.subscriptionId(), v.consumerId(), v.entityType(), v.active(),
                v.targetFreshnessSeconds(), v.projectionRevision(), v.contractRevision(), v.projectionState(), v.fieldAllowlist());
    }

    private static DeliveryStatusResponse toStatus(DeliveryReadPort.DeliveryStatusView v) {
        return new DeliveryStatusResponse(v.subscriptionId(), v.consumerId(), v.entityType(), v.targetFreshnessSeconds(), v.state(),
                v.lastInstalledSnapshotId(), v.lastInstalledGeneration(), v.lastInstalledAt(),
                v.snapshotFinalizedAt(), v.ageSeconds(), v.lastAckAt(),
                v.lastErrorCode(), v.lastErrorMessage(), v.lastErrorGeneration(), v.lastErrorAt());
    }

    private static ChannelResponse toChannel(DeliveryReadPort.ChannelView channel,
                                             List<DeliveryReadPort.PushAttemptView> attempts) {
        return new ChannelResponse(
                channel.channelId(),
                channel.channelType(),
                channel.transportConfig(),
                channel.format(),
                channel.active(),
                channel.lastGeneration(),
                channel.lastStatus(),
                channel.lastErrorCode(),
                channel.lastErrorMessage(),
                channel.lastPushedAt(),
                attempts.stream()
                        .map(attempt -> new PushAttemptResponse(
                                attempt.attemptId(), attempt.snapshotId(), attempt.generation(),
                                attempt.status(), attempt.errorCode(), attempt.errorMessage(),
                                attempt.bytesWritten(), attempt.pushedAt()))
                        .toList()
        );
    }

    private static QuarantineEntryResponse toQuarantineEntry(DeliveryReadPort.QuarantineEntryView v) {
        return new QuarantineEntryResponse(v.masterEntityId(), v.publicationDecisionId(), v.decidedBy(), v.decidedAt());
    }

    // ---------------------------------------------------------------- bodies

    public record RegisterConsumerBody(
            @NotBlank @Size(max = 512) String iss,
            @NotBlank @Size(max = 255) String sub,
            @Size(max = 255) String azp,
            @NotBlank @Size(min = 1, max = 255) String displayName
    ) {
    }

    public record RebindConsumerBody(
            @NotBlank @Size(max = 512) String iss,
            @NotBlank @Size(max = 255) String sub,
            @Size(max = 255) String azp
    ) {
    }

    public record RegisterSubscriptionBody(
            @NotBlank @Pattern(regexp = ENTITY_TYPE) String entityType,
            @Min(1) Integer targetFreshnessSeconds,
            @NotNull List<@NotBlank @Pattern(regexp = FIELD_POINTER) @Size(max = 64) String> fieldAllowlist
    ) {
    }

    public record SetProjectionBody(
            @NotNull List<@NotBlank @Pattern(regexp = FIELD_POINTER) @Size(max = 64) String> fieldAllowlist,
            @Min(1) Integer contractRevision
    ) {
    }

    public record SaveChannelBody(
            @NotBlank @Pattern(regexp = CHANNEL_TYPE) String channelType,
            @NotNull Map<String, Object> transportConfig,
            @Pattern(regexp = CHANNEL_FORMAT) String format,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record ReasonBody(@NotBlank @Size(min = 3, max = 2000) String reason) {
    }

    public record WithdrawalApprovalBody(
            @NotBlank @Size(max = 128) String approverRole,
            @NotBlank @Size(min = 3, max = 2000) String reason
    ) {
    }

    public record AcknowledgeSnapshotBody(
            @NotBlank @Pattern(regexp = ACK_OUTCOME) String outcome,
            @Size(min = 1, max = 128) String errorCode,
            @Size(max = 2000) String errorMessage
    ) {
    }

    // -------------------------------------------------------------- responses

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ConsumerResponse(UUID consumerId, String iss, String sub, String displayName, boolean active) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SubscriptionResponse(
            UUID subscriptionId, UUID consumerId, String entityType, boolean active,
            int targetFreshnessSeconds, int projectionRevision, int contractRevision
    ) {
    }

    public record AdminSubscriptionResponse(
            UUID subscriptionId, UUID consumerId, String entityType, boolean active,
            int targetFreshnessSeconds, Integer projectionRevision, Integer contractRevision, String projectionState,
            List<String> fieldAllowlist
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PartInfo(int partNumber, int itemCount, long byteCount, String sha256) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record SnapshotManifest(
            UUID snapshotId, UUID subscriptionId, String state, long generation, Instant cutAt,
            long itemCount, int partCount, long byteCount, String streamSha256,
            int projectionRevision, int contractRevision, String entityType, String mediaType,
            Instant finalizedAt, Instant retainedAtLeastUntil, List<PartInfo> parts
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record DeliveryStatusResponse(
            UUID subscriptionId, UUID consumerId, String entityType, int targetFreshnessSeconds, String state,
            UUID lastInstalledSnapshotId, Long lastInstalledGeneration, Instant lastInstalledAt,
            Instant snapshotFinalizedAt, Long ageSeconds, Instant lastAckAt,
            String lastErrorCode, String lastErrorMessage, Long lastErrorGeneration, Instant lastErrorAt
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record QuarantineEntryResponse(UUID masterEntityId, UUID publicationDecisionId, String decidedBy, Instant decidedAt) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ChannelResponse(
            UUID channelId,
            String channelType,
            Map<String, Object> transportConfig,
            String format,
            boolean active,
            Long lastGeneration,
            String lastStatus,
            String lastErrorCode,
            String lastErrorMessage,
            Instant lastPushedAt,
            List<PushAttemptResponse> lastAttempts
    ) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record PushAttemptResponse(
            UUID attemptId,
            UUID snapshotId,
            long generation,
            String status,
            String errorCode,
            String errorMessage,
            Long bytesWritten,
            Instant pushedAt
    ) {
    }
}
