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
  -- V0014 centralised the hash-reuse rejection in begin_idempotent, so the atomic
  -- wrappers now assert idempotency by routing through begin/finish_idempotent while
  -- keeping their own domain guards.
  IF NOT (SELECT bool_or(prosrc LIKE '%begin_idempotent%'
                     AND prosrc LIKE '%finish_idempotent%'
                     AND prosrc LIKE '%is not declared by the model%')
            FROM pg_proc WHERE proname = 'calculate_golden_record' AND pronargs = 13) THEN
    RAISE EXCEPTION 'atomic calculate_golden_record must route idempotency through begin/finish_idempotent and validate lifecycle_state';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%begin_idempotent%'
                     AND prosrc LIKE '%finish_idempotent%'
                     AND prosrc LIKE '%SET golden_record_version_id = v_golden%'
                     AND prosrc LIKE '%validation_run_id = v_run%')
            FROM pg_proc WHERE proname = 'publish_change_request' AND pronargs = 12) THEN
    RAISE EXCEPTION 'atomic publish_change_request must route idempotency through begin/finish_idempotent and bind only the run''s issues to the new golden version';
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

  -- V0014: least-privilege runtime, lock-first universal idempotency,
  -- DB-authoritative SoD, single fail-closed lifecycle entrypoint.
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'begin_idempotent' AND pronamespace = 'mdm_api'::regnamespace)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'finish_idempotent' AND pronamespace = 'mdm_api'::regnamespace) THEN
    RAISE EXCEPTION 'lock-first idempotency helpers begin_idempotent/finish_idempotent are missing';
  END IF;
  -- begin_idempotent must take the advisory lock BEFORE reading the receipt (lock-first)
  -- and reject a key replayed with a different request.
  IF NOT (SELECT bool_or(
             position('pg_advisory_xact_lock' IN prosrc) > 0
             AND position('pg_advisory_xact_lock' IN prosrc) < position('command_receipt' IN prosrc)
             AND prosrc LIKE '%idempotency key reused with different request%')
            FROM pg_proc WHERE proname = 'begin_idempotent') THEN
    RAISE EXCEPTION 'begin_idempotent must acquire the advisory lock before reading the receipt and reject a reused key';
  END IF;
  -- register_ingestion_batch must route through the helper (behavioural proof that its
  -- hash excludes the request id lives in the role-aware probes).
  IF NOT (SELECT bool_or(prosrc LIKE '%begin_idempotent%' AND prosrc LIKE '%finish_idempotent%')
            FROM pg_proc WHERE proname = 'register_ingestion_batch') THEN
    RAISE EXCEPTION 'register_ingestion_batch must route idempotency through begin/finish_idempotent';
  END IF;
  -- transition_lifecycle is the single lifecycle authority: fail-closed model/lifecycle,
  -- exact declared transition from the current state, quorum, fail-closed unknown
  -- initiator, and DB-authoritative role binding.
  IF NOT (SELECT bool_or(prosrc LIKE '%actor_role_binding%'
                     AND prosrc LIKE '%has no recorded initiator%'
                     AND prosrc LIKE '%qualifying approval%'
                     AND prosrc LIKE '%is not a declared transition%'
                     AND prosrc LIKE '%is not permitted from lifecycle state%')
            FROM pg_proc WHERE proname = 'transition_lifecycle') THEN
    RAISE EXCEPTION 'transition_lifecycle must enforce the declared transition, current state, quorum, fail-closed initiator and actor_role_binding';
  END IF;
  -- record_lifecycle_approval must verify the approver against the binding and fail
  -- closed on an unknown initiator.
  IF NOT (SELECT bool_or(prosrc LIKE '%actor_role_binding%'
                     AND prosrc LIKE '%has no recorded initiator%')
            FROM pg_proc WHERE proname = 'record_lifecycle_approval') THEN
    RAISE EXCEPTION 'record_lifecycle_approval must verify actor_role_binding and fail closed on an unknown initiator';
  END IF;
  -- actor_role_binding is DB-authoritative and app_runtime cannot write it.
  IF to_regclass('mdm_security.actor_role_binding') IS NULL THEN
    RAISE EXCEPTION 'actor_role_binding table is missing';
  END IF;
  IF has_table_privilege('app_runtime', 'mdm_security.actor_role_binding', 'INSERT')
     OR has_table_privilege('app_runtime', 'mdm_security.actor_role_binding', 'UPDATE')
     OR has_table_privilege('app_runtime', 'mdm_security.actor_role_binding', 'DELETE') THEN
    RAISE EXCEPTION 'app_runtime must not be able to write actor_role_binding directly';
  END IF;
  -- The role-binding admin API is executable only by app_admin, never by app_runtime.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin') THEN
    RAISE EXCEPTION 'app_admin role is missing';
  END IF;
  IF NOT has_function_privilege('app_admin', 'mdm_api.grant_actor_role(uuid,text,uuid,uuid,uuid,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'app_admin must be able to grant actor roles';
  END IF;
  IF has_function_privilege('app_runtime', 'mdm_api.grant_actor_role(uuid,text,uuid,uuid,uuid,text,text,text)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'mdm_api.revoke_actor_role(uuid,text,uuid,uuid,uuid,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'app_runtime must not be able to grant or revoke actor roles';
  END IF;
  -- Runtime bypass removed: app_runtime cannot execute the base golden functions,
  -- the single lifecycle entrypoint, or the global worker functions.
  IF has_function_privilege('app_runtime', 'mdm_api.calculate_golden_record(uuid,text,uuid,uuid,uuid,uuid,bigint,jsonb,numeric,text,jsonb,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'base calculate_golden_record must not be executable by app_runtime';
  END IF;
  IF has_function_privilege('app_runtime', 'mdm_api.publish_golden_record(uuid,text,uuid,uuid,uuid,uuid,bigint,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'base publish_golden_record must not be executable by app_runtime';
  END IF;
  IF has_function_privilege('app_runtime', 'mdm_api.claim_pipeline_events(text,text[],integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'global claim_pipeline_events must not be executable by app_runtime';
  END IF;
  IF has_function_privilege('app_runtime', 'mdm_api.expire_manual_overrides(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'global expire_manual_overrides must not be executable by app_runtime';
  END IF;
  IF NOT has_function_privilege('app_runtime', 'mdm_api.transition_lifecycle(uuid,text,uuid,uuid,uuid,uuid,text,bigint,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'app_runtime must be able to execute the single transition_lifecycle entrypoint';
  END IF;
  -- Server-side consumer->eventTypes policy forbids an arbitrary mapping.
  IF to_regclass('mdm_delivery.consumer_event_policy') IS NULL THEN
    RAISE EXCEPTION 'consumer_event_policy table is missing';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%consumer_event_policy%'
                     AND prosrc LIKE '%is not permitted to claim%')
            FROM pg_proc WHERE proname = 'claim_pipeline_events') THEN
    RAISE EXCEPTION 'claim_pipeline_events must enforce the server-side consumer_event_policy';
  END IF;

  -- V0015: canonical named-JSON idempotency, DB actor trust boundary (assert, not self-set),
  -- data-author origin carried across transitions, immutable manual-override authorship,
  -- real validationPassed, closed guard registry, delivery-attempt worker-only.
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'idem_hash' AND pronamespace = 'mdm_api'::regnamespace)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'assert_caller_identity' AND pronamespace = 'mdm_api'::regnamespace)
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'evaluate_blocking_quality' AND pronamespace = 'mdm_api'::regnamespace) THEN
    RAISE EXCEPTION 'V0015 helpers idem_hash/assert_caller_identity/evaluate_blocking_quality are missing';
  END IF;
  -- idem_hash is the canonical named-JSON hash (jsonb object, explicit nulls, actor included).
  IF NOT (SELECT bool_or(prosrc LIKE '%jsonb_build_object%' AND prosrc LIKE '%current_actor%')
            FROM pg_proc WHERE proname = 'idem_hash') THEN
    RAISE EXCEPTION 'idem_hash must build a canonical named jsonb object including the actor';
  END IF;
  -- Representative mutation functions route their hash through idem_hash and assert the caller
  -- identity instead of self-setting the actor GUC (DB is the trust boundary, not the identity source).
  IF NOT (SELECT bool_or(prosrc LIKE '%mdm_api.idem_hash%' AND prosrc LIKE '%assert_caller_identity%'
                     AND prosrc NOT LIKE '%set_config(''datapulse.actor_id''%')
            FROM pg_proc WHERE proname = 'append_source_record' AND pronargs = 14) THEN
    RAISE EXCEPTION 'mutation functions must hash via idem_hash and assert_caller_identity (no self actor set_config)';
  END IF;
  -- assert_caller_identity rejects an actor that differs from the authenticated session identity.
  IF NOT (SELECT bool_or(prosrc LIKE '%current_actor%' AND prosrc LIKE '%42501%')
            FROM pg_proc WHERE proname = 'assert_caller_identity') THEN
    RAISE EXCEPTION 'assert_caller_identity must reject a mismatched actor with 42501';
  END IF;
  -- transition_lifecycle carries the data author forward and evaluates validation live.
  IF NOT (SELECT bool_or(prosrc LIKE '%golden_version_override_author%'
                     AND prosrc LIKE '%evaluate_blocking_quality%'
                     AND prosrc LIKE '%v_initiator%')
            FROM pg_proc WHERE proname = 'transition_lifecycle') THEN
    RAISE EXCEPTION 'transition_lifecycle must carry origin forward, copy override authorship, and evaluate validation live';
  END IF;
  -- Immutable manual-override authorship binding table; app_runtime cannot write it.
  IF to_regclass('mdm_audit.golden_version_override_author') IS NULL THEN
    RAISE EXCEPTION 'golden_version_override_author table is missing';
  END IF;
  IF has_table_privilege('app_runtime', 'mdm_audit.golden_version_override_author', 'INSERT')
     OR has_table_privilege('app_runtime', 'mdm_audit.golden_version_override_author', 'UPDATE')
     OR has_table_privilege('app_runtime', 'mdm_audit.golden_version_override_author', 'DELETE') THEN
    RAISE EXCEPTION 'app_runtime must not write golden_version_override_author directly';
  END IF;
  -- record_lifecycle_approval consults the immutable authorship binding for the base version.
  IF NOT (SELECT bool_or(prosrc LIKE '%golden_version_override_author%')
            FROM pg_proc WHERE proname = 'record_lifecycle_approval') THEN
    RAISE EXCEPTION 'record_lifecycle_approval must consult the immutable override-authorship binding';
  END IF;
  -- publish_model_version rejects an unknown lifecycle guard (closed registry).
  IF NOT (SELECT bool_or(prosrc LIKE '%unknown lifecycle guard%')
            FROM pg_proc WHERE proname = 'publish_model_version') THEN
    RAISE EXCEPTION 'publish_model_version must reject an unknown lifecycle guard';
  END IF;
  -- append_source_record_batched records the ingesting actor.
  IF NOT (SELECT bool_or(prosrc LIKE '%ingested_by%')
            FROM pg_proc WHERE proname = 'append_source_record_batched') THEN
    RAISE EXCEPTION 'append_source_record_batched must record ingested_by';
  END IF;
  -- record_delivery_attempt is worker-only and validates the event + consumer/event-type pair.
  IF has_function_privilege('app_runtime', 'mdm_api.record_delivery_attempt(uuid,uuid,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'record_delivery_attempt must not be executable by app_runtime';
  END IF;
  IF NOT has_function_privilege('app_worker', 'mdm_api.record_delivery_attempt(uuid,uuid,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'record_delivery_attempt must be executable by app_worker';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%consumer_event_policy%' AND prosrc LIKE '%outbox_event%')
            FROM pg_proc WHERE proname = 'record_delivery_attempt') THEN
    RAISE EXCEPTION 'record_delivery_attempt must verify the event exists and the consumer/event-type pair is permitted';
  END IF;

  -- V0016 (audit-7): immutable override_id on provenance, append-only golden-version
  -- author set as the SoD authority, override authorship bound by id, and fail-closed
  -- blocking-quality (all 5 kinds + closed publish registry).
  -- attribute_provenance carries override_id with an FK to manual_override and a
  -- presence CHECK tying it to the manual_override flag.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'mdm_data.attribute_provenance'::regclass
                    AND attname = 'override_id' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'attribute_provenance.override_id column is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'mdm_data.attribute_provenance'::regclass
                    AND contype = 'f' AND confrelid = 'mdm_data.manual_override'::regclass) THEN
    RAISE EXCEPTION 'attribute_provenance must have an FK to manual_override for override_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'mdm_data.attribute_provenance'::regclass
                    AND contype = 'c' AND conname = 'attribute_provenance_override_presence') THEN
    RAISE EXCEPTION 'attribute_provenance must enforce the manual_override/override_id presence CHECK';
  END IF;
  -- Append-only golden-version author set exists; app_runtime cannot write it.
  IF to_regclass('mdm_audit.golden_version_author') IS NULL THEN
    RAISE EXCEPTION 'golden_version_author author-set table is missing';
  END IF;
  IF has_table_privilege('app_runtime', 'mdm_audit.golden_version_author', 'INSERT')
     OR has_table_privilege('app_runtime', 'mdm_audit.golden_version_author', 'UPDATE')
     OR has_table_privilege('app_runtime', 'mdm_audit.golden_version_author', 'DELETE') THEN
    RAISE EXCEPTION 'app_runtime must not write golden_version_author directly';
  END IF;
  -- The provenance-inserting functions record the immutable override_id and require it
  -- for manual-override entries.
  IF NOT (SELECT bool_or(prosrc LIKE '%override_id%' AND prosrc LIKE '%manual-override provenance entry requires overrideId%')
            FROM pg_proc WHERE proname = 'calculate_golden_record' AND pronargs = 12) THEN
    RAISE EXCEPTION 'calculate_golden_record must persist override_id and require it for manual-override entries';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%override_id%' AND prosrc LIKE '%manual-override provenance entry requires overrideId%')
            FROM pg_proc WHERE proname = 'publish_change_request' AND pronargs = 11) THEN
    RAISE EXCEPTION 'publish_change_request must persist override_id and require it for manual-override entries';
  END IF;
  -- calculate_golden_record and publish_change_request record the full author set
  -- (fail-closed on an unknown source author) and bind override authorship by id.
  IF NOT (SELECT bool_or(prosrc LIKE '%golden_version_author%'
                     AND prosrc LIKE '%a contributing source version has no recorded author%')
            FROM pg_proc WHERE proname = 'calculate_golden_record' AND pronargs = 12) THEN
    RAISE EXCEPTION 'calculate_golden_record must record the author set fail-closed on an unknown source author';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%golden_version_author%')
            FROM pg_proc WHERE proname = 'publish_change_request' AND pronargs = 11) THEN
    RAISE EXCEPTION 'publish_change_request must record the golden-version author set';
  END IF;
  -- SoD consults the append-only author set in both the approval recorder and the
  -- lifecycle transition (fail-closed on a missing author set).
  IF NOT (SELECT bool_or(prosrc LIKE '%golden_version_author%'
                     AND prosrc LIKE '%a contributing author of the base version cannot approve%'
                     AND prosrc LIKE '%has no recorded author set%')
            FROM pg_proc WHERE proname = 'record_lifecycle_approval') THEN
    RAISE EXCEPTION 'record_lifecycle_approval must consult the author set and fail closed on a missing set';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%golden_version_author%'
                     AND prosrc LIKE '%has no recorded author set%')
            FROM pg_proc WHERE proname = 'transition_lifecycle') THEN
    RAISE EXCEPTION 'transition_lifecycle must exclude author-set members and fail closed on a missing set';
  END IF;
  -- Fail-closed blocking quality: the 4-arg cluster-aware evaluator exists and
  -- transition_lifecycle uses it; publish_model_version closes the blocking-kind registry.
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'evaluate_blocking_quality'
                   AND pronamespace = 'mdm_api'::regnamespace AND pronargs = 4) THEN
    RAISE EXCEPTION 'the 4-arg cluster-aware evaluate_blocking_quality overload is missing';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%uniqueInCluster%' AND prosrc LIKE '%membershipTypeConsistent%'
                     AND prosrc LIKE '%requiredTogether%')
            FROM pg_proc WHERE proname = 'evaluate_blocking_quality' AND pronargs = 4) THEN
    RAISE EXCEPTION 'the 4-arg evaluate_blocking_quality must mechanically evaluate all five blocking kinds';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%evaluate_blocking_quality(p_tenant_id, v_entity_type, p_master_entity_id%')
            FROM pg_proc WHERE proname = 'transition_lifecycle') THEN
    RAISE EXCEPTION 'transition_lifecycle must evaluate validationPassed via the 4-arg cluster-aware evaluator';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%blocking quality rule of unsupported kind%')
            FROM pg_proc WHERE proname = 'publish_model_version') THEN
    RAISE EXCEPTION 'publish_model_version must reject a blocking quality rule of an unsupported kind';
  END IF;

  -- V0017 (audit-8): production upgrade safety. An explicit fail-closed quarantine
  -- authority exists; legacy versions with unprovable authorship are quarantined (never
  -- backfilled with a guessed/empty author set); and lifecycle SoD rejects a quarantined
  -- base version before any author-set evaluation.
  -- The quarantine table exists, is tenant-scoped, and app_runtime cannot write it.
  IF to_regclass('mdm_audit.golden_version_quarantine') IS NULL THEN
    RAISE EXCEPTION 'golden_version_quarantine authority table is missing';
  END IF;
  IF has_table_privilege('app_runtime', 'mdm_audit.golden_version_quarantine', 'INSERT')
     OR has_table_privilege('app_runtime', 'mdm_audit.golden_version_quarantine', 'UPDATE')
     OR has_table_privilege('app_runtime', 'mdm_audit.golden_version_quarantine', 'DELETE') THEN
    RAISE EXCEPTION 'app_runtime must not write golden_version_quarantine directly';
  END IF;
  -- Both lifecycle functions reject a quarantined base version before author-set checks.
  IF NOT (SELECT bool_or(prosrc LIKE '%golden_version_quarantine%'
                     AND prosrc LIKE '%is quarantined pending recalculation%')
            FROM pg_proc WHERE proname = 'record_lifecycle_approval') THEN
    RAISE EXCEPTION 'record_lifecycle_approval must reject a quarantined base version';
  END IF;
  IF NOT (SELECT bool_or(prosrc LIKE '%golden_version_quarantine%'
                     AND prosrc LIKE '%is quarantined pending recalculation%')
            FROM pg_proc WHERE proname = 'transition_lifecycle') THEN
    RAISE EXCEPTION 'transition_lifecycle must reject a quarantined base version';
  END IF;
  -- Fail-closed backfill: every legacy golden version (no author-set row) is EITHER
  -- quarantined OR carries a recorded author set -- never both, never neither -- and no
  -- author was ever invented as 'unknown'.
  IF EXISTS (
    SELECT 1 FROM mdm_data.golden_record_version grv
     WHERE NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                        WHERE a.tenant_id = grv.tenant_id AND a.golden_record_version_id = grv.id)
       AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_quarantine q
                        WHERE q.tenant_id = grv.tenant_id AND q.golden_record_version_id = grv.id)
  ) THEN
    RAISE EXCEPTION 'a golden version has neither a recorded author set nor a quarantine record (permissive gap)';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_author WHERE author = 'unknown') THEN
    RAISE EXCEPTION 'an author set contains an invented ''unknown'' author';
  END IF;
END
$verify$;

