-- =====================================================================
-- V0035 — Consumer Delivery V1: bounded-GC cleanup correction (P3-I3-S3c-C1)
-- =====================================================================
-- Append-only over V0001..V0034 (no prior migration is edited byte-for-byte; the
-- frozen checksums manifest forbids altering an existing migration's entry, so
-- this correction follows the V0031/V0032/V0033 precedent: a new migration that
-- CREATE OR REPLACEs exactly the defective function). Corrects ONE independently
-- reproduced defect family in the V0034 cleanup unit, WITHOUT weakening any
-- frozen invariant and WITHOUT a new table/column/RLS obligation.
--
--   THE V0034 CLEANUP COULD STRAND A TOMBSTONE INVISIBLY (reproduced live with
--   two concurrent sessions). V0034's cleanup treated "the item chunk deleted 0
--   rows" as "the items are exhausted" and fell through to the parts phase. Under
--   CONCURRENT cleanup workers that inference is FALSE: FOR UPDATE SKIP LOCKED
--   returns 0 when every remaining item row is merely LOCKED by another,
--   still-uncommitted worker — "no unlocked items" is not "no items". The
--   counterexample: worker B (open transaction) deletes ALL items of a tombstone
--   (uncommitted, holding their row locks); worker C's cleanup finds 0 deletable
--   items, falls through, deletes the PARTS and COMMITS; B then ROLLS BACK. The
--   committed result is RECLAIMED with items > 0 and parts = 0 — permanently
--   INVISIBLE to the parts-based discovery (whose completeness rests on "parts
--   strictly outlive items", which the fall-through violated), so every later
--   cleanup call returns 0 and the residual items are never reclaimed. A
--   multi-instance deployment (several PipelineWorkers on one database) makes
--   this interleaving entirely ordinary.
--
--   FIX. The parts phase now runs ONLY when NO item row exists at all: after the
--   item chunk deletes 0 rows, a plain EXISTS (no SKIP LOCKED) re-checks the item
--   table. Under READ COMMITTED an item deleted by a still-uncommitted worker is
--   STILL VISIBLE to that EXISTS (the delete is not committed), so a blocked
--   chunk returns 0 WITHOUT touching the parts — the tombstone stays fully
--   discoverable and a later call (or the lock-holder itself) converges it.
--   "EXISTS(item) = false" is a PERMANENT fact for a RECLAIMED snapshot: child
--   INSERTs are refused unless the parent is BUILDING (V0024 guard) and RECLAIMED
--   is terminal (the finalize guard admits no transition out of it), so items can
--   never reappear after being observed absent — deleted-but-uncommitted rows are
--   visible to the EXISTS, committed deletes are irreversible, inserts are
--   impossible. Therefore under EVERY interleaving of concurrent cleanup calls
--   and aborts, parts are deleted only after the items are irrevocably gone,
--   "parts outlive items" holds again, and no committed state "RECLAIMED with
--   residual payload invisible to discovery" is reachable.
--
--   ONE-TIME REPAIR. A populated V0034 database may already carry the stranded
--   state (items > 0, parts = 0 under a RECLAIMED parent). Those orphaned item
--   rows are deleted here once, directly (the child-delete guard permits it: the
--   parent is RECLAIMED); audit/outbox evidence for those generations was already
--   written exactly once by their tombstone transaction, so this repair emits
--   nothing new — deleting the residual payload of a RECLAIMED tombstone is the
--   cleanup unit's normal, evidence-free work.
--
--   DISCOVERY ORDER / TRANSIENT BACKLOG (documented behaviour, not a defect).
--   Discovery walks RECLAIMED tombstones newest-generation-first (ORDER BY
--   tenant_id DESC, generation DESC): active GC always tombstones the
--   oldest-eligible generations, so fresh dirt sits at the TOP of the
--   (tenant_id, generation) index and is found in a few probes regardless of how
--   many historically-cleaned tombstones have accumulated below (an ASC walk
--   would visit every one of them on every call — an unboundedly growing cost).
--   The trade-off: under a SUSTAINED overload in which new dirty payload arrives
--   faster than the configured drain rate, the newest dirty tombstone is drained
--   first and the OLDEST dirty tombstone waits until the backlog subsides —
--   transient starvation, bounded by the overload duration, never permanent under
--   arrival <= drain. Every dirty tombstone stays discoverable throughout
--   (correctness and crash-resumability do not depend on the order). The default
--   drain rate (40 chunks x 5000 rows per ~2 s tick = ~100k rows/s) exceeds the
--   arrival rate any single certified 100k build can produce (~100k items per
--   ~6.5 s build = ~15k rows/s), so sustained overload requires ~7+ concurrent
--   full-envelope builders; the drain rate scales linearly via the
--   datapulse.delivery.retention.cleanup-* configuration if a deployment ever
--   approaches that.
--
-- Only mdm_api.cleanup_reclaimed_delivery_payload is re-created (body identical
-- to V0034 except the EXISTS gate and this header's discovery commentary);
-- reclaim_one_delivery_snapshot, the V0032 janitor, every guard and all grants
-- are untouched. Least-privilege grants are re-asserted (idempotent).
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. Corrected cleanup unit. Identical to V0034 section 2 except the item-phase
--    fall-through: parts are deletable ONLY when no item row exists at all.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.cleanup_reclaimed_delivery_payload(p_max_rows integer)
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

  -- (1) Discover ONE dirty tombstone with a flat, lock-free read (see the V0034/V0035 headers for the
  -- EXISTS(part) completeness argument — restored by this migration's fix — and the newest-first order
  -- rationale + transient-backlog trade-off).
  SELECT s.tenant_id, s.id INTO v_tenant, v_snap
    FROM mdm_delivery.delivery_snapshot s
   WHERE s.state = 'RECLAIMED'
     AND EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot_part p WHERE p.tenant_id = s.tenant_id AND p.snapshot_id = s.id)
   ORDER BY s.tenant_id DESC, s.generation DESC
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  -- (2) Bounded chunk DELETE: items first, parts ONLY once no item row exists at all.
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

  -- (C1 FIX) 0 deleted does NOT mean 0 items: SKIP LOCKED skips rows a concurrent, still-uncommitted
  -- worker has locked, so "no unlocked items" must not be read as "no items". This plain EXISTS (no
  -- SKIP LOCKED) sees every row that is not delete-COMMITTED — including rows deleted by an uncommitted
  -- transaction that may yet ROLL BACK — and inserts into a RECLAIMED snapshot are impossible, so FALSE
  -- is permanent. While ANY item survives (or may survive a rollback), return 0 WITHOUT touching parts:
  -- the tombstone stays discoverable via its parts and a later call converges it. Only when the items
  -- are irrevocably gone may the parts — the discovery signal itself — be deleted.
  IF EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot_item i WHERE i.tenant_id = v_tenant AND i.snapshot_id = v_snap) THEN
    RETURN 0;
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

-- =====================================================================
-- 2. One-time repair of any already-stranded V0034 state on a populated upgrade:
--    delete the orphaned item rows of RECLAIMED tombstones whose parts are gone
--    (the state the fixed function can no longer reach). The per-row child-delete
--    guard permits this (parent RECLAIMED); no audit/outbox is emitted — the
--    generation's reclaim evidence was already written exactly once at tombstone
--    time, and residual-payload deletion is the cleanup unit's evidence-free work.
--    A clean install (and any database without the stranded state) is a no-op.
-- =====================================================================
DELETE FROM mdm_delivery.delivery_snapshot_item i
 USING mdm_delivery.delivery_snapshot s
 WHERE s.tenant_id = i.tenant_id AND s.id = i.snapshot_id
   AND s.state = 'RECLAIMED'
   AND NOT EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot_part p
                    WHERE p.tenant_id = i.tenant_id AND p.snapshot_id = i.snapshot_id);
