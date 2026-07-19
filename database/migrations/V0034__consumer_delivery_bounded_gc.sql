-- =====================================================================
-- V0034 — Consumer Delivery V1: bounded retention garbage collection (P3-I3-S3c)
-- =====================================================================
-- Append-only over V0001..V0033 (no prior migration is edited byte-for-byte).
-- Remediates the S3b capacity finding that the single-transaction retention
-- janitor mdm_api.reclaim_delivery_snapshots(integer) (V0032) holds the
-- per-subscription SNAP advisory lock for the WHOLE tombstone-then-bulk-delete
-- of a reclaimed generation. At 100 000 items / 100 parts that hold measured
-- ~1.47 s (design-bound < 1 s VIOLATED): a concurrent same-subscription build /
-- projection / ack is blocked for that entire window, because ~89% of the time
-- is the per-row child-delete guard running under SNAP. WITHOUT weakening any
-- frozen invariant and WITHOUT a new table / column / RLS obligation, this
-- migration splits the reclaim into two independently-bounded worker units so
-- the heavy payload DELETE runs OUTSIDE the SNAP critical section.
--
-- ROOT CAUSE. Nothing under SNAP needs the derived payload during a reclaim:
--   * every consumer read filters state = 'READY' (JdbcDeliveryReadPort
--     manifest/part/parts/currentSnapshot), so a RECLAIMED tombstone's residual
--     item/part rows are invisible to readers;
--   * the child-delete guard guard_snapshot_child_mutation (V0030) already
--     permits DELETE of a child the instant its parent snapshot is RECLAIMED;
--   * record_delivery_ack takes only a KEY-SHARE FK lock on the PARENT snapshot
--     row (never the children).
-- So once the tombstone (READY -> RECLAIMED) is durably committed, the bulk
-- payload DELETE is pure background work that no SNAP holder depends on. The fix
-- therefore keeps ONLY the tombstone (a single-row UPDATE + one audit + one
-- outbox) under SNAP, and moves the payload DELETE to a separate, advisory-lock-
-- free, chunked, resumable worker unit. Live measurement at 100 000 items: the
-- SNAP-holding tombstone statement is ~13 ms MAX over 5 samples (vs ~1.47 s), and
-- each 5 000-row cleanup chunk is ~48 ms with the per-row guard, entirely outside
-- any advisory-lock critical section.
--
--   TRANSACTION A — mdm_api.reclaim_one_delivery_snapshot() RETURNS uuid.
--     Nominates ONE eligible generation with a lock-free scan whose predicate is
--     byte-identical to the V0032 janitor scan (past its published guarantee AND
--     not current/N-previous by the SAME ranked_ready_snapshots ranking AND not
--     the latest-INSTALLED), takes the EXISTING per-subscription SNAP advisory
--     lock (byte-identical key + class to build / set_projection / ack /
--     reclaim), re-reads + FOR UPDATE + re-checks the SAME predicate under the
--     lock, measures freedBytes (sum of part byte_count, VACUUM-independent, the
--     SAME value the outbox has always carried), tombstones READY -> RECLAIMED
--     (one row), and writes exactly ONE audit_event + ONE outbox_event. It does
--     NOT delete the derived payload. The SNAP hold is now a one-row UPDATE plus
--     two inserts. Returns the reclaimed snapshot id, or NULL when nothing is
--     eligible (or a concurrent janitor won the re-check). The lock order
--     SNAP-only (never IDEM, never GOLD; no snapshot row lock before SNAP) is
--     preserved verbatim, so no ABBA/40P01 with build/ack/reclaim.
--
--   TRANSACTION B — mdm_api.cleanup_reclaimed_delivery_payload(p_max_rows integer)
--     RETURNS integer. Discovers ONE dirty tombstone (state = 'RECLAIMED' with
--     residual PART rows — see the discovery comment for why parts are the
--     complete dirty signal) by a flat, lock-free read — the residual payload IS
--     the durable work-queue, so NO new table and NO new RLS obligation is needed
--     — then deletes up to p_max_rows of its items (then, once items are gone, its
--     parts) in a bounded chunk selected with FOR UPDATE SKIP LOCKED via a ctid
--     sub-select. It takes NO advisory lock at all, so it can NEVER block or be
--     blocked by a build / ack / reclaim on SNAP. The per-row child-delete guard
--     still fires for every deleted row and passes (parent is RECLAIMED), but that
--     cost is now OUTSIDE any critical section and bounded to the chunk. Returns
--     the number of rows deleted this call (0 = nothing dirty left), so the worker
--     loop drains a generation to zero over as many bounded chunks as needed.
--
-- CRASH SAFETY / EXACTLY-ONCE. Transaction A commits the tombstone + audit +
-- outbox atomically; a crash before/between cleanup chunks leaves a RECLAIMED
-- snapshot WITH residual payload, which the next tick's discovery finds and
-- resumes. A cleanup chunk aborts atomically (the ctid batch either all deletes
-- or none). audit/outbox are written ONLY in transaction A, exactly once per
-- reclaimed generation, so a re-run of cleanup never re-emits evidence.
--
-- CONCURRENCY. Two transition janitors serialise on SNAP (the loser's under-lock
-- re-check returns NULL). Two cleanup workers take non-overlapping chunks via
-- SKIP LOCKED (no waits, no deadlock, no FOR UPDATE on the parent). A cleanup and
-- a concurrent build/ack of the SAME subscription do not interact on any lock:
-- cleanup touches only child rows (guard-permitted) and holds no advisory lock.
--
-- The V0032 mdm_api.reclaim_delivery_snapshots(integer) is intentionally left
-- byte-identical (frozen S3a oracles depend on it); the production worker simply
-- stops calling it in favour of the two units above.
--
-- Least privilege: both new functions are EXECUTE-able ONLY by the app_worker
-- pool (like reclaim_delivery_snapshots); app_runtime and PUBLIC get nothing.
-- No new column/table/RLS, so a populated V0033 -> V0034 upgrade is trivially
-- safe (already-RECLAIMED historical rows carry no residual payload, so cleanup
-- discovery finds nothing for them).
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. TRANSACTION A — bounded, one-generation-per-call TOMBSTONE. SNAP is held
--    only for a single-row UPDATE + one audit + one outbox; the payload is NOT
--    deleted here. Predicate + lock order + freedBytes measure are byte-identical
--    to the V0032 janitor; the ONLY behavioural change is that the heavy child
--    DELETE is deferred to cleanup (transaction B). SECURITY DEFINER, same
--    search_path as reclaim_delivery_snapshots.
-- =====================================================================
CREATE FUNCTION mdm_api.reclaim_one_delivery_snapshot()
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_cand record;
  v_snap mdm_delivery.delivery_snapshot%ROWTYPE;
  v_protected bigint;   -- bigint: `1 + v_protected` must not overflow int4 at max-int config (V0032)
  v_freed bigint;
  v_latest_installed uuid;
BEGIN
  -- Recency buffer size, hard-clamped to the minimum guarantee (>= 2) regardless of config, computed
  -- in bigint so a max-int protected-generations config never overflows `1 + v_protected` (V0032).
  v_protected := GREATEST(coalesce((SELECT retention_protected_generations FROM mdm_delivery.delivery_config LIMIT 1), 2), 2)::bigint;

  -- (1) Lock-free nomination of ONE candidate. Predicate byte-identical to the V0032 scan: past its
  -- pinned public guarantee AND neither current nor one of the N previous READY generations (by the
  -- SAME ranked_ready_snapshots ranking the public read uses) AND not the latest-INSTALLED snapshot.
  -- NO row lock is taken here (a FOR UPDATE-before-SNAP order deadlocks against the ack's SNAP -> FK
  -- row order — see V0031 LOCK ORDERING); the row is locked exclusively UNDER SNAP below.
  SELECT s.tenant_id, s.subscription_id, s.id
    INTO v_cand
    FROM mdm_delivery.delivery_snapshot s
   WHERE s.state = 'READY'
     AND s.retained_at_least_until IS NOT NULL
     AND clock_timestamp() >= s.retained_at_least_until
     AND NOT EXISTS (
           SELECT 1 FROM mdm_delivery.ranked_ready_snapshots(s.tenant_id, s.subscription_id) r
            WHERE r.snapshot_id = s.id AND r.rank <= 1 + v_protected)
     AND s.id <> coalesce((
           SELECT a.snapshot_id FROM mdm_delivery.delivery_ack a
            WHERE a.tenant_id = s.tenant_id AND a.subscription_id = s.subscription_id AND a.outcome = 'INSTALLED'
            ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1),
           '00000000-0000-0000-0000-000000000000'::uuid)
   ORDER BY s.tenant_id, s.subscription_id, s.generation
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- (2) SNAP lock FIRST (same class + key as build_delivery_snapshot / set_projection / the ack /
  -- reclaim): serialise against a concurrent build / projection / acknowledgement of THIS subscription.
  -- No snapshot row lock is held while waiting; IDEM is never taken and GOLD never touched.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', v_cand.tenant_id, 'delivery-snapshot', v_cand.subscription_id), 0));

  SELECT a.snapshot_id INTO v_latest_installed
    FROM mdm_delivery.delivery_ack a
   WHERE a.tenant_id = v_cand.tenant_id AND a.subscription_id = v_cand.subscription_id AND a.outcome = 'INSTALLED'
   ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1;

  -- (3) Re-read AND row-lock the candidate UNDER SNAP, re-checking the SAME canonical protection: a
  -- build/projection/ack committed since the lock-free scan could have changed current / recency /
  -- latest-installed, and a concurrent janitor may have already tombstoned it. If no longer eligible,
  -- leave it fully retained (RETURN NULL). This FOR UPDATE is ordered strictly AFTER SNAP.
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
    RETURN NULL;
  END IF;

  -- (4) VACUUM-independent measure of the payload about to be reclaimed (summed part bytes), taken
  -- BEFORE any delete — byte-identical to the freedBytes the janitor has always recorded.
  SELECT coalesce(sum(byte_count), 0) INTO v_freed
    FROM mdm_delivery.delivery_snapshot_part
   WHERE tenant_id = v_snap.tenant_id AND snapshot_id = v_snap.id;

  -- (5) Tombstone ONLY: READY -> RECLAIMED (one row; the finalize guard permits it with every
  -- immutable column preserved). The derived payload is NOT deleted here — cleanup (transaction B)
  -- reclaims it OUTSIDE this critical section. Exactly ONE audit + ONE outbox per reclaimed generation
  -- (identical shape/reason/payload to the V0032 janitor), so evidence is exactly-once regardless of
  -- how many cleanup chunks later run.
  UPDATE mdm_delivery.delivery_snapshot
     SET state = 'RECLAIMED'
   WHERE tenant_id = v_snap.tenant_id AND id = v_snap.id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), v_snap.tenant_id, 'system', 'system', 'delivery-snapshot.reclaimed', 'delivery-snapshot', v_snap.id, NULL, NULL,
          'retention garbage collection past the published guarantee', transaction_timestamp(), gen_random_uuid(), gen_random_uuid(),
          jsonb_build_object('subscriptionId', v_snap.subscription_id, 'generation', v_snap.generation, 'freedBytes', v_freed, 'retainedAtLeastUntil', v_snap.retained_at_least_until));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), v_snap.tenant_id, 'delivery-snapshot.reclaimed.v1', 'delivery-snapshot', v_snap.id, 1, transaction_timestamp(), gen_random_uuid(), gen_random_uuid(),
          jsonb_build_object('subscriptionId', v_snap.subscription_id, 'generation', v_snap.generation, 'freedBytes', v_freed));

  RETURN v_snap.id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.reclaim_one_delivery_snapshot() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.reclaim_one_delivery_snapshot() TO app_worker;

-- =====================================================================
-- 2. TRANSACTION B — bounded, advisory-lock-FREE, resumable payload CLEANUP.
--    Discovers ONE dirty tombstone (RECLAIMED with residual parts) by a flat read
--    (the payload itself is the durable work-queue — no new table/RLS) and deletes
--    a bounded chunk of its children via FOR UPDATE SKIP LOCKED. Takes NO advisory
--    lock, so it never serialises on SNAP. SECURITY DEFINER, same search_path.
--    p_max_rows validated 1..100000.
-- =====================================================================
CREATE FUNCTION mdm_api.cleanup_reclaimed_delivery_payload(p_max_rows integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_tenant uuid;
  v_snap uuid;
  v_deleted integer;
BEGIN
  IF p_max_rows IS NULL OR p_max_rows < 1 OR p_max_rows > 100000 THEN
    RAISE EXCEPTION 'invalid cleanup chunk size' USING ERRCODE = '22023';
  END IF;

  -- (1) Discover ONE dirty tombstone with a flat, lock-free read: a RECLAIMED snapshot that still has
  -- residual PART rows. The residual payload IS the durable, crash-safe work-queue — a crash during
  -- cleanup leaves the tombstone dirty and the NEXT discovery resumes it — so no separate queue table
  -- (and no new RLS obligation) is introduced.
  --   * WHY "EXISTS part" AND NOT "EXISTS item OR EXISTS part" (deviation from the design sketch,
  --     justified by a live 100k measurement): the chunk DELETE below removes items FIRST and parts
  --     LAST, so parts strictly OUTLIVE items — a tombstone has residual items ONLY WHILE it also has
  --     residual parts. "EXISTS part" is therefore a COMPLETE dirty signal (every dirty state has parts;
  --     a build never produces items without a part, since >=1 item => >=1 part), while probing the
  --     100k-row item table is a CORRELATED SEQ SCAN the planner mis-costs (~25 ms per RECLAIMED row it
  --     visits, measured up to ~17 s across an accumulation of already-cleaned tombstones). The part
  --     probe is an index-only scan on the existing (tenant_id, snapshot_id, part_number) unique index
  --     (~0.25 ms), needing NO new index.
  --   * WHY generation DESC (also a deviation, same measurement): active GC always tombstones the
  --     OLDEST-eligible generations, so a freshly-dirty tombstone is the HIGHEST-generation RECLAIMED
  --     row; scanning generation-descending finds it in the first few probes instead of walking past
  --     every historically-cleaned (lower-generation) tombstone. tenant_id DESC keeps the scan aligned
  --     with a backward walk of the existing (tenant_id, generation) unique index (no sort). Ordering
  --     is for hot-path efficiency + determinism only; correctness does not depend on which dirty
  --     tombstone is chosen.
  SELECT s.tenant_id, s.id INTO v_tenant, v_snap
    FROM mdm_delivery.delivery_snapshot s
   WHERE s.state = 'RECLAIMED'
     AND EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot_part p WHERE p.tenant_id = s.tenant_id AND p.snapshot_id = s.id)
   ORDER BY s.tenant_id DESC, s.generation DESC
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  -- (2) Bounded chunk DELETE. Items first, then (once items are exhausted) parts, each selected with
  -- FOR UPDATE SKIP LOCKED via a ctid sub-select so two concurrent cleanup workers take disjoint chunks
  -- of the same generation without waiting or deadlocking. The per-row child-delete guard fires for
  -- every row and passes (parent is RECLAIMED), but that cost is bounded to the chunk and OUTSIDE any
  -- advisory-lock critical section. Returns the rows deleted this call; the worker loop calls again
  -- until it returns 0 (this generation drained; discovery then advances to the next, or returns 0).
  DELETE FROM mdm_delivery.delivery_snapshot_item
   WHERE ctid IN (
     SELECT i.ctid FROM mdm_delivery.delivery_snapshot_item i
      WHERE i.tenant_id = v_tenant AND i.snapshot_id = v_snap
      LIMIT p_max_rows
      FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted > 0 THEN
    RETURN v_deleted;
  END IF;

  DELETE FROM mdm_delivery.delivery_snapshot_part
   WHERE ctid IN (
     SELECT p.ctid FROM mdm_delivery.delivery_snapshot_part p
      WHERE p.tenant_id = v_tenant AND p.snapshot_id = v_snap
      LIMIT p_max_rows
      FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.cleanup_reclaimed_delivery_payload(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.cleanup_reclaimed_delivery_payload(integer) TO app_worker;
