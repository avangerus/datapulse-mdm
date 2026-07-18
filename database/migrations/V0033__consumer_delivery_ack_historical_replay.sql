-- =====================================================================
-- V0033 — Consumer Delivery V1: historical idempotent-replay correction (P3-I3-S3a-C3)
-- =====================================================================
-- Append-only over V0001..V0032 (no prior migration is edited byte-for-byte).
-- Corrects ONE independently-reproduced defect family in the V0032 ack surface,
-- WITHOUT weakening any frozen invariant and WITHOUT a new table/column/RLS
-- obligation. Only mdm_api.record_delivery_ack is re-created (CREATE OR REPLACE);
-- its body is byte-for-byte as V0032 except the single historical-replay block
-- described below, and its least-privilege grant is re-asserted (idempotent).
--
--   V0032 BROKE COMMITTED IDEMPOTENT REPLAY. The V0032 deliverability visibility
--   gate (an ack is permitted only for a snapshot whose projection carries
--   validation evidence) is evaluated BEFORE begin_idempotent. That is correct
--   for a FIRST-TIME acknowledgement, but it also re-judges a command that
--   ALREADY completed and left an immutable command_receipt. On V0031 an
--   exact-owned legacy (hidden) READY/RECLAIMED ack could succeed and record a
--   receipt; after V0032 the EXACT retry (same tenant, actor, consumer, snapshot,
--   outcome, idempotency key and request hash) is rejected 22023 (-> HTTP 422)
--   because the now-stricter deliverability policy runs first. A committed
--   command must remain replayable to its original result — idempotency is a
--   property of the command's identity, not of a later-tightened delivery policy.
--
--   FIX. After the authority checks (tenant / (iss,sub) / consumer binding —
--   which keep their absolute priority so a cross-tenant/cross-consumer/
--   cross-issuer caller is still 42501 even when it knows another party's key)
--   and BEFORE the deliverability visibility gate, record_delivery_ack now
--   consults the IMMUTABLE command_receipt for this (tenant, idempotency key):
--
--     * a completed receipt for command_type 'record-delivery-ack' whose request
--       hash EQUALS this call's hash -> RETURN the original result id. This is a
--       pure REPLAY of the historical response: it applies NO deliverability
--       policy and writes NO new ack/audit/outbox/receipt row (the receipt is
--       already there and immutable), so an exact retry of a historically
--       completed command converges even if the snapshot is now considered
--       undeliverable. It does not make an unsafe legacy ack visible in
--       DeliveryStatus — the read side (JdbcDeliveryReadPort) independently
--       excludes any ack whose snapshot lacks a validated projection — and it
--       does not change the deliverability snapshot in any way.
--     * a completed receipt whose command_type/request hash DIFFERS -> the same
--       22023->no, 23505 (-> HTTP 409) begin_idempotent raises for a reused key
--       with a different request. A reused key with a different snapshot/outcome/
--       body therefore still conflicts exactly (409), never silently replays.
--
--   When NO completed receipt exists the call is a genuine FIRST-TIME command and
--   the full V0032 path is taken unchanged: the deliverability gate rejects a
--   hidden/quarantined snapshot with ZERO side effects, then the SNAP lock, the
--   under-lock state re-check, begin_idempotent (IDEM) and the ack/audit/outbox
--   inserts run exactly as before. The command_receipt pre-read takes NO advisory
--   lock, so the global lock order SNAP < IDEM < GOLD is preserved and no IDEM->SNAP
--   edge is introduced; command_receipt is immutable (V0001 trigger), so a
--   lock-free read of a committed receipt is stable, and a concurrent first-time
--   command that has not yet committed its receipt is simply not seen here and is
--   resolved by begin_idempotent's own under-IDEM-lock receipt check below.
--
-- No schema/data/RLS/least-privilege change; checksum/canonicalisation stays an
-- application concern.
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- Deliverability-gated acknowledgement WITH historical idempotent replay.
-- IDENTICAL to V0032 section 2 except the new "HISTORICAL IDEMPOTENT REPLAY"
-- block, which sits AFTER authority and BEFORE the deliverability visibility
-- gate. Everything else — argument validation, identity/authority resolution,
-- deliverability gate, SNAP serialisation, under-lock state re-check,
-- begin_idempotent/finish_idempotent and the ack/audit/outbox inserts — is
-- preserved verbatim from V0032.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.record_delivery_ack(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_consumer_id uuid, p_snapshot_id uuid, p_outcome text, p_error_code text, p_error_message text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_id uuid;
  v_snap mdm_delivery.delivery_snapshot%ROWTYPE;
  v_sub mdm_delivery.delivery_subscription%ROWTYPE;
  v_consumer_sub text;
  v_state text;
  v_receipt_type text;
  v_receipt_hash text;
  v_receipt_result uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  IF p_consumer_id IS NULL THEN
    RAISE EXCEPTION 'consumer is required' USING ERRCODE = '22023';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('INSTALLED', 'FAILED') THEN
    RAISE EXCEPTION 'outcome must be INSTALLED or FAILED' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'FAILED' AND (p_error_code IS NULL OR btrim(p_error_code) = '') THEN
    RAISE EXCEPTION 'errorCode is required when outcome is FAILED' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'INSTALLED' AND (p_error_code IS NOT NULL OR p_error_message IS NOT NULL) THEN
    RAISE EXCEPTION 'errorCode/errorMessage must be absent when outcome is INSTALLED' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);

  -- SECURITY DEFINER: resolve the snapshot WITHOUT a tenant filter so "absent" (22023) and
  -- "exists but not yours" (42501) stay distinct authority categories, never a bare 404.
  SELECT * INTO v_snap FROM mdm_delivery.delivery_snapshot WHERE id = p_snapshot_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'snapshot does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_snap.tenant_id <> p_tenant_id THEN
    RAISE EXCEPTION 'snapshot belongs to a different tenant' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_sub FROM mdm_delivery.delivery_subscription WHERE tenant_id = p_tenant_id AND id = v_snap.subscription_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription does not exist' USING ERRCODE = '22023';
  END IF;

  -- PRIMARY identity authorization (mirrors build_delivery_snapshot): the snapshot's
  -- subscription MUST belong to the caller's EXACT canonical consumer id. Decided BEFORE
  -- any lock and BEFORE begin_idempotent, so a denial does no INSERT (zero side effects).
  IF v_sub.consumer_id <> p_consumer_id THEN
    RAISE EXCEPTION 'snapshot does not belong to the calling consumer' USING ERRCODE = '42501';
  END IF;

  -- DEFENSE IN DEPTH: the asserted actor's sub must also equal the owning consumer's sub.
  SELECT sub INTO v_consumer_sub FROM mdm_delivery.delivery_consumer WHERE tenant_id = p_tenant_id AND id = v_sub.consumer_id;
  IF v_consumer_sub IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION 'snapshot does not belong to the calling consumer' USING ERRCODE = '42501';
  END IF;

  -- Idempotency hash (snapshot + outcome + error, plus the actor and command type folded in by
  -- idem_hash). Computed HERE — after authority, before the deliverability gate — so it can key
  -- both the historical-replay pre-read and begin_idempotent below.
  v_hash := mdm_api.idem_hash('record-delivery-ack', jsonb_build_object(
      'snapshotId', p_snapshot_id, 'outcome', p_outcome, 'errorCode', p_error_code, 'errorMessage', p_error_message));

  -- HISTORICAL IDEMPOTENT REPLAY (V0033): a committed command must remain replayable to its
  -- original result regardless of a later-tightened deliverability policy. Consult the IMMUTABLE
  -- command_receipt for this (tenant, key) BEFORE the deliverability gate. A lock-free read is
  -- safe: command_receipt is immutable (V0001 trigger), so a committed row is stable, and a
  -- concurrent first-time command that has not yet committed its receipt is simply not seen here
  -- (begin_idempotent's under-IDEM-lock check resolves that race). This read takes NO advisory
  -- lock, so it introduces no IDEM->SNAP edge and preserves SNAP < IDEM < GOLD.
  SELECT command_type, request_hash, result_id INTO v_receipt_type, v_receipt_hash, v_receipt_result
    FROM mdm_delivery.command_receipt WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_receipt_type <> 'record-delivery-ack' OR v_receipt_hash <> v_hash THEN
      -- A reused key with a different request (different command / snapshot / outcome / body):
      -- the exact 23505 (-> HTTP 409) begin_idempotent raises, decided before any side effect.
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    -- Exact completed prior acknowledgement: restore the historical result. NO deliverability
    -- policy is applied and NO new ack/audit/outbox/receipt row is written — the receipt is
    -- already immutable — so an exact retry of a historically completed command converges even
    -- when the snapshot is now considered undeliverable, without regressing or re-recording it.
    RETURN v_receipt_result;
  END IF;

  -- DELIVERABILITY VISIBILITY INVARIANT (V0032): a FIRST-TIME ack is permitted ONLY for a
  -- snapshot whose projection carries immutable validation evidence — the SAME invariant
  -- safe_projection RLS (V0026) enforces on the manifest/parts a consumer can actually read. A
  -- hidden/quarantined legacy snapshot (validated_model_version IS NULL) is a snapshot the
  -- consumer can never read, so it can never be a NEW install to record; it is rejected here,
  -- AFTER authority (so a denial is not confused with a cross-consumer 403) and AFTER the
  -- historical-replay pre-read (so a previously-completed command still replays), but BEFORE the
  -- SNAP lock / begin_idempotent / any audit/outbox side effect, so the rejection writes zero
  -- rows. Applies uniformly to READY and RECLAIMED: a validated RECLAIMED tombstone still
  -- carries evidence and remains acknowledgeable.
  IF NOT EXISTS (
    SELECT 1 FROM mdm_delivery.delivery_projection p
     WHERE p.tenant_id = p_tenant_id AND p.id = v_snap.projection_id
       AND p.validated_model_version IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'snapshot % is not a deliverable snapshot (no validated projection evidence); nothing to acknowledge', p_snapshot_id USING ERRCODE = '22023';
  END IF;

  -- Serialise the ack against the retention janitor on the SAME SNAP lock class + key
  -- (never IDEM, never GOLD). Taken AFTER authority + deliverability (so denials never
  -- lock) and BEFORE begin_idempotent's IDEM lock, so the global order SNAP < IDEM < GOLD
  -- is preserved and no ABBA cycle can form with build/projection/reclaim.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-snapshot', v_sub.id), 0));

  -- Re-read the owned snapshot's state UNDER the lock. An owned snapshot in READY OR
  -- RECLAIMED is acknowledgeable: the ack is a fact about the consumer's own install, and
  -- a snapshot the janitor reclaimed after the consumer committed locally is still a valid
  -- install to record against the retained tombstone. Any other state is not acknowledgeable.
  SELECT state INTO v_state FROM mdm_delivery.delivery_snapshot WHERE tenant_id = p_tenant_id AND id = p_snapshot_id;
  IF v_state IS DISTINCT FROM 'READY' AND v_state IS DISTINCT FROM 'RECLAIMED' THEN
    RAISE EXCEPTION 'snapshot % is not in an acknowledgeable state (%)', p_snapshot_id, coalesce(v_state, '(missing)') USING ERRCODE = '22023';
  END IF;

  -- begin_idempotent re-checks the receipt UNDER the IDEM lock (resolving the first-time race):
  -- a concurrent identical retry converges; a different request under a reused key 23505-conflicts.
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'record-delivery-ack', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_ack(
    id, tenant_id, consumer_id, subscription_id, snapshot_id, snapshot_generation, outcome, error_code, error_message, acknowledged_at)
  VALUES (v_id, p_tenant_id, v_sub.consumer_id, v_sub.id, p_snapshot_id, v_snap.generation, p_outcome, p_error_code, p_error_message, transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'delivery-ack.recorded', 'delivery-snapshot', p_snapshot_id, NULL, NULL,
          'consumer acknowledgement: ' || p_outcome, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('ackId', v_id, 'consumerId', v_sub.consumer_id, 'subscriptionId', v_sub.id, 'outcome', p_outcome, 'errorCode', p_error_code));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'delivery-ack.recorded.v1', 'delivery-snapshot', p_snapshot_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('ackId', v_id, 'consumerId', v_sub.consumer_id, 'subscriptionId', v_sub.id, 'outcome', p_outcome));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'record-delivery-ack', v_id);
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.record_delivery_ack(uuid, text, uuid, uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_delivery_ack(uuid, text, uuid, uuid, uuid, uuid, uuid, text, text, text) TO app_runtime;
