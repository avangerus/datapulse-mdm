-- =====================================================================
-- V0031 — Consumer Delivery V1: retention/GC correction (P3-I3-S3a-C1)
-- =====================================================================
-- Append-only over V0001..V0030 (no prior migration is edited byte-for-byte).
-- Corrects four independently-reproduced defect families in the V0030 retention &
-- garbage-collection surface, WITHOUT weakening any frozen invariant:
--
--   (A) THE JANITOR COULD RECLAIM THE TRUE CURRENT. V0030 protected "current + N
--       previous" by counting strictly-newer generations across ALL states
--       (generation > s.generation). FAILED / RECLAIMED generations above a READY
--       current inflated that count, so the real current — the highest-ranked READY
--       by the SAME order the public read uses (projection_revision DESC, generation
--       DESC over a validated projection) — could be swept. The protection is now
--       expressed by ONE canonical ranking function, mdm_delivery.ranked_ready_snapshots
--       (current = rank 1; the N previous = ranks 2..1+N), so there is a single
--       definition of "current" shared by the janitor and the runtime read; FAILED and
--       RECLAIMED never enter the ranking or the recency buffer.
--
--   (B) ACK AND RECLAIM WERE NOT SERIALISED. record_delivery_ack checked READY without
--       the SNAP advisory lock the janitor holds, so an ack could observe a READY
--       snapshot the janitor then reclaimed (or vice-versa). The ack now takes the SAME
--       existing SNAP lock class (never IDEM, never GOLD; taken BEFORE begin_idempotent
--       so the global order SNAP < IDEM < GOLD is preserved) AFTER the authority checks,
--       re-reads the owned snapshot's state under the lock, and accepts an owned snapshot
--       in READY OR RECLAIMED. If the ack wins first the latest-INSTALLED snapshot stays
--       READY with payload (the janitor's under-lock re-check now sees it as
--       latest-installed and skips it); if reclaim wins first the late owned ack is still
--       recorded against the retained tombstone and status reflects the install.
--       The janitor's side of the same family: its outer scan takes NO snapshot row locks
--       BEFORE SNAP (a FOR UPDATE-before-SNAP order deadlocks (40P01) against the ack's
--       SNAP -> FK-row order); candidates are nominated by a lock-free scan and the row is
--       re-read, re-checked and row-locked only UNDER SNAP (see section 6).
--
--   (C) THE PUBLIC RETENTION SLA COULD BE WEAKENED. (i) The floor knobs could be lowered
--       below the guarantee (V0030 CHECK >= 0). They can now only STRENGTHEN it —
--       retention_min_hours >= 24, retention_freshness_multiplier >= 2,
--       retention_protected_generations >= 2 (rejecting a 23/1/1 or 0/0/0 UPDATE) — and
--       the floor formula HARD-CLAMPS those minimums itself (defense in depth, not only
--       via CHECK/default). (ii) Finalization now ALWAYS pins the server-owned floor as a
--       minimum via GREATEST, so a caller-prefilled SHORT retained_at_least_until can no
--       longer bypass the pin (a prefilled LONGER promise is kept). (iii) The freshness
--       term is computed in double precision and bounded, so the maximum allowed
--       targetFreshnessSeconds (2147483647) no longer overflows int4 (22003) or the
--       timestamptz range. A one-way LENGTHENING branch is admitted so this migration can
--       fix any too-short promise UP without ever shortening a longer one.
--
-- app_runtime gains EXECUTE on two read-only, tenant-filtered helper functions
-- (ranked_ready_snapshots, current_snapshot_id) and NO new DML. No new table and no new
-- RLS obligation. Checksum/canonicalisation stays an application concern (no SQL change).
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. (C-i) The floor knobs may only STRENGTHEN the guarantee. Normalise any existing
--    sub-minimum value UP first (defaults are already 24/2/2, so this is defensive and a
--    no-op on a clean install), then pin the hard minimums with CHECKs so a later config
--    UPDATE to 23/1/1 or 0/0/0 is REJECTED at the database. The V0030 CHECK (>= 0)
--    constraints stay (a superset that these tighten).
-- =====================================================================
UPDATE mdm_delivery.delivery_config
   SET retention_min_hours = GREATEST(retention_min_hours, 24),
       retention_freshness_multiplier = GREATEST(retention_freshness_multiplier, 2),
       retention_protected_generations = GREATEST(retention_protected_generations, 2);

ALTER TABLE mdm_delivery.delivery_config
  ADD CONSTRAINT delivery_config_retention_min_hours_floor CHECK (retention_min_hours >= 24),
  ADD CONSTRAINT delivery_config_retention_multiplier_floor CHECK (retention_freshness_multiplier >= 2),
  ADD CONSTRAINT delivery_config_retention_protected_floor CHECK (retention_protected_generations >= 2);

-- =====================================================================
-- 2. (C-iii) Retention floor: HARD-CLAMP the minimums in the formula itself, compute the
--    freshness term in double precision, and bound the total added interval well inside
--    the timestamptz range so no allowed int4 config can overflow (22003 / 22008). The
--    9.0e12-second cap (~285k years) is far beyond any real guarantee and below the
--    interval/timestamptz limit; the max allowed freshness 2147483647 x multiplier 2 =
--    ~4.29e9 s (~136 years) is nowhere near it, so no legitimate guarantee is clipped.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_delivery.snapshot_retention_floor(p_tenant_id uuid, p_subscription_id uuid, p_finalized_at timestamptz)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, mdm_delivery
AS $function$
DECLARE
  v_freshness integer;
  v_min_hours integer;
  v_multiplier integer;
  v_secs double precision;
BEGIN
  IF p_finalized_at IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT target_freshness_seconds INTO v_freshness
    FROM mdm_delivery.delivery_subscription
   WHERE tenant_id = p_tenant_id AND id = p_subscription_id;
  SELECT retention_min_hours, retention_freshness_multiplier INTO v_min_hours, v_multiplier
    FROM mdm_delivery.delivery_config LIMIT 1;
  -- Hard-clamp: the knobs can only lengthen the guarantee, never shorten it, regardless
  -- of what the config row currently holds.
  v_freshness := GREATEST(coalesce(v_freshness, 900), 0);
  v_min_hours := GREATEST(coalesce(v_min_hours, 24), 24);
  v_multiplier := GREATEST(coalesce(v_multiplier, 2), 2);
  v_secs := LEAST(
              GREATEST(v_min_hours::double precision * 3600.0,
                       v_multiplier::double precision * v_freshness::double precision),
              9.0e12);
  RETURN p_finalized_at + make_interval(secs => v_secs);
END
$function$;

-- =====================================================================
-- 3. (A) One canonical ranking of the READY snapshots a consumer can see, in the EXACT
--    order the public current read uses (projection_revision DESC, generation DESC over a
--    validated projection). current = rank 1; the N most recent "previous" = ranks
--    2..1+N. This is the single source of "current" shared by the janitor's protection
--    and (via current_snapshot_id) the runtime read, so the two can never diverge. FAILED
--    and RECLAIMED snapshots are absent, so they can neither be mistaken for current nor
--    fill the protection buffer.
-- =====================================================================
CREATE FUNCTION mdm_delivery.ranked_ready_snapshots(p_tenant_id uuid, p_subscription_id uuid)
RETURNS TABLE(snapshot_id uuid, rank integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, mdm_delivery
AS $function$
  SELECT sn.id,
         row_number() OVER (ORDER BY sn.projection_revision DESC, sn.generation DESC)::integer
    FROM mdm_delivery.delivery_snapshot sn
    JOIN mdm_delivery.delivery_projection pj
      ON pj.tenant_id = sn.tenant_id AND pj.id = sn.projection_id
     AND pj.validated_model_version IS NOT NULL
   WHERE sn.tenant_id = p_tenant_id
     AND sn.subscription_id = p_subscription_id
     AND sn.state = 'READY'
$function$;

CREATE FUNCTION mdm_delivery.current_snapshot_id(p_tenant_id uuid, p_subscription_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, mdm_delivery
AS $function$
  SELECT snapshot_id FROM mdm_delivery.ranked_ready_snapshots(p_tenant_id, p_subscription_id) WHERE rank = 1
$function$;

-- app_runtime reads these to resolve the current snapshot (same identity as the read
-- port); they are read-only, tenant-filtered and RLS-respecting (SECURITY INVOKER).
REVOKE ALL ON FUNCTION mdm_delivery.ranked_ready_snapshots(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_delivery.current_snapshot_id(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_delivery.ranked_ready_snapshots(uuid, uuid) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_delivery.current_snapshot_id(uuid, uuid) TO app_runtime;

-- =====================================================================
-- 4. (C-ii) Replace the finalize guard. Every V0030 behaviour is preserved (DELETE ban;
--    the one-way READY -> RECLAIMED tombstone with immutable metadata; the legacy
--    NULL -> value backfill), with two corrections:
--      * BUILDING -> READY now ALWAYS pins the server-owned floor as a MINIMUM via
--        GREATEST, so a caller-prefilled short retained_at_least_until is normalised UP
--        and a prefilled longer promise is kept — the pin can no longer be bypassed.
--      * A new one-way LENGTHENING branch admits READY -> READY that ONLY increases
--        retained_at_least_until (every other column identical), so this migration (and a
--        future server-owned extension) can fix a too-short promise up. Shortening stays
--        impossible.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_delivery.guard_snapshot_finalized()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, mdm_delivery
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'mdm_delivery.delivery_snapshot is append-only' USING ERRCODE = '55000';
  END IF;

  -- Finalization (V0024 semantics): BUILDING -> READY|FAILED, and BUILDING -> BUILDING.
  -- On the READY finalization, ALWAYS pin the public retention guarantee to AT LEAST the
  -- server-owned floor from the freshness AT THIS INSTANT. GREATEST ignores a NULL prefill
  -- (the normal path) and raises a short prefill up to the floor; a longer prefill is kept.
  IF OLD.state = 'BUILDING' THEN
    IF NEW.state = 'READY' AND NEW.finalized_at IS NOT NULL THEN
      NEW.retained_at_least_until := GREATEST(
        mdm_delivery.snapshot_retention_floor(NEW.tenant_id, NEW.subscription_id, NEW.finalized_at),
        NEW.retained_at_least_until);
    END IF;
    RETURN NEW;
  END IF;

  -- One-way reclaim tombstone: READY -> RECLAIMED, every immutable column preserved.
  IF OLD.state = 'READY' AND NEW.state = 'RECLAIMED'
     AND NEW.id = OLD.id AND NEW.tenant_id = OLD.tenant_id
     AND NEW.subscription_id = OLD.subscription_id AND NEW.projection_id = OLD.projection_id
     AND NEW.projection_revision = OLD.projection_revision AND NEW.contract_revision = OLD.contract_revision
     AND NEW.entity_type = OLD.entity_type AND NEW.generation = OLD.generation
     AND NEW.cut_at = OLD.cut_at AND NEW.item_count = OLD.item_count
     AND NEW.part_count = OLD.part_count AND NEW.byte_count = OLD.byte_count
     AND NEW.stream_sha256 IS NOT DISTINCT FROM OLD.stream_sha256
     AND NEW.media_type = OLD.media_type
     AND NEW.failure_reason IS NOT DISTINCT FROM OLD.failure_reason
     AND NEW.created_at = OLD.created_at AND NEW.created_by = OLD.created_by
     AND NEW.finalized_at IS NOT DISTINCT FROM OLD.finalized_at
     AND NEW.cut_snapshot IS NOT DISTINCT FROM OLD.cut_snapshot
     AND NEW.retained_at_least_until IS NOT DISTINCT FROM OLD.retained_at_least_until THEN
    RETURN NEW;
  END IF;

  -- Legacy backfill (unchanged from V0030): retained_at_least_until NULL -> value, all
  -- else identical. A set value never changes back (it stays IS NOT DISTINCT everywhere).
  IF OLD.state = 'READY' AND NEW.state = 'READY'
     AND OLD.retained_at_least_until IS NULL AND NEW.retained_at_least_until IS NOT NULL
     AND NEW.id = OLD.id AND NEW.tenant_id = OLD.tenant_id
     AND NEW.subscription_id = OLD.subscription_id AND NEW.projection_id = OLD.projection_id
     AND NEW.projection_revision = OLD.projection_revision AND NEW.contract_revision = OLD.contract_revision
     AND NEW.entity_type = OLD.entity_type AND NEW.generation = OLD.generation
     AND NEW.cut_at = OLD.cut_at AND NEW.item_count = OLD.item_count
     AND NEW.part_count = OLD.part_count AND NEW.byte_count = OLD.byte_count
     AND NEW.stream_sha256 IS NOT DISTINCT FROM OLD.stream_sha256
     AND NEW.media_type = OLD.media_type
     AND NEW.failure_reason IS NOT DISTINCT FROM OLD.failure_reason
     AND NEW.created_at = OLD.created_at AND NEW.created_by = OLD.created_by
     AND NEW.finalized_at IS NOT DISTINCT FROM OLD.finalized_at
     AND NEW.cut_snapshot IS NOT DISTINCT FROM OLD.cut_snapshot THEN
    RETURN NEW;
  END IF;

  -- One-way LENGTHENING (new): READY -> READY that ONLY increases retained_at_least_until,
  -- every other column identical. The server may extend a guarantee (or this migration may
  -- fix a too-short pin up); it can never shorten one (NEW must be strictly greater).
  IF OLD.state = 'READY' AND NEW.state = 'READY'
     AND OLD.retained_at_least_until IS NOT NULL AND NEW.retained_at_least_until IS NOT NULL
     AND NEW.retained_at_least_until > OLD.retained_at_least_until
     AND NEW.id = OLD.id AND NEW.tenant_id = OLD.tenant_id
     AND NEW.subscription_id = OLD.subscription_id AND NEW.projection_id = OLD.projection_id
     AND NEW.projection_revision = OLD.projection_revision AND NEW.contract_revision = OLD.contract_revision
     AND NEW.entity_type = OLD.entity_type AND NEW.generation = OLD.generation
     AND NEW.cut_at = OLD.cut_at AND NEW.item_count = OLD.item_count
     AND NEW.part_count = OLD.part_count AND NEW.byte_count = OLD.byte_count
     AND NEW.stream_sha256 IS NOT DISTINCT FROM OLD.stream_sha256
     AND NEW.media_type = OLD.media_type
     AND NEW.failure_reason IS NOT DISTINCT FROM OLD.failure_reason
     AND NEW.created_at = OLD.created_at AND NEW.created_by = OLD.created_by
     AND NEW.finalized_at IS NOT DISTINCT FROM OLD.finalized_at
     AND NEW.cut_snapshot IS NOT DISTINCT FROM OLD.cut_snapshot THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'snapshot % is finalized (%) and immutable', OLD.id, OLD.state USING ERRCODE = '55000';
END
$function$;

-- =====================================================================
-- 5. (C) One-time data fix on populated upgrade: raise any READY snapshot whose pinned
--    guarantee is SHORTER than the (now hard-clamped) server floor UP to that floor —
--    including a NULL legacy pin. A promise already at or beyond the floor is left
--    byte-identical (the guard's lengthening/backfill branches permit only NULL->value or
--    a strict increase, so no guarantee is ever shortened).
-- =====================================================================
UPDATE mdm_delivery.delivery_snapshot s
   SET retained_at_least_until = mdm_delivery.snapshot_retention_floor(s.tenant_id, s.subscription_id, s.finalized_at)
 WHERE s.state = 'READY' AND s.finalized_at IS NOT NULL
   AND (s.retained_at_least_until IS NULL
        OR s.retained_at_least_until < mdm_delivery.snapshot_retention_floor(s.tenant_id, s.subscription_id, s.finalized_at));

-- =====================================================================
-- 6. (A, B) Replace the janitor. Protection is now expressed by the canonical ranking:
--    a READY snapshot is reclaimable only if it is past its published guarantee AND is
--    neither the current nor one of the N previous READY generations (rank > 1 + N) AND
--    is not the latest-INSTALLED snapshot. FAILED / RECLAIMED can no longer evict current
--    or count in the buffer. Bounded p_limit, one-transaction tombstone-then-delete,
--    audit + outbox evidence, under-lock re-check and least privilege are preserved
--    from V0030.
--
--    LOCK ORDERING (row locks vs advisory locks). A janitor whose outer scan takes
--    FOR UPDATE row locks BEFORE the per-subscription SNAP advisory lock forms an ABBA
--    pair ACROSS lock classes with record_delivery_ack, which takes SNAP FIRST and only
--    then row-locks the snapshot row (the FK KEY SHARE taken by its delivery_ack INSERT):
--    a queued ack acquires SNAP and waits for the snapshot row; the janitor holds that
--    row and waits for SNAP -> deadlock (40P01). The advisory-vs-advisory order
--    SNAP < IDEM < GOLD says nothing about this row-vs-advisory interaction, so the fix
--    orders the classes themselves: the janitor takes NO snapshot row locks before SNAP.
--    Its outer scan is a plain lock-free read that only NOMINATES candidates; SNAP is
--    then acquired in deterministic (tenant_id, subscription_id) order; and the candidate
--    row is re-read, re-checked and row-locked (FOR UPDATE) only UNDER SNAP. Every writer
--    of a subscription's snapshot rows (build, set_projection, ack, reclaim) now acquires
--    SNAP before any row lock on those rows, so row-lock waits occur only between
--    transactions already serialised by SNAP and no row-vs-advisory cycle can form.
--    Concurrent janitors acquire their SNAP locks in the same deterministic sort order
--    (they serialise, never deadlock, and PostgreSQL's FIFO lock-wait queue keeps the
--    janitor from starving under sustained ack load); a candidate another janitor already
--    reclaimed is simply re-checked away under the lock. IDEM and GOLD are never taken.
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
  v_protected integer;
  v_freed bigint;
  v_latest_installed uuid;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'invalid reclaim limit' USING ERRCODE = '22023';
  END IF;

  -- Recency buffer size, hard-clamped to the minimum guarantee (>= 2) regardless of config.
  v_protected := GREATEST(coalesce((SELECT retention_protected_generations FROM mdm_delivery.delivery_config LIMIT 1), 2), 2);

  FOR v_cand IN
    SELECT s.tenant_id, s.subscription_id, s.id
      FROM mdm_delivery.delivery_snapshot s
     WHERE s.state = 'READY'
       AND s.retained_at_least_until IS NOT NULL
       AND clock_timestamp() >= s.retained_at_least_until
       -- current + N previous READY (validated) generations are protected by the SAME
       -- ranking the public read uses; FAILED/RECLAIMED are absent from the ranking.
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
     -- (B) NO row locks here: this lock-free scan only NOMINATES candidates. The row is
     -- locked exclusively UNDER the SNAP advisory lock below — see the LOCK ORDERING
     -- rationale in this section's header.
  LOOP
    -- SNAP lock FIRST (same class + key as build_delivery_snapshot / set_projection / the
    -- ack): serialise against a concurrent build / projection / acknowledgement of THIS
    -- subscription. No snapshot row lock is held while waiting here, so this wait cannot
    -- participate in a row-vs-advisory cycle; IDEM is never taken and GOLD never touched.
    PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', v_cand.tenant_id, 'delivery-snapshot', v_cand.subscription_id), 0));

    SELECT a.snapshot_id INTO v_latest_installed
      FROM mdm_delivery.delivery_ack a
     WHERE a.tenant_id = v_cand.tenant_id AND a.subscription_id = v_cand.subscription_id AND a.outcome = 'INSTALLED'
     ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1;

    -- Re-read AND row-lock the candidate UNDER the SNAP lock, re-checking the SAME
    -- canonical protection: a build, projection or ack committed since the lock-free scan
    -- could have changed the current / recency ranking / latest-installed, and a
    -- concurrent janitor may have reclaimed it already. If no longer eligible, leave it
    -- fully retained. This FOR UPDATE is ordered strictly AFTER SNAP by construction.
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

-- =====================================================================
-- 7. (B) Replace record_delivery_ack (same 10-arg signature; grants preserved). Authority
--    is unchanged and still decided BEFORE any lock (exact canonical consumer id, 42501),
--    so a cross-consumer / cross-tenant denial has zero side effects. The ack then takes
--    the SNAP lock (BEFORE begin_idempotent, so SNAP < IDEM < GOLD holds), re-reads the
--    owned snapshot's state under the lock, and accepts READY OR RECLAIMED — a late ack of
--    a snapshot the janitor already reclaimed is still recorded against the retained
--    tombstone, and status reflects the install.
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

  -- Serialise the ack against the retention janitor on the SAME SNAP lock class + key
  -- (never IDEM, never GOLD). Taken AFTER authority (so denials never lock) and BEFORE
  -- begin_idempotent's IDEM lock, so the global order SNAP < IDEM < GOLD is preserved and
  -- no ABBA cycle can form with build/projection/reclaim.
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
