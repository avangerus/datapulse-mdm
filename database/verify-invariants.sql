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

  -- V0013: unified sorted lock protocol, hash-verified idempotency, real-author
  -- SoD lineage, run-scoped issue binding, model/approval boundary, composite
  -- receipt PK, worker least privilege.
  IF NOT (SELECT bool_or(prosrc LIKE '%lock_cluster%' AND prosrc LIKE '%target master entity type mismatch%')
            FROM pg_proc WHERE proname = 'add_membership') THEN
    RAISE EXCEPTION 'add_membership must serialize via lock_cluster and keep the target-master type guard';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%lock_cluster%') FROM pg_proc WHERE proname = 'merge_match_case') THEN
    RAISE EXCEPTION 'merge_match_case must serialize via lock_cluster';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%lock_cluster%') FROM pg_proc WHERE proname = 'unmerge_entity') THEN
    RAISE EXCEPTION 'unmerge_entity must serialize via lock_cluster';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%''cluster''%' AND prosrc LIKE '%ORDER BY x%')
            FROM pg_proc WHERE proname = 'lock_cluster') THEN
    RAISE EXCEPTION 'lock_cluster must lock a single de-duplicated, sorted namespace';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%non-existent golden version%'
                     AND prosrc LIKE '%is not a declared transition%'
                     AND prosrc LIKE '%is not permitted from lifecycle state%'
                     AND prosrc LIKE '%is not permitted by approval policy%')
            FROM pg_proc WHERE proname = 'record_lifecycle_approval') THEN
    RAISE EXCEPTION 'record_lifecycle_approval must validate golden version, transition, current state and approver role';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%references undeclared approval policy%')
            FROM pg_proc WHERE proname = 'publish_model_version') THEN
    RAISE EXCEPTION 'publish_model_version must reject transitions referencing an undeclared approval policy';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%idempotency key reused with different request%'
                     AND prosrc LIKE '%is not declared by the model%')
            FROM pg_proc WHERE proname = 'calculate_golden_record' AND pronargs = 13) THEN
    RAISE EXCEPTION 'atomic calculate_golden_record must hash-verify idempotency and validate lifecycle_state';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%idempotency key reused with different request%'
                     AND prosrc LIKE '%SET golden_record_version_id = v_golden%'
                     AND prosrc LIKE '%validation_run_id = v_run%')
            FROM pg_proc WHERE proname = 'publish_change_request' AND pronargs = 12) THEN
    RAISE EXCEPTION 'atomic publish_change_request must hash-verify idempotency and bind only the run''s issues to the new golden version';
  END IF;
  IF to_regclass('mdm_audit.golden_version_origin') IS NULL THEN
    RAISE EXCEPTION 'golden_version_origin lineage table is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'mdm_data.validation_issue'::regclass
                    AND attname = 'validation_run_id' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'validation_issue.validation_run_id column is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'mdm_data.source_record_version'::regclass
                    AND attname = 'ingested_by' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'source_record_version.ingested_by column is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
     WHERE con.conrelid = 'mdm_delivery.command_receipt'::regclass AND con.contype = 'p'
       AND array_length(con.conkey, 1) = 2
       AND (SELECT count(*) FROM unnest(con.conkey) k
              JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k
             WHERE a.attname IN ('tenant_id', 'idempotency_key')) = 2
  ) THEN
    RAISE EXCEPTION 'command_receipt primary key must be composite (tenant_id, idempotency_key)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    RAISE EXCEPTION 'least-privilege app_worker role is missing';
  END IF;
  IF NOT has_function_privilege('app_worker', 'mdm_api.claim_pipeline_events(text,text[],integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'app_worker must be granted the global claim capability';
  END IF;
  IF has_function_privilege('app_runtime', 'mdm_api.publish_change_request(uuid,text,uuid,uuid,uuid,uuid,jsonb,jsonb,numeric,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'base publish_change_request must not be executable by app_runtime; only the atomic wrapper entrypoint is';
  END IF;
  IF has_function_privilege('app_runtime', 'mdm_api.reconcile_validation_issues(uuid,text,uuid,uuid,uuid,uuid,jsonb,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'superseded reconcile_validation_issues must not be executable by app_runtime';
  END IF;
END
$verify$;

