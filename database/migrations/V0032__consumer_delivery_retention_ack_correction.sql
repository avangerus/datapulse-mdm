-- =====================================================================
-- V0032 — Consumer Delivery V1: retention/ACK evidence correction (P3-I3-S3a-C2)
-- =====================================================================
-- Append-only over V0001..V0031 (no prior migration is edited byte-for-byte).
-- Corrects two independently-reproduced defect families in the V0030/V0031
-- retention & acknowledgement surface, WITHOUT weakening any frozen invariant
-- and WITHOUT introducing a new table, column or RLS obligation:
--
--   (1) MAX-INT retention_protected_generations BROKE THE JANITOR. The V0031 CHECK
--       admits retention_protected_generations up to int4 max (2147483647) — the
--       owner keeps that value legal ("protect practically everything"). But the
--       janitor's recency-protection compared row_number() ranks against
--       `1 + v_protected`, and v_protected was an int4; at 2147483647 the literal
--       `1 + v_protected` overflowed int4 (SQLSTATE 22003) and
--       reclaim_delivery_snapshots(N) raised on EVERY tick, so the worker errored
--       forever after such a config. The recency comparison is now computed in
--       bigint (v_protected is bigint), so BOTH comparison paths — the lock-free
--       nomination scan and the under-lock re-check — are overflow-safe. The
--       allowed range is unchanged (the config is NOT narrowed): max-int is
--       accepted and simply protects every ranked generation (reclaim returns 0);
--       a normal N still reclaims a genuinely-eligible generation. Everything else
--       about the janitor (protection semantics, lock ordering, one-transaction
--       tombstone-then-delete, audit+outbox evidence, least privilege) is
--       preserved verbatim from V0031.
--
--   (2) A HIDDEN/QUARANTINED LEGACY SNAPSHOT COULD BE ACKNOWLEDGED. safe_projection
--       RLS (V0026) makes a snapshot whose projection carries NO validation
--       evidence (validated_model_version IS NULL) invisible to the consumer read
--       side (manifest/parts), but the V0031 SECURITY DEFINER ack resolved and
--       accepted an exact-owned READY/RECLAIMED snapshot WITHOUT that same
--       visibility invariant. A consumer could therefore ack a legacy snapshot it
--       can never read; the resulting ack row is visible to the status read while
--       the snapshot JOIN (under RLS) is not, so snapshotFinalizedAt was NULL and
--       the status endpoint NPE'd (HTTP 500). record_delivery_ack now enforces the
--       SAME immutable validated-projection visibility invariant that manifest and
--       parts enforce: an ack is permitted ONLY for a snapshot whose projection
--       carries validation evidence. A hidden/quarantined legacy snapshot is
--       rejected (22023 -> HTTP 422) BEFORE the SNAP lock, begin_idempotent and
--       any audit/outbox side effect, so the rejection creates zero receipt/ack/
--       audit/outbox rows. A validated READY snapshot and a validated RECLAIMED
--       tombstone keep the exact ACK semantics from V0031 (including the late
--       tombstone ack). Existing legacy ack rows are neither deleted nor rewritten;
--       the read side (JdbcDeliveryReadPort) independently excludes any ack whose
--       snapshot is not validated-visible, so an unsafe legacy ack never counts as
--       an install (status = NEVER_INSTALLED when there is no safe ack).
--
-- Checksum/canonicalisation stays an application concern (no SQL change). Both
-- functions are re-created with CREATE OR REPLACE (bodies otherwise byte-for-byte
-- as V0031) and their least-privilege grants re-asserted (idempotent).
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. (1) Overflow-safe reclaim janitor. IDENTICAL to V0031 section 6 except
--    v_protected is now bigint, so the recency comparison `r.rank <= 1 + v_protected`
--    can never overflow int4 even at the maximum allowed config
--    (retention_protected_generations = 2147483647). No protection/lock/evidence
--    behaviour changes; the allowed config range is NOT narrowed.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.reclaim_delivery_snapshots(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_cand record;
  v_snap mdm_delivery.delivery_snapshot%ROWTYPE;
  v_reclaimed integer := 0;
  v_protected bigint;   -- bigint (was integer): 1 + v_protected must not overflow int4 at max-int config
  v_freed bigint;
  v_latest_installed uuid;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'invalid reclaim limit' USING ERRCODE = '22023';
  END IF;

  -- Recency buffer size, hard-clamped to the minimum guarantee (>= 2) regardless of config.
  -- Computed in bigint so that a max-int (2147483647) protected-generations config simply
  -- protects every ranked generation instead of overflowing `1 + v_protected` (22003).
  v_protected := GREATEST(coalesce((SELECT retention_protected_generations FROM mdm_delivery.delivery_config LIMIT 1), 2), 2)::bigint;

  FOR v_cand IN
    SELECT s.tenant_id, s.subscription_id, s.id
      FROM mdm_delivery.delivery_snapshot s
     WHERE s.state = 'READY'
       AND s.retained_at_least_until IS NOT NULL
       AND clock_timestamp() >= s.retained_at_least_until
       -- current + N previous READY (validated) generations are protected by the SAME
       -- ranking the public read uses; FAILED/RECLAIMED are absent from the ranking.
       -- rank is int4, v_protected is bigint => `1 + v_protected` is bigint (overflow-safe).
       AND NOT EXISTS (
             SELECT 1 FROM mdm_delivery.ranked_ready_snapshots(s.tenant_id, s.subscription_id) r
              WHERE r.snapshot_id = s.id AND r.rank <= 1 + v_protected)
       -- the latest successfully INSTALLED snapshot is protected.
       AND s.id <> coalesce((
             SELECT a.snapshot_id FROM mdm_delivery.delivery_ack a
              WHERE a.tenant_id = s.tenant_id AND a.subscription_id = s.subscription_id AND a.outcome = 'INSTALLED'
              ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1),
             '00000000-0000-0000-0000-000000000000'::uuid)
     ORDER BY s.tenant_id, s.subscription_id, s.generation
     LIMIT p_limit
     -- NO row locks here: this lock-free scan only NOMINATES candidates. The row is
     -- locked exclusively UNDER the SNAP advisory lock below (see V0031 LOCK ORDERING).
  LOOP
    -- SNAP lock FIRST (same class + key as build_delivery_snapshot / set_projection / the
    -- ack): serialise against a concurrent build / projection / acknowledgement of THIS
    -- subscription. No snapshot row lock is held while waiting here; IDEM is never taken
    -- and GOLD never touched.
    PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', v_cand.tenant_id, 'delivery-snapshot', v_cand.subscription_id), 0));

    SELECT a.snapshot_id INTO v_latest_installed
      FROM mdm_delivery.delivery_ack a
     WHERE a.tenant_id = v_cand.tenant_id AND a.subscription_id = v_cand.subscription_id AND a.outcome = 'INSTALLED'
     ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1;

    -- Re-read AND row-lock the candidate UNDER the SNAP lock, re-checking the SAME
    -- canonical protection (overflow-safe bigint comparison). If no longer eligible, leave
    -- it fully retained. This FOR UPDATE is ordered strictly AFTER SNAP by construction.
    SELECT s.* INTO v_snap
      FROM mdm_delivery.delivery_snapshot s
     WHERE s.tenant_id = v_cand.tenant_id AND s.id = v_cand.id
       AND s.state = 'READY'
       AND s.retained_at_least_until IS NOT NULL
       AND clock_timestamp() >= s.retained_at_least_until
       AND NOT EXISTS (
             SELECT 1 FROM mdm_delivery.ranked_ready_snapshots(s.tenant_id, s.subscription_id) r
              WHERE r.snapshot_id = s.id AND r.rank <= 1 + v_protected)
       AND s.id IS DISTINCT FROM v_latest_installed
     FOR UPDATE OF s;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    -- VACUUM-independent measure of the payload about to be freed (summed part bytes).
    SELECT coalesce(sum(byte_count), 0) INTO v_freed
      FROM mdm_delivery.delivery_snapshot_part
     WHERE tenant_id = v_snap.tenant_id AND snapshot_id = v_snap.id;

    -- Tombstone FIRST (guard permits READY -> RECLAIMED with immutable metadata), THEN
    -- delete the derived payload (child guard permits DELETE only once RECLAIMED). One
    -- transaction: a crash rolls the whole generation back (fully retained); commit makes it
    -- fully reclaimed. A READY snapshot with missing parts is therefore impossible.
    UPDATE mdm_delivery.delivery_snapshot
       SET state = 'RECLAIMED'
     WHERE tenant_id = v_snap.tenant_id AND id = v_snap.id;

    DELETE FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id = v_snap.tenant_id AND snapshot_id = v_snap.id;
    DELETE FROM mdm_delivery.delivery_snapshot_item WHERE tenant_id = v_snap.tenant_id AND snapshot_id = v_snap.id;

    INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (gen_random_uuid(), v_snap.tenant_id, 'system', 'system', 'delivery-snapshot.reclaimed', 'delivery-snapshot', v_snap.id, NULL, NULL,
            'retention garbage collection past the published guarantee', transaction_timestamp(), gen_random_uuid(), gen_random_uuid(),
            jsonb_build_object('subscriptionId', v_snap.subscription_id, 'generation', v_snap.generation, 'freedBytes', v_freed, 'retainedAtLeastUntil', v_snap.retained_at_least_until));

    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), v_snap.tenant_id, 'delivery-snapshot.reclaimed.v1', 'delivery-snapshot', v_snap.id, 1, transaction_timestamp(), gen_random_uuid(), gen_random_uuid(),
            jsonb_build_object('subscriptionId', v_snap.subscription_id, 'generation', v_snap.generation, 'freedBytes', v_freed));

    v_reclaimed := v_reclaimed + 1;
  END LOOP;

  RETURN v_reclaimed;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.reclaim_delivery_snapshots(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.reclaim_delivery_snapshots(integer) TO app_worker;

-- =====================================================================
-- 2. (2) Deliverability-gated acknowledgement. IDENTICAL to V0031 section 7 except a
--    single new check: the ack is permitted ONLY for a snapshot whose projection carries
--    immutable validation evidence — the SAME invariant safe_projection RLS enforces on
--    manifest/parts. A hidden/quarantined legacy snapshot (validated_model_version IS NULL)
--    is rejected 22023 BEFORE the SNAP lock, begin_idempotent and any side effect, so no
--    receipt/ack/audit/outbox row is written. A validated READY snapshot and a validated
--    RECLAIMED tombstone keep the exact V0031 ack semantics. No existing legacy ack row is
--    touched; the read side independently drops unsafe legacy acks from installed status.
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

  -- DELIVERABILITY VISIBILITY INVARIANT (V0032): an ack is permitted ONLY for a snapshot
  -- whose projection carries immutable validation evidence — the SAME invariant
  -- safe_projection RLS (V0026) enforces on the manifest/parts a consumer can actually
  -- read. A hidden/quarantined legacy snapshot (validated_model_version IS NULL) is a
  -- snapshot the consumer can never read, so it can never be an install to record; it is
  -- rejected here, AFTER authority (so a denial is not confused with a cross-consumer 403)
  -- but BEFORE the SNAP lock / begin_idempotent / any audit/outbox side effect, so the
  -- rejection writes zero rows. Applies uniformly to READY and RECLAIMED: a validated
  -- RECLAIMED tombstone still carries evidence and remains acknowledgeable.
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

  -- Idempotency hash unchanged (snapshot + outcome + error): a same-key retry by the same
  -- consumer converges; a different request under a reused key 23505-conflicts (409).
  v_hash := mdm_api.idem_hash('record-delivery-ack', jsonb_build_object(
      'snapshotId', p_snapshot_id, 'outcome', p_outcome, 'errorCode', p_error_code, 'errorMessage', p_error_message));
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
