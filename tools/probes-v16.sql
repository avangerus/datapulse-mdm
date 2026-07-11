-- probes-v16.sql
-- Single-connection, executable acceptance probes for migration V0016 (audit-7:
-- append-only golden-version AUTHOR SET as the SoD authority, manual-override
-- authorship bound by an immutable override_id, and a closed, mechanically-
-- evaluated blocking-quality registry covering all five rule kinds). Every
-- assertion is a programmatic RAISE EXCEPTION 'PROBE ... FAILED: ...' on
-- violation; a green run under \set ON_ERROR_STOP on IS the proof.
--
-- This file is section-gated exactly like probes-v15.sql: tools/probe-runner.mjs
-- runs it once per section under the ROLE connection that section requires,
-- passing fixture identifiers as psql -v variables.
--
-- Sections (selected via -v section=...):
--   v16_quality_kinds (app_runtime) four of the five mechanically-evaluable
--                     blocking-quality kinds (required, pattern, requiredTogether,
--                     uniqueInCluster) each really block a validationPassed-guarded
--                     transition_lifecycle call -> 55000.
--
-- The remaining kind (membershipTypeConsistent) and the two other audit-7 req #6
-- acceptance scenarios -- (a) the golden-version author set is the real contributor
-- set, not a single "most-recent-member" initiator, and (b) an override used then
-- released between the read and the calculate still binds its author -- are driven
-- directly from tools/probe-runner.mjs instead of from this file:
--   * membershipTypeConsistent needs a real mismatched-member-type cluster, which
--     add_membership's own guard (it requires every incoming member AND the target
--     master to share the call's declared entityType) makes impossible to build
--     through the normal mutation API. It can only be produced as POST-LINK data
--     drift, simulated with a direct superuser mutation of
--     source_record.canonical_entity_type -- the same technique probe 7 in
--     probe-runner.mjs uses to null golden_version_origin.initiated_by.
--   * Scenario (a) needs three DIFFERENT actor identities interleaved with real,
--     separately-committed calls, so that "the most recently ingested cluster
--     member" is a genuine wall-clock fact rather than something staged inside one
--     transaction (where transaction_timestamp() -- and hence received_at -- would
--     be identical for all three inserts). That is naturally expressed with the
--     existing per-call JS identity helpers (callFnAs/seedSourceRecord), each of
--     which is its own separate psql invocation/transaction.
--   * Scenario (b) is a short, single-actor sequence (set override -> capture id ->
--     release -> calculate with that id) that reads most clearly as a JS probe
--     alongside the existing override-authorship probe (13) it extends.

SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery, public;
\set ON_ERROR_STOP on

SELECT :'section' = 'v16_quality_kinds' AS s_quality_kinds \gset

-- =============================================================================
-- v16_quality_kinds (app_runtime): the closed, mechanically-evaluated blocking-
-- quality registry (mdm_api.evaluate_blocking_quality/4-arg) is used LIVE by
-- transition_lifecycle for a 'validationPassed'-guarded transition. Each of the
-- four kinds below is built with a genuinely violating fixture, and this section
-- PASSES only when transition_lifecycle really raises 55000 for every one of them.
-- =============================================================================
\if :s_quality_kinds
SELECT set_config('datapulse.tenant_id', :'tenant', false),
       set_config('datapulse.actor_id', :'actor', false);
DO $v16_quality_kinds$
DECLARE
  v_t uuid := current_setting('datapulse.tenant_id')::uuid;
  v_actor text := mdm_security.current_actor();
  v_def jsonb;
  v_checksum text;
  v_srv uuid;
  v_srv2 uuid;
  v_src uuid;
  v_src2 uuid;
  v_membership uuid;
  v_master uuid;
  v_prov jsonb;
  v_golden uuid;
  v_sqlstate text; v_msg text;
BEGIN
  RAISE NOTICE '=== PROBE quality-kinds: required / pattern / requiredTogether / uniqueInCluster each really block validationPassed ===';

  -- ---------------------------------------------------------------- required
  v_def := jsonb_build_object(
    'entityType', 'qk-required',
    'quality', jsonb_build_array(jsonb_build_object('kind', 'required', 'attribute', 'legalName', 'severity', 'error')),
    'approvalPolicies', jsonb_build_object('pub', jsonb_build_object('requiredRoles', jsonb_build_array('data_steward'), 'minApprovals', 1)),
    'lifecycle', jsonb_build_object(
      'initialState', 'draft', 'states', jsonb_build_array('draft', 'published'),
      'transitions', jsonb_build_array(jsonb_build_object(
        'event', 'publish', 'from', 'draft', 'to', 'published', 'approvalPolicy', 'pub',
        'guards', jsonb_build_array('validationPassed')))));
  v_checksum := encode(digest(v_def::text, 'sha256'), 'hex');
  PERFORM mdm_api.create_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-required', v_def, v_checksum, 'draft qk-required');
  PERFORM mdm_api.publish_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-required', 1, 'publish qk-required');

  v_srv := mdm_api.append_source_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 'qk-required', 'QKR-1', 'qk-required', 1,
             '{"legalName":"x"}'::jsonb, '{"legalName":"x"}'::jsonb, encode(digest('QKR-1', 'sha256'), 'hex'), 'seed source qk-required');
  SELECT id INTO v_src FROM mdm_data.source_record WHERE tenant_id = v_t AND source_system = 'crm' AND source_entity_type = 'qk-required' AND external_id = 'QKR-1';
  v_membership := mdm_api.add_membership(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-required', v_src, NULL, 'automatic', NULL, NULL, 'seed membership qk-required');
  SELECT master_entity_id INTO v_master FROM mdm_data.entity_membership WHERE tenant_id = v_t AND id = v_membership;

  -- golden payload deliberately OMITS legalName -> violates the required(error) rule.
  v_prov := jsonb_build_array(jsonb_build_object('attributePath', '/other', 'sourceRecordVersionId', v_srv, 'selectionRuleId', 'rule-1'));
  v_golden := mdm_api.calculate_golden_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 1,
                '{"other":"present"}'::jsonb, 0.9, 'draft', v_prov, '[]'::jsonb, 'seed golden violating required');

  BEGIN
    PERFORM mdm_api.transition_lifecycle(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 'publish', 1, 'attempt publish qk-required');
    RAISE EXCEPTION 'PROBE quality-required FAILED: transitioned despite a missing required attribute';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '55000' OR position('fails validation' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE quality-required FAILED: expected 55000 fails-validation, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE quality-required ok: %', v_msg;
  END;

  -- ----------------------------------------------------------------- pattern
  v_def := jsonb_build_object(
    'entityType', 'qk-pattern',
    'quality', jsonb_build_array(jsonb_build_object('kind', 'pattern', 'attribute', 'code', 'pattern', '^[0-9]+$', 'severity', 'error')),
    'approvalPolicies', jsonb_build_object('pub', jsonb_build_object('requiredRoles', jsonb_build_array('data_steward'), 'minApprovals', 1)),
    'lifecycle', jsonb_build_object(
      'initialState', 'draft', 'states', jsonb_build_array('draft', 'published'),
      'transitions', jsonb_build_array(jsonb_build_object(
        'event', 'publish', 'from', 'draft', 'to', 'published', 'approvalPolicy', 'pub',
        'guards', jsonb_build_array('validationPassed')))));
  v_checksum := encode(digest(v_def::text, 'sha256'), 'hex');
  PERFORM mdm_api.create_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-pattern', v_def, v_checksum, 'draft qk-pattern');
  PERFORM mdm_api.publish_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-pattern', 1, 'publish qk-pattern');

  v_srv := mdm_api.append_source_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 'qk-pattern', 'QKP-1', 'qk-pattern', 1,
             '{"code":"1"}'::jsonb, '{"code":"1"}'::jsonb, encode(digest('QKP-1', 'sha256'), 'hex'), 'seed source qk-pattern');
  SELECT id INTO v_src FROM mdm_data.source_record WHERE tenant_id = v_t AND source_system = 'crm' AND source_entity_type = 'qk-pattern' AND external_id = 'QKP-1';
  v_membership := mdm_api.add_membership(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-pattern', v_src, NULL, 'automatic', NULL, NULL, 'seed membership qk-pattern');
  SELECT master_entity_id INTO v_master FROM mdm_data.entity_membership WHERE tenant_id = v_t AND id = v_membership;

  -- golden payload's "code" does NOT match the pattern -> violates.
  v_prov := jsonb_build_array(jsonb_build_object('attributePath', '/code', 'sourceRecordVersionId', v_srv, 'selectionRuleId', 'rule-1'));
  v_golden := mdm_api.calculate_golden_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 1,
                '{"code":"abc"}'::jsonb, 0.9, 'draft', v_prov, '[]'::jsonb, 'seed golden violating pattern');

  BEGIN
    PERFORM mdm_api.transition_lifecycle(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 'publish', 1, 'attempt publish qk-pattern');
    RAISE EXCEPTION 'PROBE quality-pattern FAILED: transitioned despite a pattern-violating attribute';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '55000' OR position('fails validation' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE quality-pattern FAILED: expected 55000 fails-validation, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE quality-pattern ok: %', v_msg;
  END;

  -- --------------------------------------------------------- requiredTogether
  v_def := jsonb_build_object(
    'entityType', 'qk-requiredtogether',
    'quality', jsonb_build_array(jsonb_build_object('kind', 'requiredTogether', 'attributes', jsonb_build_array('x', 'y'), 'severity', 'error')),
    'approvalPolicies', jsonb_build_object('pub', jsonb_build_object('requiredRoles', jsonb_build_array('data_steward'), 'minApprovals', 1)),
    'lifecycle', jsonb_build_object(
      'initialState', 'draft', 'states', jsonb_build_array('draft', 'published'),
      'transitions', jsonb_build_array(jsonb_build_object(
        'event', 'publish', 'from', 'draft', 'to', 'published', 'approvalPolicy', 'pub',
        'guards', jsonb_build_array('validationPassed')))));
  v_checksum := encode(digest(v_def::text, 'sha256'), 'hex');
  PERFORM mdm_api.create_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-requiredtogether', v_def, v_checksum, 'draft qk-requiredtogether');
  PERFORM mdm_api.publish_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-requiredtogether', 1, 'publish qk-requiredtogether');

  v_srv := mdm_api.append_source_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 'qk-requiredtogether', 'QKT-1', 'qk-requiredtogether', 1,
             '{"x":"1"}'::jsonb, '{"x":"1"}'::jsonb, encode(digest('QKT-1', 'sha256'), 'hex'), 'seed source qk-requiredtogether');
  SELECT id INTO v_src FROM mdm_data.source_record WHERE tenant_id = v_t AND source_system = 'crm' AND source_entity_type = 'qk-requiredtogether' AND external_id = 'QKT-1';
  v_membership := mdm_api.add_membership(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-requiredtogether', v_src, NULL, 'automatic', NULL, NULL, 'seed membership qk-requiredtogether');
  SELECT master_entity_id INTO v_master FROM mdm_data.entity_membership WHERE tenant_id = v_t AND id = v_membership;

  -- golden payload has x but NOT y -> violates requiredTogether.
  v_prov := jsonb_build_array(jsonb_build_object('attributePath', '/x', 'sourceRecordVersionId', v_srv, 'selectionRuleId', 'rule-1'));
  v_golden := mdm_api.calculate_golden_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 1,
                '{"x":"1"}'::jsonb, 0.9, 'draft', v_prov, '[]'::jsonb, 'seed golden violating requiredTogether');

  BEGIN
    PERFORM mdm_api.transition_lifecycle(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 'publish', 1, 'attempt publish qk-requiredtogether');
    RAISE EXCEPTION 'PROBE quality-requiredTogether FAILED: transitioned despite an unpaired requiredTogether attribute';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '55000' OR position('fails validation' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE quality-requiredTogether FAILED: expected 55000 fails-validation, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE quality-requiredTogether ok: %', v_msg;
  END;

  -- ------------------------------------------------------------ uniqueInCluster
  v_def := jsonb_build_object(
    'entityType', 'qk-uniqueincluster',
    'quality', jsonb_build_array(jsonb_build_object('kind', 'uniqueInCluster', 'attribute', 'taxId', 'severity', 'error')),
    'approvalPolicies', jsonb_build_object('pub', jsonb_build_object('requiredRoles', jsonb_build_array('data_steward'), 'minApprovals', 1)),
    'lifecycle', jsonb_build_object(
      'initialState', 'draft', 'states', jsonb_build_array('draft', 'published'),
      'transitions', jsonb_build_array(jsonb_build_object(
        'event', 'publish', 'from', 'draft', 'to', 'published', 'approvalPolicy', 'pub',
        'guards', jsonb_build_array('validationPassed')))));
  v_checksum := encode(digest(v_def::text, 'sha256'), 'hex');
  PERFORM mdm_api.create_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-uniqueincluster', v_def, v_checksum, 'draft qk-uniqueincluster');
  PERFORM mdm_api.publish_model_version(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-uniqueincluster', 1, 'publish qk-uniqueincluster');

  -- Two ACTIVE cluster members with CONFLICTING taxId values in their latest
  -- source_record_version.normalized_payload -> uniqueInCluster is violated.
  v_srv := mdm_api.append_source_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 'qk-uniqueincluster', 'QKU-1', 'qk-uniqueincluster', 1,
             '{"taxId":"111"}'::jsonb, '{"taxId":"111"}'::jsonb, encode(digest('QKU-1', 'sha256'), 'hex'), 'seed source qk-uniqueincluster member 1');
  SELECT id INTO v_src FROM mdm_data.source_record WHERE tenant_id = v_t AND source_system = 'crm' AND source_entity_type = 'qk-uniqueincluster' AND external_id = 'QKU-1';
  v_membership := mdm_api.add_membership(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-uniqueincluster', v_src, NULL, 'automatic', NULL, NULL, 'seed membership qk-uniqueincluster member 1');
  SELECT master_entity_id INTO v_master FROM mdm_data.entity_membership WHERE tenant_id = v_t AND id = v_membership;

  v_srv2 := mdm_api.append_source_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 'qk-uniqueincluster', 'QKU-2', 'qk-uniqueincluster', 1,
             '{"taxId":"222"}'::jsonb, '{"taxId":"222"}'::jsonb, encode(digest('QKU-2', 'sha256'), 'hex'), 'seed source qk-uniqueincluster member 2');
  SELECT id INTO v_src2 FROM mdm_data.source_record WHERE tenant_id = v_t AND source_system = 'crm' AND source_entity_type = 'qk-uniqueincluster' AND external_id = 'QKU-2';
  PERFORM mdm_api.add_membership(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'qk-uniqueincluster', v_src2, v_master, 'automatic', NULL, NULL, 'seed membership qk-uniqueincluster member 2');

  v_prov := jsonb_build_array(jsonb_build_object('attributePath', '/legalName', 'sourceRecordVersionId', v_srv, 'selectionRuleId', 'rule-1'));
  v_golden := mdm_api.calculate_golden_record(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 1,
                '{"legalName":"ACME"}'::jsonb, 0.9, 'draft', v_prov, '[]'::jsonb, 'seed golden violating uniqueInCluster');

  BEGIN
    PERFORM mdm_api.transition_lifecycle(v_t, v_actor, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_master, 'publish', 1, 'attempt publish qk-uniqueincluster');
    RAISE EXCEPTION 'PROBE quality-uniqueInCluster FAILED: transitioned despite conflicting cluster values for a unique attribute';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    IF v_sqlstate <> '55000' OR position('fails validation' in v_msg) = 0 THEN
      RAISE EXCEPTION 'PROBE quality-uniqueInCluster FAILED: expected 55000 fails-validation, got % (%)', v_sqlstate, v_msg;
    END IF;
    RAISE NOTICE 'PROBE quality-uniqueInCluster ok: %', v_msg;
  END;

  RAISE NOTICE 'PROBE quality-kinds PASS';
END
$v16_quality_kinds$;
\endif
