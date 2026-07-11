-- probes-v15.sql
-- Single-connection, executable acceptance probes for migration V0015 (audit-6:
-- explicit identity trust boundary, closed lifecycle-guard registry, live
-- validationPassed evaluation, worker-boundary delivery attempts). Every
-- assertion is a programmatic RAISE EXCEPTION 'PROBE ... FAILED: ...' on
-- violation; a green run under \set ON_ERROR_STOP on IS the proof.
--
-- audit-6 identity contract: mutation functions no longer self-set the session
-- GUCs; they assert the passed (tenant, actor) against them. Each section that
-- calls a mutation therefore establishes the session identity from its -v vars
-- (datapulse.tenant_id / datapulse.actor_id) before driving the scenario.
--
-- This file is section-gated: tools/probe-runner.mjs runs it once per section
-- under the ROLE connection that section requires, passing fixture identifiers
-- as psql -v variables.
--
-- Sections (selected via -v section=...):
--   v15_identity         (app_runtime) identity assert: mismatch + missing context -> 42501.
--   v15_guard            (app_runtime) publishing a model with an unknown guard -> 22023.
--   v15_validation       (app_runtime) validationPassed live evaluation blocks -> 55000.
--   v15_delivery_runtime (app_runtime) record_delivery_attempt denied to runtime -> 42501.
--   v15_delivery_worker  (app_worker)  worker delivery: valid pair ok; unknown event 22023;
--                                      out-of-policy (consumer,event_type) -> 42501.

SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery, public;
\set ON_ERROR_STOP on

SELECT :'section' = 'v15_identity'         AS s_identity         \gset
SELECT :'section' = 'v15_guard'            AS s_guard            \gset
SELECT :'section' = 'v15_validation'       AS s_validation       \gset
SELECT :'section' = 'v15_delivery_runtime' AS s_delivery_runtime \gset
SELECT :'section' = 'v15_delivery_worker'  AS s_delivery_worker  \gset

-- =============================================================================
-- v15_identity (app_runtime): the DB is authoritative for role bindings, NOT for
-- identity. A mutation passing a p_actor_id that differs from the authenticated
-- session GUC is rejected 42501; a mutation with NO session actor context at all
-- is likewise rejected 42501 (context required).
-- =============================================================================
\if :s_identity
SELECT set_config('datapulse.tenant_id', :'tenant', false),
       set_config('datapulse.actor_id', 'alice', false);
DO $v15_identity$
DECLARE
  v_t uuid := current_setting('datapulse.tenant_id')::uuid;
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE identity: passed actor must match the session identity ===';

  -- Session actor is 'alice'; the mutation passes p_actor_id='mallory'.
  BEGIN
    PERFORM mdm_api.register_ingestion_batch(v_t, 'mallory', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 10, 'identity mismatch attempt');
    RAISE EXCEPTION 'PROBE identity FAILED: a mismatched p_actor_id was accepted';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('does not match the authenticated session identity' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE identity FAILED: expected 42501 identity-mismatch, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE identity ok: mismatched actor rejected: %', v_msg;
  END;

  -- No session actor context at all -> current_actor() is unresolved -> 42501.
  PERFORM set_config('datapulse.actor_id', '', false);
  BEGIN
    PERFORM mdm_api.register_ingestion_batch(v_t, 'alice', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 10, 'missing context attempt');
    RAISE EXCEPTION 'PROBE identity FAILED: a mutation ran with no session actor context';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('actor context is required' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE identity FAILED: expected 42501 actor-context-required, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE identity ok: missing actor context rejected: %', v_msg;
  END;

  RAISE NOTICE 'PROBE identity PASS';
END
$v15_identity$;
\endif

-- =============================================================================
-- v15_guard (app_runtime): closed lifecycle-guard registry. A model draft whose
-- transition declares a guard outside the registry (frobnicate) can be drafted
-- but CANNOT be published: publish_model_version raises 22023 'unknown lifecycle
-- guard'.
-- =============================================================================
\if :s_guard
SELECT set_config('datapulse.tenant_id', :'tenant', false),
       set_config('datapulse.actor_id', :'actor', false);
DO $v15_guard$
DECLARE
  v_t uuid := current_setting('datapulse.tenant_id')::uuid;
  v_actor text := mdm_security.current_actor();
  v_def jsonb;
  v_checksum text;
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE guard: an unknown lifecycle guard blocks publication ===';
  v_def := jsonb_build_object(
    'entityType', 'gadget',
    'approvalPolicies', jsonb_build_object('pub', jsonb_build_object('requiredRoles', jsonb_build_array('data_steward'), 'minApprovals', 1)),
    'lifecycle', jsonb_build_object(
      'initialState', 'draft', 'states', jsonb_build_array('draft', 'published'),
      'transitions', jsonb_build_array(jsonb_build_object(
        'event', 'publish', 'from', 'draft', 'to', 'published', 'approvalPolicy', 'pub',
        'guards', jsonb_build_array('frobnicate')))));
  v_checksum := encode(digest(v_def::text, 'sha256'), 'hex');

  PERFORM mdm_api.create_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'guard-model', v_def, v_checksum, 'draft with unknown guard');

  BEGIN
    PERFORM mdm_api.publish_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'guard-model', 1, 'publish attempt');
    RAISE EXCEPTION 'PROBE guard FAILED: a model with an unknown guard was published';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '22023' OR position('unknown lifecycle guard' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE guard FAILED: expected 22023 unknown-guard, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE guard PASS: unknown guard rejected: %', v_msg;
  END;
END
$v15_guard$;
\endif

-- =============================================================================
-- v15_validation (app_runtime): validationPassed is a LIVE evaluation of the
-- CURRENT golden payload against the published model's blocking quality rules,
-- not a stored flag. A golden version whose payload violates a required(error)
-- rule cannot make a validationPassed-guarded transition -> 55000.
-- =============================================================================
\if :s_validation
SELECT set_config('datapulse.tenant_id', :'tenant', false),
       set_config('datapulse.actor_id', :'actor', false);
DO $v15_validation$
DECLARE
  v_t uuid := current_setting('datapulse.tenant_id')::uuid;
  v_actor text := mdm_security.current_actor();
  v_def jsonb;
  v_checksum text;
  v_srv uuid;
  v_src uuid;
  v_master uuid;
  v_membership uuid;
  v_golden uuid;
  v_prov jsonb;
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE validation: validationPassed evaluates the current payload live ===';
  v_def := jsonb_build_object(
    'entityType', 'widget',
    'quality', jsonb_build_array(jsonb_build_object('kind', 'required', 'attribute', 'legalName', 'severity', 'error')),
    'approvalPolicies', jsonb_build_object('pub', jsonb_build_object('requiredRoles', jsonb_build_array('data_steward'), 'minApprovals', 1)),
    'lifecycle', jsonb_build_object(
      'initialState', 'draft', 'states', jsonb_build_array('draft', 'published'),
      'transitions', jsonb_build_array(jsonb_build_object(
        'event', 'publish', 'from', 'draft', 'to', 'published', 'approvalPolicy', 'pub',
        'guards', jsonb_build_array('validationPassed')))));
  v_checksum := encode(digest(v_def::text, 'sha256'), 'hex');

  PERFORM mdm_api.create_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'val-model', v_def, v_checksum, 'draft val model');
  PERFORM mdm_api.publish_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'val-model', 1, 'publish val model');

  v_srv := mdm_api.append_source_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 'widget', 'VAL-1', 'widget', 1,
             '{"legalName":"x"}'::jsonb, '{"legalName":"x"}'::jsonb, encode(digest('VAL-1', 'sha256'), 'hex'), 'seed source');
  SELECT id INTO v_src FROM mdm_data.source_record WHERE tenant_id = v_t AND source_system = 'crm' AND source_entity_type = 'widget' AND external_id = 'VAL-1';
  v_membership := mdm_api.add_membership(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'widget', v_src, NULL, 'automatic', NULL, NULL, 'seed membership');
  SELECT master_entity_id INTO v_master FROM mdm_data.entity_membership WHERE tenant_id = v_t AND id = v_membership;

  -- Golden payload deliberately OMITS legalName -> violates the required(error) rule.
  v_prov := jsonb_build_array(jsonb_build_object('attributePath', '/other', 'sourceRecordVersionId', v_srv, 'selectionRuleId', 'rule-1'));
  v_golden := mdm_api.calculate_golden_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 1,
                '{"other":"present"}'::jsonb, 0.9, 'draft', v_prov, '[]'::jsonb, 'seed golden violating quality');

  BEGIN
    PERFORM mdm_api.transition_lifecycle(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 'publish', 1, 'transition attempt');
    RAISE EXCEPTION 'PROBE validation FAILED: a quality-violating golden version transitioned';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '55000' OR position('fails validation' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE validation FAILED: expected 55000 fails-validation, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE validation PASS: live validationPassed blocked the transition: %', v_msg;
  END;
END
$v15_validation$;
\endif

-- =============================================================================
-- v15_delivery_runtime (app_runtime): record_delivery_attempt is a worker-only
-- function; app_runtime's EXECUTE was revoked -> 42501 permission denied.
-- =============================================================================
\if :s_delivery_runtime
SELECT set_config('probe.tenant', :'tenant', false);
DO $v15_delivery_runtime$
DECLARE
  v_t uuid := current_setting('probe.tenant')::uuid;
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE delivery(runtime): app_runtime is denied record_delivery_attempt ===';
  BEGIN
    PERFORM mdm_api.record_delivery_attempt(v_t, gen_random_uuid(), 'matching', 'delivered', NULL);
    RAISE EXCEPTION 'PROBE delivery(runtime) FAILED: app_runtime executed record_delivery_attempt';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('permission denied for function' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE delivery(runtime) FAILED: expected 42501 permission denied, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE delivery(runtime) PASS: %', v_msg;
  END;
END
$v15_delivery_runtime$;
\endif

-- =============================================================================
-- v15_delivery_worker (app_worker): the worker CAN acknowledge a (consumer,
-- event_type) pair that consumer_event_policy permits; an unknown event_id is
-- 22023; a (consumer, event_type) pair NOT in policy is 42501. The event_id is a
-- real outbox_event (of type source-record.received.v1) seeded by the runner.
-- =============================================================================
\if :s_delivery_worker
SELECT set_config('probe.tenant', :'tenant', false),
       set_config('probe.event_id', :'event_id', false);
DO $v15_delivery_worker$
DECLARE
  v_t uuid := current_setting('probe.tenant')::uuid;
  v_event uuid := current_setting('probe.event_id')::uuid;
  v_id uuid;
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE delivery(worker): consumer_event_policy boundary ===';

  -- Valid: 'matching' is permitted for 'source-record.received.v1'.
  v_id := mdm_api.record_delivery_attempt(v_t, v_event, 'matching', 'delivered', NULL);
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'PROBE delivery(worker) FAILED: valid (consumer,event) pair returned NULL';
  END IF;
  RAISE NOTICE 'PROBE delivery(worker) ok: valid pair acknowledged (attempt %)', v_id;

  -- Unknown event_id -> 22023.
  BEGIN
    PERFORM mdm_api.record_delivery_attempt(v_t, gen_random_uuid(), 'matching', 'delivered', NULL);
    RAISE EXCEPTION 'PROBE delivery(worker) FAILED: an unknown event_id was accepted';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '22023' OR position('unknown outbox event' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE delivery(worker) FAILED: expected 22023 unknown-event, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE delivery(worker) ok: unknown event rejected: %', v_msg;
  END;

  -- Out-of-policy pair: 'publication' is NOT permitted for 'source-record.received.v1'.
  BEGIN
    PERFORM mdm_api.record_delivery_attempt(v_t, v_event, 'publication', 'delivered', NULL);
    RAISE EXCEPTION 'PROBE delivery(worker) FAILED: an out-of-policy consumer acknowledged the event';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '42501' OR position('not permitted to acknowledge' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE delivery(worker) FAILED: expected 42501 not-permitted, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE delivery(worker) PASS: out-of-policy pair rejected: %', v_msg;
  END;
END
$v15_delivery_worker$;
\endif
