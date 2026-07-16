-- =====================================================================
-- V0030 — Consumer Delivery V1: snapshot retention & garbage collection (P3-I3-S3a)
-- =====================================================================
-- Append-only over V0001..V0029 (no prior migration is edited byte-for-byte).
-- Adds the ability to reclaim the derived payload of stale published snapshots
-- while keeping an explainable metadata tombstone, correct ack/audit history and
-- correct freshness, without ever DELETEing a parent snapshot row.
--
--   * PUBLIC RETENTION GUARANTEE. Every READY snapshot is guaranteed available at
--     least until finalized_at + max(retention_min_hours, retention_multiplier x
--     targetFreshnessSeconds). That moment is PINNED at finalization into
--     delivery_snapshot.retained_at_least_until by the finalize guard, so a later
--     targetFreshness change can never shorten it retroactively. The manifest
--     publicly reports it (SnapshotManifest.retainedAtLeastUntil).
--
--   * ONE-WAY RECLAIM TOMBSTONE. A stale, unprotected snapshot transitions
--     READY -> RECLAIMED (the ONLY newly permitted UPDATE), keeping generation,
--     finalized_at, stream_sha256, counts and projection metadata byte-identical.
--     The derived delivery_snapshot_item / delivery_snapshot_part rows are then
--     DELETEd in the SAME transaction. The parent snapshot row is NEVER deleted
--     (the DELETE ban is unconditional), so delivery_ack's FK to it stays valid,
--     freshness still derives from the retained finalized_at, and the reclaim is
--     explained by audit + outbox evidence.
--
--   * PROTECTION. current, the latest-INSTALLED snapshot, the N most recent
--     "previous" generations (retention_protected_generations, default 2, an
--     internal safety buffer), and any snapshot still inside its published
--     guarantee are never reclaimed. Reclaim never happens before the published
--     retained_at_least_until.
--
--   * BOUNDED, TENANT-CORRECT JANITOR. mdm_api.reclaim_delivery_snapshots(p_limit)
--     mirrors the V0011 expire_manual_overrides sweep idiom: SECURITY DEFINER,
--     bounded p_limit (1..1000), FOR UPDATE SKIP LOCKED, one audit_event +
--     outbox_event per reclaimed generation, executable only by the
--     least-privilege app_worker pool. It takes the existing SNAP advisory lock
--     class first (never IDEM, never GOLD), so no ABBA with build / set_projection.
--     The whole call is one transaction, so a crash leaves each generation either
--     fully retained or fully reclaimed; a READY snapshot with missing parts is
--     impossible.
--
-- No new tenant table is introduced (retention lives on the existing, already
-- RLS-scoped delivery_snapshot and on the global non-tenant delivery_config), so
-- no new RLS obligation is created. app_runtime gains NO new DML.
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. Retention configuration on the global singleton delivery_config.
--    Non-tenant server-owned knobs (like part_size); app_runtime keeps SELECT
--    only. The floor formula and the protected-generation buffer live here.
-- =====================================================================
ALTER TABLE mdm_delivery.delivery_config
  ADD COLUMN retention_min_hours integer NOT NULL DEFAULT 24 CHECK (retention_min_hours >= 0),
  ADD COLUMN retention_freshness_multiplier integer NOT NULL DEFAULT 2 CHECK (retention_freshness_multiplier >= 0),
  ADD COLUMN retention_protected_generations integer NOT NULL DEFAULT 2 CHECK (retention_protected_generations >= 0);

-- =====================================================================
-- 2. The pinned public retention guarantee on each snapshot. NULL while BUILDING
--    and for legacy pre-V0030 rows until backfilled (section 6). A set value is
--    immutable (enforced by the finalize guard below).
-- =====================================================================
ALTER TABLE mdm_delivery.delivery_snapshot
  ADD COLUMN retained_at_least_until timestamptz;

-- =====================================================================
-- 3. Admit the RECLAIMED terminal state. The V0024 state CHECK is auto-named, so
--    it is located by its exact value set (never a guessed name) and replaced by a
--    superset that also permits RECLAIMED; a fail-loud RAISE fires if the expected
--    constraint is absent. The second V0024 CHECK ((READY => sha+finalized) OR
--    state<>'READY') already holds for RECLAIMED and is left untouched.
-- =====================================================================
DO $reclaim_state$
DECLARE
  v_conname text;
BEGIN
  SELECT c.conname INTO v_conname
    FROM pg_constraint c
   WHERE c.conrelid = 'mdm_delivery.delivery_snapshot'::regclass
     AND c.contype = 'c'
     AND pg_get_constraintdef(c.oid) LIKE '%BUILDING%'
     AND pg_get_constraintdef(c.oid) LIKE '%READY%'
     AND pg_get_constraintdef(c.oid) LIKE '%FAILED%';
  IF v_conname IS NULL THEN
    RAISE EXCEPTION 'V0030: expected V0024 delivery_snapshot state CHECK (BUILDING/READY/FAILED) not found';
  END IF;
  EXECUTE format('ALTER TABLE mdm_delivery.delivery_snapshot DROP CONSTRAINT %I', v_conname);
END
$reclaim_state$;

ALTER TABLE mdm_delivery.delivery_snapshot
  ADD CONSTRAINT delivery_snapshot_state_check
  CHECK (state IN ('BUILDING', 'READY', 'FAILED', 'RECLAIMED'));

-- =====================================================================
-- 4. Retention floor helper (single source of the formula). Pinned at finalization
--    from the target freshness + config AT THAT INSTANT, so a later freshness or
--    config change never shortens an already-published guarantee.
-- =====================================================================
CREATE FUNCTION mdm_delivery.snapshot_retention_floor(p_tenant_id uuid, p_subscription_id uuid, p_finalized_at timestamptz)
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
BEGIN
  IF p_finalized_at IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT target_freshness_seconds INTO v_freshness
    FROM mdm_delivery.delivery_subscription
   WHERE tenant_id = p_tenant_id AND id = p_subscription_id;
  SELECT retention_min_hours, retention_freshness_multiplier INTO v_min_hours, v_multiplier
    FROM mdm_delivery.delivery_config LIMIT 1;
  v_freshness := coalesce(v_freshness, 900);
  v_min_hours := coalesce(v_min_hours, 24);
  v_multiplier := coalesce(v_multiplier, 2);
  RETURN p_finalized_at + GREATEST(
           make_interval(hours => v_min_hours),
           make_interval(secs => (v_multiplier * v_freshness)::double precision));
END
$function$;

-- =====================================================================
-- 5. Replace the finalize guard: keep the unconditional DELETE ban and BUILDING
--    finalization, PIN the retention guarantee on BUILDING -> READY, and admit
--    exactly one new UPDATE — the one-way READY -> RECLAIMED tombstone — with every
--    immutable column preserved (only `state` changes). CREATE OR REPLACE keeps the
--    V0024 trigger binding and grants. (The V0024 body only allowed OLD.state =
--    'BUILDING'.)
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

  -- Finalization (V0024 semantics): BUILDING -> READY|FAILED, and BUILDING -> BUILDING
  -- (the build stamps cut_at/cut_snapshot while still BUILDING). On the READY
  -- finalization, pin the public retention guarantee from the freshness AT THIS INSTANT.
  IF OLD.state = 'BUILDING' THEN
    IF NEW.state = 'READY' AND NEW.finalized_at IS NOT NULL AND NEW.retained_at_least_until IS NULL THEN
      NEW.retained_at_least_until := mdm_delivery.snapshot_retention_floor(NEW.tenant_id, NEW.subscription_id, NEW.finalized_at);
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

  -- One-time retention backfill for legacy READY snapshots finalized before V0030:
  -- set retained_at_least_until from NULL to its pinned value, changing nothing else.
  -- A set value can never change again (it stays IS NOT DISTINCT in the reclaim branch).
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

  RAISE EXCEPTION 'snapshot % is finalized (%) and immutable', OLD.id, OLD.state USING ERRCODE = '55000';
END
$function$;

-- =====================================================================
-- 6. Backfill the pinned guarantee onto existing READY snapshots (populated
--    upgrade). Only retained_at_least_until changes; the finalize guard's backfill
--    branch permits exactly this NULL -> value transition, nothing else.
-- =====================================================================
UPDATE mdm_delivery.delivery_snapshot s
   SET retained_at_least_until = mdm_delivery.snapshot_retention_floor(s.tenant_id, s.subscription_id, s.finalized_at)
 WHERE s.state = 'READY' AND s.finalized_at IS NOT NULL AND s.retained_at_least_until IS NULL;

-- =====================================================================
-- 7. Narrow the item/part immutability. The V0024 immutable_delivery_snapshot_item
--    / _part triggers routed to the shared mdm_security.reject_mutation (which
--    refuses ALL UPDATE and DELETE). Replace them with a guard that still refuses
--    every UPDATE but permits a DELETE ONLY when the parent snapshot is already
--    RECLAIMED — the authorized reclaim path sets it RECLAIMED in the SAME
--    transaction before deleting. A direct child DELETE while the parent is READY
--    (even by the DB owner) is still refused. The shared reject_mutation is NOT
--    touched (other frozen tables depend on it).
-- =====================================================================
DROP TRIGGER immutable_delivery_snapshot_item ON mdm_delivery.delivery_snapshot_item;
DROP TRIGGER immutable_delivery_snapshot_part ON mdm_delivery.delivery_snapshot_part;

CREATE FUNCTION mdm_delivery.guard_snapshot_child_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, mdm_delivery
AS $function$
DECLARE
  v_state text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'mdm_delivery.% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
  END IF;
  -- DELETE: permitted ONLY once the parent snapshot has been transitioned to
  -- RECLAIMED (the authorized reclaim path does this in the same transaction).
  SELECT state INTO v_state
    FROM mdm_delivery.delivery_snapshot
   WHERE tenant_id = OLD.tenant_id AND id = OLD.snapshot_id;
  IF v_state IS DISTINCT FROM 'RECLAIMED' THEN
    RAISE EXCEPTION 'snapshot % payload is deletable only after the snapshot is RECLAIMED (parent state %)',
      OLD.snapshot_id, coalesce(v_state, '(missing)') USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END
$function$;

CREATE TRIGGER immutable_delivery_snapshot_item
  BEFORE UPDATE OR DELETE ON mdm_delivery.delivery_snapshot_item
  FOR EACH ROW EXECUTE FUNCTION mdm_delivery.guard_snapshot_child_mutation();
CREATE TRIGGER immutable_delivery_snapshot_part
  BEFORE UPDATE OR DELETE ON mdm_delivery.delivery_snapshot_part
  FOR EACH ROW EXECUTE FUNCTION mdm_delivery.guard_snapshot_child_mutation();

-- =====================================================================
-- 8. The bounded reclaim janitor (mirrors V0011 expire_manual_overrides): global,
--    cross-tenant, SECURITY DEFINER, bounded p_limit, FOR UPDATE SKIP LOCKED, one
--    audit + outbox per reclaimed generation, tenant-correct evidence. Protection:
--    current + N previous generations, the latest-INSTALLED snapshot, and anything
--    still inside its published guarantee are never reclaimed.
-- =====================================================================
CREATE FUNCTION mdm_api.reclaim_delivery_snapshots(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_snap mdm_delivery.delivery_snapshot%ROWTYPE;
  v_reclaimed integer := 0;
  v_protected integer;
  v_freed bigint;
  v_latest_installed uuid;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'invalid reclaim limit' USING ERRCODE = '22023';
  END IF;

  FOR v_snap IN
    SELECT s.*
      FROM mdm_delivery.delivery_snapshot s
     WHERE s.state = 'READY'
       AND s.retained_at_least_until IS NOT NULL
       AND clock_timestamp() >= s.retained_at_least_until
       -- recency buffer: current + N previous generations stay (there must be MORE
       -- than N strictly-newer generations for this subscription).
       AND (SELECT count(*) FROM mdm_delivery.delivery_snapshot s2
             WHERE s2.tenant_id = s.tenant_id AND s2.subscription_id = s.subscription_id
               AND s2.generation > s.generation)
           > coalesce((SELECT retention_protected_generations FROM mdm_delivery.delivery_config LIMIT 1), 2)
       -- the latest successfully INSTALLED snapshot is protected.
       AND s.id <> coalesce((
             SELECT a.snapshot_id FROM mdm_delivery.delivery_ack a
              WHERE a.tenant_id = s.tenant_id AND a.subscription_id = s.subscription_id AND a.outcome = 'INSTALLED'
              ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1),
             '00000000-0000-0000-0000-000000000000'::uuid)
     ORDER BY s.tenant_id, s.subscription_id, s.generation
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  LOOP
    -- SNAP lock (same class + key as build_delivery_snapshot / set_projection): serialize
    -- against a concurrent build/projection of THIS subscription. Taken FIRST; IDEM is never
    -- taken and GOLD is never touched, so this cannot form an ABBA cycle with those commands.
    PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', v_snap.tenant_id, 'delivery-snapshot', v_snap.subscription_id), 0));

    v_protected := coalesce((SELECT retention_protected_generations FROM mdm_delivery.delivery_config LIMIT 1), 2);
    SELECT a.snapshot_id INTO v_latest_installed
      FROM mdm_delivery.delivery_ack a
     WHERE a.tenant_id = v_snap.tenant_id AND a.subscription_id = v_snap.subscription_id AND a.outcome = 'INSTALLED'
     ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1;

    -- Re-check eligibility UNDER the lock: a build or install committed since the unlocked
    -- scan could have changed current / recency / latest-installed. If no longer eligible,
    -- leave the generation fully retained.
    IF NOT EXISTS (
      SELECT 1 FROM mdm_delivery.delivery_snapshot s
       WHERE s.tenant_id = v_snap.tenant_id AND s.id = v_snap.id
         AND s.state = 'READY'
         AND s.retained_at_least_until IS NOT NULL
         AND clock_timestamp() >= s.retained_at_least_until
         AND (SELECT count(*) FROM mdm_delivery.delivery_snapshot s2
               WHERE s2.tenant_id = s.tenant_id AND s2.subscription_id = s.subscription_id
                 AND s2.generation > s.generation) > v_protected
         AND s.id IS DISTINCT FROM v_latest_installed
    ) THEN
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

-- Least privilege: the global cross-tenant janitor runs ONLY under the app_worker
-- pool, exactly like expire_manual_overrides (never app_runtime).
REVOKE ALL ON FUNCTION mdm_api.reclaim_delivery_snapshots(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.reclaim_delivery_snapshots(integer) TO app_worker;
