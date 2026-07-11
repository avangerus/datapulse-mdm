-- probes-v14.sql
-- Single-connection, executable acceptance probes for migration V0014
-- (audit-5: least-privilege, universal lock-first idempotency, DB-authoritative
-- SoD, fail-closed lifecycle). Every assertion is a programmatic
-- RAISE EXCEPTION 'PROBE ... FAILED: ...' on violation; a green run under
-- \set ON_ERROR_STOP on IS the proof.
--
-- This file is section-gated: tools/probe-runner.mjs runs it once per section
-- under the ROLE connection that section requires (app_runtime / app_worker),
-- passing any fixture identifiers as psql -v variables. The concurrent probes
-- 1-4 (real two-session advisory-lock barrier) are driven from Node and live
-- in tools/probe-concurrency.mjs, not here.
--
-- Sections (selected via -v section=...):
--   probe5         (app_runtime) idempotency hash excludes request/correlation id;
--                                a different business arg under the same key -> 23505.
--   probe8_runtime (app_runtime) base golden + global worker functions are denied.
--   probe8_worker  (app_worker)  in-policy claim succeeds; out-of-policy claim -> 42501.
--   probe6         (app_runtime) SoD: a manual-override author cannot approve (42501).
--   probe7         (app_runtime) fail-closed: base version with no initiator -> 42501.
--
-- This script only calls mdm_api.* / reads catalogs; it never touches migrations.

SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery, public;
\set ON_ERROR_STOP on

SELECT :'section' = 'probe5'         AS s_probe5         \gset
SELECT :'section' = 'probe8_runtime' AS s_probe8_runtime \gset
SELECT :'section' = 'probe8_worker'  AS s_probe8_worker  \gset
SELECT :'section' = 'probe6'         AS s_probe6         \gset
SELECT :'section' = 'probe7'         AS s_probe7         \gset

-- =============================================================================
-- PROBE 5 (app_runtime): register_ingestion_batch idempotency hash excludes the
-- technical request/correlation ids, but a genuinely different business arg
-- under the same (tenant, key) collides with 23505.
-- =============================================================================
\if :s_probe5
-- audit-6: the mutation asserts the passed (tenant, actor) against the session
-- GUCs, so establish the session identity from the -v vars first.
SELECT set_config('datapulse.tenant_id', :'tenant', false),
       set_config('datapulse.actor_id', :'actor', false);
DO $probe5$
DECLARE
  v_t   uuid := current_setting('datapulse.tenant_id')::uuid;
  v_act text := mdm_security.current_actor();
  v_key uuid := gen_random_uuid();
  v_id1 uuid; v_id2 uuid; v_id3 uuid;
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE 5: request/correlation excluded from idempotency hash ===';

  -- Identical business args + key, DIFFERENT request id and correlation id.
  v_id1 := mdm_api.register_ingestion_batch(v_t, v_act, gen_random_uuid(), gen_random_uuid(), v_key, 'crm', 100, 'same business reason');
  v_id2 := mdm_api.register_ingestion_batch(v_t, v_act, gen_random_uuid(), gen_random_uuid(), v_key, 'crm', 100, 'same business reason');
  IF v_id1 IS DISTINCT FROM v_id2 THEN
    RAISE EXCEPTION 'PROBE 5 FAILED: same key + business args but different request/correlation ids did not replay (% vs %)', v_id1, v_id2;
  END IF;
  RAISE NOTICE 'PROBE 5 ok: replay across different request/correlation ids returned the same uuid (%)', v_id1;

  -- Same key, GENUINELY different business arg (reason) -> 23505.
  BEGIN
    v_id3 := mdm_api.register_ingestion_batch(v_t, v_act, gen_random_uuid(), gen_random_uuid(), v_key, 'crm', 100, 'a DIFFERENT business reason');
    RAISE EXCEPTION 'PROBE 5 FAILED: reusing the key with a different business reason should have raised 23505 (got %)', v_id3;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '23505' THEN
      RAISE EXCEPTION 'PROBE 5 FAILED: expected 23505 for a differing business arg, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE 5 ok: same key + DIFFERENT business reason correctly raised 23505 (%)', v_msg;
  END;

  RAISE NOTICE 'PROBE 5 PASS';
END
$probe5$;
\endif

-- =============================================================================
-- PROBE 8a (app_runtime): the base golden functions and the global worker
-- functions are NOT executable by app_runtime (least privilege). Each call must
-- fail with 42501 permission-denied BEFORE any business logic runs.
-- =============================================================================
\if :s_probe8_runtime
DO $probe8r$
DECLARE
  v_t uuid := gen_random_uuid();
  v_m uuid := gen_random_uuid();
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE 8a: app_runtime is denied base golden + worker functions ===';

  -- base publish_golden_record (9-arg)
  BEGIN
    PERFORM mdm_api.publish_golden_record(v_t, 'runtime', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_m, 1, 'draft', 'attempt as app_runtime');
    RAISE EXCEPTION 'PROBE 8 FAILED: app_runtime executed base publish_golden_record(9)';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('permission denied for function' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE 8 FAILED: base publish_golden_record expected 42501 permission denied, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE 8a ok: base publish_golden_record denied: %', v_msg;
  END;

  -- base calculate_golden_record (12-arg)
  BEGIN
    PERFORM mdm_api.calculate_golden_record(v_t, 'runtime', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_m, 1, '{"a":1}'::jsonb, 0.5, NULL, '[]'::jsonb, 'attempt as app_runtime');
    RAISE EXCEPTION 'PROBE 8 FAILED: app_runtime executed base calculate_golden_record(12)';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('permission denied for function' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE 8 FAILED: base calculate_golden_record(12) expected 42501 permission denied, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE 8a ok: base calculate_golden_record(12) denied: %', v_msg;
  END;

  -- claim_pipeline_events (global worker function)
  BEGIN
    PERFORM 1 FROM mdm_api.claim_pipeline_events('golden', ARRAY['source-record.received.v1'], 1);
    RAISE EXCEPTION 'PROBE 8 FAILED: app_runtime executed claim_pipeline_events';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('permission denied for function' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE 8 FAILED: claim_pipeline_events expected 42501 permission denied, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE 8a ok: claim_pipeline_events denied: %', v_msg;
  END;

  -- expire_manual_overrides (global worker function)
  BEGIN
    PERFORM mdm_api.expire_manual_overrides(10);
    RAISE EXCEPTION 'PROBE 8 FAILED: app_runtime executed expire_manual_overrides';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('permission denied for function' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE 8 FAILED: expire_manual_overrides expected 42501 permission denied, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE 8a ok: expire_manual_overrides denied: %', v_msg;
  END;

  RAISE NOTICE 'PROBE 8a PASS (all base golden + worker functions denied to app_runtime)';
END
$probe8r$;
\endif

-- =============================================================================
-- PROBE 8b (app_worker): worker least-privilege policy. app_worker CAN claim an
-- event type that its consumer policy allows (subset), and is DENIED an event
-- type outside its policy (42501 'not permitted to claim').
-- =============================================================================
\if :s_probe8_worker
DO $probe8w$
DECLARE
  v_cnt int;
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE 8b: app_worker consumer_event_policy subset enforcement ===';

  -- In-policy: 'publication' is registered for 'golden-record.published.v1'.
  SELECT count(*) INTO v_cnt
    FROM mdm_api.claim_pipeline_events('publication', ARRAY['golden-record.published.v1'], 10);
  RAISE NOTICE 'PROBE 8b ok: app_worker in-policy claim succeeded (returned % row(s), no error)', v_cnt;

  -- Out-of-policy: 'publication' is NOT registered for 'source-record.received.v1'.
  BEGIN
    PERFORM 1 FROM mdm_api.claim_pipeline_events('publication', ARRAY['source-record.received.v1'], 10);
    RAISE EXCEPTION 'PROBE 8 FAILED: app_worker claimed an out-of-policy event type';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('not permitted to claim' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE 8 FAILED: out-of-policy claim expected 42501 not-permitted, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE 8b ok: app_worker out-of-policy claim denied: %', v_msg;
  END;

  RAISE NOTICE 'PROBE 8b PASS';
END
$probe8w$;
\endif

-- =============================================================================
-- PROBE 6 (app_runtime): SoD -- an actor who authored an active manual override
-- on the master cannot record a lifecycle approval for it. The actor's role
-- binding is pre-seeded (by app_admin) so the rejection is the SoD check, not
-- the role check. Fixture ids come in as -v variables.
-- =============================================================================
\if :s_probe6
-- Fixture ids arrive as psql -v variables. psql does NOT interpolate :'var'
-- inside a dollar-quoted DO body, so we stage them into custom GUCs here (normal
-- SQL, where interpolation works) and read them with current_setting() below.
SELECT set_config('probe.tenant',       :'tenant',       false),
       set_config('probe.actor',        :'actor',        false),
       set_config('probe.master',       :'master',       false),
       set_config('probe.base_version', :'base_version', false),
       set_config('probe.event',        :'event',        false),
       set_config('probe.role',         :'role',         false);
-- audit-6: record_lifecycle_approval asserts the passed (tenant, actor) against
-- the session GUCs, so mirror the approver identity into the session here.
SELECT set_config('datapulse.tenant_id', :'tenant', false),
       set_config('datapulse.actor_id',  :'actor',  false);
DO $probe6$
DECLARE
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE 6: manual-override author cannot approve (SoD) ===';
  BEGIN
    PERFORM mdm_api.record_lifecycle_approval(
      current_setting('probe.tenant')::uuid, current_setting('probe.actor'),
      gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      current_setting('probe.master')::uuid, current_setting('probe.event'),
      current_setting('probe.base_version')::bigint, current_setting('probe.role'),
      'override author attempting to approve');
    RAISE EXCEPTION 'PROBE 6 FAILED: the manual-override author was allowed to approve the transition';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('manual-override author cannot approve' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE 6 FAILED: expected 42501 manual-override-author SoD rejection, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE 6 PASS: SoD rejected the override author: %', v_msg;
  END;
END
$probe6$;
\endif

-- =============================================================================
-- PROBE 7 (app_runtime): fail-closed -- a golden version whose
-- golden_version_origin.initiated_by is missing cannot be approved. The actor's
-- role binding is pre-seeded so the rejection is the fail-closed initiator
-- check, not the role check. Fixture ids come in as -v variables.
-- =============================================================================
\if :s_probe7
SELECT set_config('probe.tenant',       :'tenant',       false),
       set_config('probe.actor',        :'actor',        false),
       set_config('probe.master',       :'master',       false),
       set_config('probe.base_version', :'base_version', false),
       set_config('probe.event',        :'event',        false),
       set_config('probe.role',         :'role',         false);
-- audit-6: mirror the approver identity into the session GUCs (see probe6).
SELECT set_config('datapulse.tenant_id', :'tenant', false),
       set_config('datapulse.actor_id',  :'actor',  false);
DO $probe7$
DECLARE
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE 7: missing initiator blocks approval (fail-closed) ===';
  BEGIN
    PERFORM mdm_api.record_lifecycle_approval(
      current_setting('probe.tenant')::uuid, current_setting('probe.actor'),
      gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      current_setting('probe.master')::uuid, current_setting('probe.event'),
      current_setting('probe.base_version')::bigint, current_setting('probe.role'),
      'approving a version with no recorded initiator');
    RAISE EXCEPTION 'PROBE 7 FAILED: approval succeeded despite a missing origin initiator';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('has no recorded initiator' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE 7 FAILED: expected 42501 no-recorded-initiator rejection, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE 7 PASS: fail-closed rejected the missing initiator: %', v_msg;
  END;
END
$probe7$;
\endif
