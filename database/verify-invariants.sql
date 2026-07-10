DO $verify$
DECLARE
  violation text;
BEGIN
  SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ')
    INTO violation
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname IN ('mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery')
     AND c.relkind = 'r'
     AND EXISTS (
       SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
     )
     AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity);
  IF violation IS NOT NULL THEN RAISE EXCEPTION 'tenant tables without forced RLS: %', violation; END IF;

  SELECT string_agg(table_schema || '.' || table_name || ':' || privilege_type, ', ')
    INTO violation
    FROM information_schema.role_table_grants
   WHERE grantee = 'app_runtime' AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');
  IF violation IS NOT NULL THEN RAISE EXCEPTION 'runtime has direct DML: %', violation; END IF;

  SELECT string_agg(required.name, ', ')
    INTO violation
    FROM (VALUES
      ('mdm_control.model_version'), ('mdm_data.source_record_version'),
      ('mdm_data.golden_record_version'), ('mdm_data.attribute_provenance'),
      ('mdm_audit.audit_event'), ('mdm_delivery.outbox_event')
    ) AS required(name)
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname || '.' || c.relname = required.name AND NOT t.tgisinternal
   );
  IF violation IS NOT NULL THEN RAISE EXCEPTION 'append-only triggers missing: %', violation; END IF;

  IF position('conflicting values for unique attribute' IN pg_get_functiondef('mdm_api.assert_cluster_guards'::regproc)) = 0
     OR position('cluster size exceeds max' IN pg_get_functiondef('mdm_api.assert_cluster_guards'::regproc)) = 0
     OR position('cannot-link exists across' IN pg_get_functiondef('mdm_api.assert_cluster_guards'::regproc)) = 0
     OR position('entity type mismatch' IN pg_get_functiondef('mdm_api.assert_cluster_guards'::regproc)) = 0 THEN
    RAISE EXCEPTION 'assert_cluster_guards is missing mandatory cluster checks';
  END IF;
  IF position('assert_cluster_guards' IN pg_get_functiondef('mdm_api.merge_match_case'::regproc)) = 0
     OR position('cannot-link exists across' IN pg_get_functiondef('mdm_api.merge_match_case'::regproc)) = 0
     OR position('entity type mismatch' IN pg_get_functiondef('mdm_api.merge_match_case'::regproc)) = 0 THEN
    RAISE EXCEPTION 'merge_match_case is missing mandatory cluster guards';
  END IF;
  IF position('assert_cluster_guards' IN pg_get_functiondef('mdm_api.add_membership'::regproc)) = 0 THEN
    RAISE EXCEPTION 'add_membership is missing cluster guards';
  END IF;
  IF position('validation_issue' IN pg_get_functiondef('mdm_api.publish_golden_record'::regproc)) = 0 THEN
    RAISE EXCEPTION 'publish_golden_record is missing the blocking-issue gate';
  END IF;
  IF position('does not match the master entity type' IN pg_get_functiondef('mdm_api.unmerge_entity'::regproc)) = 0 THEN
    RAISE EXCEPTION 'unmerge_entity is missing the entity-type guard';
  END IF;
  IF to_regclass('mdm_data.validation_issue') IS NULL OR to_regclass('mdm_data.manual_override') IS NULL THEN
    RAISE EXCEPTION 'quality/override tables are missing';
  END IF;

  -- V0012: concurrency locks, type guard, idempotency, provenance, least privilege
  IF NOT (SELECT bool_or(prosrc LIKE '%''master'', p_target_master_entity_id%') FROM pg_proc WHERE proname = 'add_membership')
     OR NOT (SELECT bool_or(prosrc LIKE '%target master entity type mismatch%') FROM pg_proc WHERE proname = 'add_membership') THEN
    RAISE EXCEPTION 'add_membership is missing the target-master lock or type guard';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%''master'', v_winner%') FROM pg_proc WHERE proname = 'merge_match_case') THEN
    RAISE EXCEPTION 'merge_match_case is missing the winner-master lock';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%non-existent golden version%') FROM pg_proc WHERE proname = 'record_lifecycle_approval') THEN
    RAISE EXCEPTION 'record_lifecycle_approval is missing the golden-version existence check';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%SELECT result_id INTO v_existing%') FROM pg_proc WHERE proname = 'calculate_golden_record' AND pronargs = 13) THEN
    RAISE EXCEPTION 'atomic calculate_golden_record is missing the idempotency short-circuit';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%SET golden_record_version_id = v_golden%') FROM pg_proc WHERE proname = 'publish_change_request' AND pronargs = 12) THEN
    RAISE EXCEPTION 'atomic publish_change_request is missing the golden-version backfill';
  END IF;
  IF has_function_privilege('app_runtime', 'mdm_api.reconcile_validation_issues(uuid,text,uuid,uuid,uuid,uuid,jsonb,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'superseded reconcile_validation_issues must not be executable by app_runtime';
  END IF;
END
$verify$;

