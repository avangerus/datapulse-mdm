-- probes-v13.sql
-- Executable negative/positive probes proving migration V0013 closed the
-- audited security/correctness bypasses (A0-A5). Runs start-to-finish on a
-- database with V0001..V0013 applied. A green run (exit 0 under
-- ON_ERROR_STOP=1) is the proof; every assertion is a programmatic
-- RAISE EXCEPTION 'PROBE FAILED: ...' on violation.
--
-- This script only INSERTs/calls; it never touches database/migrations/*.

SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery, public;

\set ON_ERROR_STOP on

-- =============================================================================
-- PROBE 1: composite receipt PK / cross-tenant isolation (A0)
-- =============================================================================
DO $probe1$
DECLARE
  v_key uuid := gen_random_uuid();
  v_t1  uuid := gen_random_uuid();
  v_t2  uuid := gen_random_uuid();
  v_count int;
  v_sqlstate text;
BEGIN
  RAISE NOTICE '=== PROBE 1: composite receipt PK / cross-tenant isolation ===';

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (v_key, v_t1, encode(digest('probe1-a', 'sha256'), 'hex'), 'probe-test', gen_random_uuid(), transaction_timestamp());
  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (v_key, v_t2, encode(digest('probe1-b', 'sha256'), 'hex'), 'probe-test', gen_random_uuid(), transaction_timestamp());

  SELECT count(*) INTO v_count FROM mdm_delivery.command_receipt WHERE idempotency_key = v_key;
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'PROBE FAILED: expected 2 receipts to coexist across tenants for the same idempotency_key, got %', v_count;
  END IF;
  RAISE NOTICE 'OK: two command_receipt rows coexist across tenants for the same idempotency_key (count=%)', v_count;

  BEGIN
    INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
    VALUES (v_key, v_t1, encode(digest('probe1-c', 'sha256'), 'hex'), 'probe-test', gen_random_uuid(), transaction_timestamp());
    RAISE EXCEPTION 'PROBE FAILED: duplicate (tenant_id, idempotency_key) insert should have raised unique_violation';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '23505' THEN
      RAISE EXCEPTION 'PROBE FAILED: expected SQLSTATE 23505 on duplicate (tenant_id, idempotency_key), got % (%)', v_sqlstate, SQLERRM;
    END IF;
    RAISE NOTICE 'OK: duplicate (tenant_id, idempotency_key) correctly raised 23505 unique_violation';
  END;
END
$probe1$;

-- =============================================================================
-- PROBES 2, 3, 6: calculate_golden_record(13) idempotency + publish_change_request(12)
-- run-scoped binding + golden_version_origin lineage (A1 / A2 / A3).
-- These share tenant/master fixtures, so they run in a single block.
-- =============================================================================
DO $probes236$
DECLARE
  v_t2 uuid := gen_random_uuid();

  v_def_good jsonb := '{
    "entityType": "widget",
    "approvalPolicies": { "reviewPolicy": { "requiredRoles": ["data_steward"], "minApprovals": 1 } },
    "lifecycle": {
      "initialState": "draft",
      "states": ["draft", "review", "approved"],
      "transitions": [
        { "event": "submit",  "from": "draft",  "to": "review",   "approvalPolicy": "reviewPolicy" },
        { "event": "approve", "from": "review", "to": "approved", "approvalPolicy": "reviewPolicy" }
      ]
    }
  }'::jsonb;

  v_model_v1 uuid; v_model_v2 uuid;
  v_srv_id uuid; v_sr_id uuid;
  v_srv2_id uuid; v_sr2_id uuid;
  v_membership_id uuid; v_master uuid;
  v_membership2_id uuid; v_master2b uuid;
  v_provenance jsonb;
  v_idem_calc uuid := gen_random_uuid();
  v_golden1 uuid; v_golden2 uuid; v_golden3 uuid;
  v_issue_v1 jsonb; v_issue_v2 jsonb;
  v_gr_count int; v_origin_count int;
  v_cr_id uuid; v_cr2_id uuid;
  v_issue2b_id uuid;
  v_sqlstate text;
  v_initiated_via text; v_initiated_by text;
  v_run_id uuid; v_run_golden uuid;
  v_2b_golden uuid; v_2b_run uuid;
BEGIN
  RAISE NOTICE '=== PROBES 2/3/6: fixtures (model, source record, master) ===';

  v_model_v1 := mdm_api.create_model_version(v_t2, 'model-author', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'widget-model', v_def_good, encode(digest(v_def_good::text, 'sha256'), 'hex'), 'initial draft');
  v_model_v2 := mdm_api.publish_model_version(v_t2, 'model-author', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'widget-model', 1, 'publish v1');

  v_srv_id := mdm_api.append_source_record(v_t2, 'ingest-bot', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'erp', 'widget-src', 'SR-1', 'widget', 1, '{"a":1}'::jsonb, '{"a":1}'::jsonb,
      encode(digest('sr-1-payload', 'sha256'), 'hex'), 'ingest SR-1');
  SELECT source_record_id INTO v_sr_id FROM mdm_data.source_record_version WHERE tenant_id = v_t2 AND id = v_srv_id;

  v_membership_id := mdm_api.add_membership(v_t2, 'linker-1', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'widget', v_sr_id, NULL, 'automatic', NULL, NULL, 'initial link');
  SELECT master_entity_id INTO v_master FROM mdm_data.entity_membership WHERE tenant_id = v_t2 AND id = v_membership_id;

  v_provenance := jsonb_build_array(jsonb_build_object('attributePath', '/a', 'sourceRecordVersionId', v_srv_id::text, 'selectionRuleId', 'rule-1'));
  v_issue_v1 := '[{"ruleId":"r1","severity":"warning","message":"initial issue"}]'::jsonb;
  v_issue_v2 := '[{"ruleId":"r1","severity":"warning","message":"initial issue"},{"ruleId":"r2","severity":"error","message":"different set"}]'::jsonb;

  RAISE NOTICE '=== PROBE 2: calculate_golden_record(13) fail-closed idempotency ===';

  v_golden1 := mdm_api.calculate_golden_record(v_t2, 'calc-actor', gen_random_uuid(), gen_random_uuid(), v_idem_calc,
      v_master, 1, '{"a":1}'::jsonb, 0.9000, 'draft', v_provenance, v_issue_v1, 'calc reason');

  v_golden2 := mdm_api.calculate_golden_record(v_t2, 'calc-actor', gen_random_uuid(), gen_random_uuid(), v_idem_calc,
      v_master, 1, '{"a":1}'::jsonb, 0.9000, 'draft', v_provenance, v_issue_v1, 'calc reason');

  IF v_golden1 <> v_golden2 THEN
    RAISE EXCEPTION 'PROBE FAILED: replaying calculate_golden_record(13) with the same idempotency key and identical args returned different ids (% vs %)', v_golden1, v_golden2;
  END IF;
  RAISE NOTICE 'OK: replay with same key + identical args returned the same golden id (%)', v_golden1;

  SELECT count(*) INTO v_gr_count FROM mdm_data.golden_record_version WHERE tenant_id = v_t2 AND master_entity_id = v_master;
  IF v_gr_count <> 1 THEN
    RAISE EXCEPTION 'PROBE FAILED: expected exactly ONE golden_record_version for master % after replay, got %', v_master, v_gr_count;
  END IF;
  RAISE NOTICE 'OK: exactly one golden_record_version row exists for the master after the replay (count=%)', v_gr_count;

  SELECT count(*) INTO v_origin_count FROM mdm_audit.golden_version_origin WHERE tenant_id = v_t2 AND golden_record_version_id = v_golden1;
  IF v_origin_count <> 1 THEN
    RAISE EXCEPTION 'PROBE FAILED: expected exactly ONE golden_version_origin row for golden %, got %', v_golden1, v_origin_count;
  END IF;
  RAISE NOTICE 'OK: exactly one golden_version_origin row exists for the golden version (count=%)', v_origin_count;

  BEGIN
    PERFORM mdm_api.calculate_golden_record(v_t2, 'calc-actor', gen_random_uuid(), gen_random_uuid(), v_idem_calc,
        v_master, 1, '{"a":1}'::jsonb, 0.9000, 'draft', v_provenance, v_issue_v2, 'calc reason');
    RAISE EXCEPTION 'PROBE FAILED: replaying calculate_golden_record(13) with the same idempotency key but different p_issues should have raised 23505';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '23505' THEN
      RAISE EXCEPTION 'PROBE FAILED: expected SQLSTATE 23505 for reused key with different p_issues, got % (%)', v_sqlstate, SQLERRM;
    END IF;
    RAISE NOTICE 'OK: reusing the idempotency key with a DIFFERENT p_issues payload correctly raised 23505';
  END;

  -- Cross-operation collision: same key, different command_type (publish_change_request(12)).
  -- publish_change_request(12) requires an existing change_request row before it even
  -- reaches the idempotency check, so create one first (status is irrelevant to this test).
  v_cr_id := mdm_api.create_change_request(v_t2, 'cr-requester-x', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      v_master, 1, '[{"op":"replace","path":"/a","value":99}]'::jsonb, 'helper CR for cross-op idempotency test');

  BEGIN
    PERFORM mdm_api.publish_change_request(v_t2, 'pub-actor-x', gen_random_uuid(), gen_random_uuid(), v_idem_calc,
        v_cr_id, '{"a":99}'::jsonb, v_provenance, 0.9000, 'draft', v_issue_v1, 'cross-op reuse');
    RAISE EXCEPTION 'PROBE FAILED: reusing the calculate_golden_record idempotency key on publish_change_request(12) should have raised 23505';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '23505' THEN
      RAISE EXCEPTION 'PROBE FAILED: expected SQLSTATE 23505 for cross-operation command_type mismatch, got % (%)', v_sqlstate, SQLERRM;
    END IF;
    RAISE NOTICE 'OK: reusing the same idempotency key across a DIFFERENT command_type (publish-change-request-issues vs calculate-golden-record-issues) correctly raised 23505';
  END;

  RAISE NOTICE '=== PROBE 3: publish_change_request(12) run-scoped issue binding ===';

  -- Second, unrelated master entity carrying a validation_issue with golden_record_version_id = NULL.
  v_srv2_id := mdm_api.append_source_record(v_t2, 'ingest-bot', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'erp', 'widget-src', 'SR-2', 'widget', 1, '{"b":1}'::jsonb, '{"b":1}'::jsonb,
      encode(digest('sr-2-payload', 'sha256'), 'hex'), 'ingest SR-2');
  SELECT source_record_id INTO v_sr2_id FROM mdm_data.source_record_version WHERE tenant_id = v_t2 AND id = v_srv2_id;
  v_membership2_id := mdm_api.add_membership(v_t2, 'linker-1', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'widget', v_sr2_id, NULL, 'automatic', NULL, NULL, 'unrelated second master');
  SELECT master_entity_id INTO v_master2b FROM mdm_data.entity_membership WHERE tenant_id = v_t2 AND id = v_membership2_id;

  v_issue2b_id := gen_random_uuid();
  INSERT INTO mdm_data.validation_issue(id, tenant_id, master_entity_id, rule_id, attribute_path, severity, message, status, created_at, golden_record_version_id, validation_run_id)
  VALUES (v_issue2b_id, v_t2, v_master2b, 'unrelated-rule', NULL, 'warning', 'unrelated issue, must stay untouched', 'open', transaction_timestamp(), NULL, NULL);

  -- Approved change request against the FIRST entity (v_master).
  v_cr2_id := mdm_api.create_change_request(v_t2, 'cr-requester-2', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      v_master, 1, '[{"op":"replace","path":"/a","value":2}]'::jsonb, 'CR for run-scoped binding probe');
  PERFORM mdm_api.transition_change_request(v_t2, 'cr-requester-2', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_cr2_id, 'submit', 'submit for review');
  PERFORM mdm_api.transition_change_request(v_t2, 'cr-approver-2', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), v_cr2_id, 'approve', 'approve CR');

  -- Re-report the SAME rule (r1) that already exists (unchanged) on v_master; this is the
  -- "run's issue" whose golden_record_version_id must land on the NEW golden version.
  v_golden3 := mdm_api.publish_change_request(v_t2, 'cr-approver-2', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      v_cr2_id, '{"a":2}'::jsonb, v_provenance, 0.9500, 'draft', v_issue_v1, 'publish with re-validation');

  SELECT golden_record_version_id, validation_run_id INTO v_run_golden, v_run_id
    FROM mdm_data.validation_issue
   WHERE tenant_id = v_t2 AND master_entity_id = v_master AND rule_id = 'r1' AND status = 'open';

  IF v_run_id IS NULL THEN
    RAISE EXCEPTION 'PROBE FAILED: the re-reported issue on the FIRST entity should have a non-null validation_run_id after publish';
  END IF;
  IF v_run_golden IS DISTINCT FROM v_golden3 THEN
    RAISE EXCEPTION 'PROBE FAILED: the re-reported issue''s golden_record_version_id (%) should equal the newly published golden id (%)', v_run_golden, v_golden3;
  END IF;
  RAISE NOTICE 'OK: the FIRST entity''s re-reported issue got validation_run_id=% and golden_record_version_id=% (the new golden)', v_run_id, v_run_golden;

  SELECT golden_record_version_id, validation_run_id INTO v_2b_golden, v_2b_run
    FROM mdm_data.validation_issue WHERE id = v_issue2b_id;
  IF v_2b_golden IS NOT NULL THEN
    RAISE EXCEPTION 'PROBE FAILED: the SECOND (unrelated) entity''s issue golden_record_version_id was mutated to % by an unrelated publish -- run-scoped binding is broken', v_2b_golden;
  END IF;
  RAISE NOTICE 'OK: the SECOND (unrelated) entity''s issue is untouched (golden_record_version_id still NULL, validation_run_id=%)', v_2b_run;

  RAISE NOTICE '=== PROBE 6: golden_version_origin real-author lineage ===';

  SELECT initiated_via, initiated_by INTO v_initiated_via, v_initiated_by
    FROM mdm_audit.golden_version_origin WHERE tenant_id = v_t2 AND golden_record_version_id = v_golden1;
  IF v_initiated_via IS DISTINCT FROM 'recalculation' OR v_initiated_by IS DISTINCT FROM 'ingest-bot' THEN
    RAISE EXCEPTION 'PROBE FAILED: expected origin (recalculation, ingest-bot) for golden %, got (%, %)', v_golden1, v_initiated_via, v_initiated_by;
  END IF;
  RAISE NOTICE 'OK: calculate_golden_record origin recorded initiated_via=recalculation, initiated_by=% (the source''s ingested_by)', v_initiated_by;

  SELECT initiated_via, initiated_by INTO v_initiated_via, v_initiated_by
    FROM mdm_audit.golden_version_origin WHERE tenant_id = v_t2 AND golden_record_version_id = v_golden3;
  IF v_initiated_via IS DISTINCT FROM 'change-request' OR v_initiated_by IS DISTINCT FROM 'cr-requester-2' THEN
    RAISE EXCEPTION 'PROBE FAILED: expected origin (change-request, cr-requester-2) for golden %, got (%, %)', v_golden3, v_initiated_via, v_initiated_by;
  END IF;
  RAISE NOTICE 'OK: publish_change_request origin recorded initiated_via=change-request, initiated_by=% (the change_request.requested_by, not the publisher)', v_initiated_by;
END
$probes236$;

-- =============================================================================
-- PROBE 4: model / approval boundary (A5)
-- =============================================================================
DO $probe4$
DECLARE
  v_t4 uuid := gen_random_uuid();

  v_def_good jsonb := '{
    "entityType": "widget",
    "approvalPolicies": { "reviewPolicy": { "requiredRoles": ["data_steward"], "minApprovals": 1 } },
    "lifecycle": {
      "initialState": "draft",
      "states": ["draft", "review", "approved"],
      "transitions": [
        { "event": "submit",  "from": "draft",  "to": "review",   "approvalPolicy": "reviewPolicy" },
        { "event": "approve", "from": "review", "to": "approved", "approvalPolicy": "reviewPolicy" }
      ]
    }
  }'::jsonb;

  v_def_bad jsonb := '{
    "entityType": "widget",
    "approvalPolicies": { "reviewPolicy": { "requiredRoles": ["data_steward"], "minApprovals": 1 } },
    "lifecycle": {
      "initialState": "draft",
      "states": ["draft", "review", "approved"],
      "transitions": [
        { "event": "submit", "from": "draft", "to": "review", "approvalPolicy": "ghostPolicy" }
      ]
    }
  }'::jsonb;

  v_srv_id uuid; v_sr_id uuid;
  v_membership_id uuid; v_master uuid;
  v_provenance jsonb;
  v_golden uuid;
  v_sqlstate text;
BEGIN
  RAISE NOTICE '=== PROBE 4a: publish_model_version rejects an undeclared approvalPolicy ===';

  PERFORM mdm_api.create_model_version(v_t4, 'model-author', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'widget-model', v_def_good, encode(digest(v_def_good::text, 'sha256'), 'hex'), 'good draft v1');
  PERFORM mdm_api.publish_model_version(v_t4, 'model-author', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'widget-model', 1, 'publish good v1 -> version 2');
  PERFORM mdm_api.create_model_version(v_t4, 'model-author', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'widget-model', v_def_bad, encode(digest(v_def_bad::text, 'sha256'), 'hex'), 'bad draft referencing ghostPolicy -> version 3');

  BEGIN
    PERFORM mdm_api.publish_model_version(v_t4, 'model-author', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
        'widget-model', 3, 'attempt to publish the bad draft');
    RAISE EXCEPTION 'PROBE FAILED: publishing a model version with a transition referencing an undeclared approvalPolicy should have raised 22023';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' OR SQLERRM NOT ILIKE '%undeclared approval policy%' THEN
      RAISE EXCEPTION 'PROBE FAILED: expected SQLSTATE 22023 with message containing "undeclared approval policy", got % (%)', v_sqlstate, SQLERRM;
    END IF;
    RAISE NOTICE 'OK: publish_model_version raised 22023: %', SQLERRM;
  END;

  RAISE NOTICE '=== PROBE 4b/4c: record_lifecycle_approval validates approver role and current lifecycle state ===';

  -- Fixture: master entity of type widget with a golden record at lifecycle_state='draft',
  -- backed by the GOOD published model (version 2).
  v_srv_id := mdm_api.append_source_record(v_t4, 'ingest-bot', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'erp', 'widget-src', 'W-1', 'widget', 1, '{"x":1}'::jsonb, '{"x":1}'::jsonb,
      encode(digest('w-1-payload', 'sha256'), 'hex'), 'ingest W-1');
  SELECT source_record_id INTO v_sr_id FROM mdm_data.source_record_version WHERE tenant_id = v_t4 AND id = v_srv_id;
  v_membership_id := mdm_api.add_membership(v_t4, 'linker-1', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'widget', v_sr_id, NULL, 'automatic', NULL, NULL, 'fixture link');
  SELECT master_entity_id INTO v_master FROM mdm_data.entity_membership WHERE tenant_id = v_t4 AND id = v_membership_id;

  v_provenance := jsonb_build_array(jsonb_build_object('attributePath', '/x', 'sourceRecordVersionId', v_srv_id::text, 'selectionRuleId', 'rule-1'));
  v_golden := mdm_api.calculate_golden_record(v_t4, 'calc-actor', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      v_master, 1, '{"x":1}'::jsonb, 0.9000, 'draft', v_provenance, '[]'::jsonb, 'calc for approval boundary probe');

  -- 4b: event "submit" matches the current state (draft -> review), but the approver role
  -- is not in reviewPolicy.requiredRoles -> must raise 42501.
  BEGIN
    PERFORM mdm_api.record_lifecycle_approval(v_t4, 'approver-1', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
        v_master, 'submit', 1, 'not_a_role', 'wrong role approval attempt');
    RAISE EXCEPTION 'PROBE FAILED: record_lifecycle_approval with an approver role outside requiredRoles should have raised 42501';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN
      RAISE EXCEPTION 'PROBE FAILED: expected SQLSTATE 42501 for disallowed approver role, got % (%)', v_sqlstate, SQLERRM;
    END IF;
    RAISE NOTICE 'OK: record_lifecycle_approval raised 42501 for a role outside requiredRoles: %', SQLERRM;
  END;

  -- 4c: event "approve" requires transition.from = 'review', but the golden's current
  -- lifecycle_state is still 'draft' -> must raise (state mismatch).
  BEGIN
    PERFORM mdm_api.record_lifecycle_approval(v_t4, 'approver-1', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
        v_master, 'approve', 1, 'data_steward', 'approve from wrong state');
    RAISE EXCEPTION 'PROBE FAILED: record_lifecycle_approval for an event whose from-state does not match the current lifecycle_state should have raised';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' OR SQLERRM NOT ILIKE '%not permitted from lifecycle state%' THEN
      RAISE EXCEPTION 'PROBE FAILED: expected SQLSTATE 22023 "not permitted from lifecycle state", got % (%)', v_sqlstate, SQLERRM;
    END IF;
    RAISE NOTICE 'OK: record_lifecycle_approval raised 22023 for a from-state mismatch: %', SQLERRM;
  END;
END
$probe4$;

-- =============================================================================
-- PROBE 5: add_membership type guard (A4 / cluster guards)
-- =============================================================================
DO $probe5$
DECLARE
  v_t5 uuid := gen_random_uuid();
  v_srv_a uuid; v_sr_a uuid;
  v_srv_b uuid; v_sr_b uuid;
  v_membership_a uuid; v_master uuid;
  v_sqlstate text;
BEGIN
  RAISE NOTICE '=== PROBE 5: add_membership rejects mismatched canonical_entity_type on the SAME master ===';

  v_srv_a := mdm_api.append_source_record(v_t5, 'ingest-bot', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'erp', 'type-a-src', 'X-1', 'type-a', 1, '{"a":1}'::jsonb, '{"a":1}'::jsonb,
      encode(digest('x-1-payload', 'sha256'), 'hex'), 'ingest X-1 (type-a)');
  SELECT source_record_id INTO v_sr_a FROM mdm_data.source_record_version WHERE tenant_id = v_t5 AND id = v_srv_a;

  v_srv_b := mdm_api.append_source_record(v_t5, 'ingest-bot', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'erp', 'type-b-src', 'X-2', 'type-b', 1, '{"b":1}'::jsonb, '{"b":1}'::jsonb,
      encode(digest('x-2-payload', 'sha256'), 'hex'), 'ingest X-2 (type-b)');
  SELECT source_record_id INTO v_sr_b FROM mdm_data.source_record_version WHERE tenant_id = v_t5 AND id = v_srv_b;

  v_membership_a := mdm_api.add_membership(v_t5, 'linker-1', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
      'type-a', v_sr_a, NULL, 'automatic', NULL, NULL, 'create master from type-a record');
  SELECT master_entity_id INTO v_master FROM mdm_data.entity_membership WHERE tenant_id = v_t5 AND id = v_membership_a;

  BEGIN
    PERFORM mdm_api.add_membership(v_t5, 'linker-1', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
        'type-b', v_sr_b, v_master, 'automatic', NULL, NULL, 'attempt to attach mismatched type-b record');
    RAISE EXCEPTION 'PROBE FAILED: add_membership attaching a mismatched-type source record to an existing master should have raised 55000';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '55000' THEN
      RAISE EXCEPTION 'PROBE FAILED: expected SQLSTATE 55000 for entity-type-mismatched add_membership, got % (%)', v_sqlstate, SQLERRM;
    END IF;
    RAISE NOTICE 'OK: add_membership raised 55000 for a mismatched-type source record on an existing master: %', SQLERRM;
  END;
END
$probe5$;

-- =============================================================================
DO $$
BEGIN
  RAISE NOTICE '=== ALL PROBES PASSED (V0013 audit-4 bypasses remain closed) ===';
END
$$;
