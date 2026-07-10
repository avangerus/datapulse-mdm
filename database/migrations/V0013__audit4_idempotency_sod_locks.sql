-- V0013: close audit-4 blocking defects (plus the confirmed Kimi/MiMo findings).
-- Append-only; no earlier migration is edited and no function is dropped
-- (CREATE OR REPLACE keeps every signature).
--
--  A0 command_receipt gains a tenant-scoped composite primary key; a
--     least-privilege app_worker role owns the global cross-tenant functions.
--  A1 Idempotency fail-closed: the atomic wrappers compute a canonical hash over
--     ALL significant arguments (technical request/correlation ids excluded),
--     store it under the client key with the wrapper's command_type, and reject a
--     replay whose hash or operation differs. The base function runs under a
--     derived key so the two receipts never collide. add_membership and
--     append_source_record request hashes are completed the same way.
--  A2 Real SoD author: source_record_version.ingested_by records the submitter;
--     golden_version_origin persistently carries the initiator of each golden
--     version (CR requester / source submitter) for the lifecycle SoD check.
--  A3 CR issue binding: apply_validation_issues_run stamps a validation_run_id on
--     every issue a run touches; publish binds ONLY that run's issues.
--  A4 Unified lock protocol: lock_cluster(tenant, ids[]) sorts and locks under a
--     single 'cluster' namespace; add/merge/unmerge lock sources then masters.
--  A5 Model/approval boundary: publish_model_version rejects an undeclared
--     approvalPolicy; record_lifecycle_approval validates event, current
--     lifecycle_state and approver role; the calculate wrapper rejects a
--     lifecycle_state that is not declared by the model.

-- ---------------------------------------------------------------------------
-- A0 command_receipt: tenant-scoped composite primary key
-- ---------------------------------------------------------------------------
DO $pk$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'mdm_delivery.command_receipt'::regclass AND contype IN ('p', 'u')
  LOOP
    EXECUTE format('ALTER TABLE mdm_delivery.command_receipt DROP CONSTRAINT %I', v_conname);
  END LOOP;
END
$pk$;
ALTER TABLE mdm_delivery.command_receipt ADD CONSTRAINT command_receipt_pkey PRIMARY KEY (tenant_id, idempotency_key);

-- ---------------------------------------------------------------------------
-- A0 least-privilege worker role for global cross-tenant functions.
-- The role and grants exist here; production runs the pipeline worker under a
-- connection authenticated as app_worker and then revokes the global functions
-- from app_runtime (a deployment/pool change, not a schema change).
-- ---------------------------------------------------------------------------
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    CREATE ROLE app_worker LOGIN NOINHERIT;
  END IF;
END
$role$;
GRANT USAGE ON SCHEMA mdm_api TO app_worker;

-- Server-side policy: only the three known consumers may claim, and a type list
-- is mandatory. This bounds the global cross-tenant claim capability.
CREATE OR REPLACE FUNCTION mdm_api.claim_pipeline_events(
  p_consumer text,
  p_event_types text[],
  p_limit integer
)
RETURNS TABLE (
  event_id uuid,
  tenant_id uuid,
  event_type text,
  aggregate_type text,
  aggregate_id uuid,
  aggregate_version bigint,
  occurred_at timestamptz,
  correlation_id uuid,
  causation_id uuid,
  payload jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
BEGIN
  IF p_consumer IS NULL OR p_consumer NOT IN ('matching', 'golden', 'publication') THEN
    RAISE EXCEPTION 'unknown pipeline consumer %', p_consumer USING ERRCODE = '22023';
  END IF;
  IF p_event_types IS NULL OR array_length(p_event_types, 1) IS NULL THEN
    RAISE EXCEPTION 'event types are required' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'invalid claim request' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT o.event_id, o.tenant_id, o.event_type, o.aggregate_type, o.aggregate_id, o.aggregate_version,
         o.occurred_at, o.correlation_id, o.causation_id, o.payload
    FROM mdm_delivery.outbox_event o
   WHERE o.event_type = ANY (p_event_types)
     AND NOT EXISTS (
       SELECT 1 FROM mdm_delivery.delivery_attempt a
        WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id AND a.consumer = p_consumer
          AND a.status IN ('delivered', 'dead-lettered')
     )
   ORDER BY o.occurred_at, o.event_id
   LIMIT p_limit
     FOR UPDATE OF o SKIP LOCKED;
END
$function$;
GRANT EXECUTE ON FUNCTION mdm_api.claim_pipeline_events(text, text[], integer) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_api.expire_manual_overrides(integer) TO app_worker;

-- ---------------------------------------------------------------------------
-- A2 / A3 schema
-- ---------------------------------------------------------------------------
ALTER TABLE mdm_data.source_record_version ADD COLUMN ingested_by text;
ALTER TABLE mdm_data.validation_issue ADD COLUMN validation_run_id uuid;

CREATE TABLE mdm_audit.golden_version_origin (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  golden_record_version_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  initiated_by text,
  initiated_via text NOT NULL CHECK (initiated_via IN ('change-request', 'recalculation')),
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE (tenant_id, golden_record_version_id),
  FOREIGN KEY (tenant_id, golden_record_version_id) REFERENCES mdm_data.golden_record_version (tenant_id, id)
);
ALTER TABLE mdm_audit.golden_version_origin ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_audit.golden_version_origin FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_audit.golden_version_origin USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
GRANT SELECT ON mdm_audit.golden_version_origin TO app_runtime;
CREATE TRIGGER immutable_golden_version_origin BEFORE UPDATE OR DELETE ON mdm_audit.golden_version_origin FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

-- ---------------------------------------------------------------------------
-- A4 unified cluster lock helper
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.lock_cluster(p_tenant_id uuid, p_ids uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_data
AS $function$
DECLARE
  v_id uuid;
BEGIN
  -- One namespace ('cluster'), de-duplicated and sorted so every caller acquires
  -- the same locks in the same order. Callers lock source-record ids before
  -- master ids, each set sorted, which is deadlock-free across add/merge/unmerge.
  FOR v_id IN SELECT DISTINCT x FROM unnest(p_ids) AS x WHERE x IS NOT NULL ORDER BY x
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'cluster', v_id), 0));
  END LOOP;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.lock_cluster(uuid, uuid[]) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- A3 run-scoped validation reconciliation
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.apply_validation_issues_run(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_master_entity_id uuid,
  p_golden_record_version_id uuid,
  p_issues jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_entry jsonb;
  v_existing_id uuid;
  v_existing_severity text;
  v_existing_message text;
  v_changed integer := 0;
  v_run uuid := gen_random_uuid();
BEGIN
  IF jsonb_typeof(p_issues) <> 'array' THEN
    RAISE EXCEPTION 'issues must be an array' USING ERRCODE = '22023';
  END IF;

  UPDATE mdm_data.validation_issue issue
     SET status = 'obsolete', resolved_at = transaction_timestamp(), resolved_by = p_actor_id, resolution_reason = 'no longer detected'
   WHERE issue.tenant_id = p_tenant_id AND issue.master_entity_id = p_master_entity_id AND issue.status IN ('open', 'acknowledged')
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_issues) reported
        WHERE reported->>'ruleId' = issue.rule_id
          AND coalesce(reported->>'attributePath', '') = coalesce(issue.attribute_path, ''));
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  FOR v_entry IN SELECT jsonb_array_elements(p_issues)
  LOOP
    IF v_entry->>'ruleId' IS NULL OR v_entry->>'severity' IS NULL OR v_entry->>'message' IS NULL THEN
      RAISE EXCEPTION 'issue entries require ruleId, severity and message' USING ERRCODE = '22023';
    END IF;
    SELECT id, severity, message INTO v_existing_id, v_existing_severity, v_existing_message
      FROM mdm_data.validation_issue
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
       AND rule_id = v_entry->>'ruleId'
       AND coalesce(attribute_path, '') = coalesce(v_entry->>'attributePath', '')
       AND status IN ('open', 'acknowledged');
    IF NOT FOUND THEN
      INSERT INTO mdm_data.validation_issue(id, tenant_id, master_entity_id, rule_id, attribute_path, severity, message, actual_value, status, created_at, golden_record_version_id, validation_run_id)
      VALUES (gen_random_uuid(), p_tenant_id, p_master_entity_id, v_entry->>'ruleId', v_entry->>'attributePath', v_entry->>'severity', v_entry->>'message', v_entry->'actualValue', 'open', transaction_timestamp(), p_golden_record_version_id, v_run);
      v_changed := v_changed + 1;
    ELSIF v_existing_severity <> v_entry->>'severity' OR v_existing_message <> v_entry->>'message' THEN
      UPDATE mdm_data.validation_issue
         SET severity = v_entry->>'severity', message = v_entry->>'message', actual_value = v_entry->'actualValue', golden_record_version_id = p_golden_record_version_id, validation_run_id = v_run
       WHERE tenant_id = p_tenant_id AND id = v_existing_id;
      v_changed := v_changed + 1;
    ELSE
      -- Re-detected unchanged issue: still stamp THIS run so publish binds it to
      -- the new golden version (never mass-update all NULL issues of the entity).
      UPDATE mdm_data.validation_issue
         SET golden_record_version_id = coalesce(p_golden_record_version_id, golden_record_version_id), validation_run_id = v_run
       WHERE tenant_id = p_tenant_id AND id = v_existing_id;
    END IF;
  END LOOP;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'quality.reconciled', 'master-entity', p_master_entity_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', p_golden_record_version_id, 'validationRunId', v_run, 'changed', v_changed));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'quality-issue.recorded.v1', 'master-entity', p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', p_golden_record_version_id, 'validationRunId', v_run, 'changed', v_changed));
  RETURN v_run;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.apply_validation_issues_run(uuid, text, uuid, uuid, uuid, uuid, jsonb, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- A1/A2 append_source_record: complete request hash + record the submitter
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mdm_api.append_source_record(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_source_system text,
  p_source_entity_type text,
  p_external_id text,
  p_canonical_entity_type text,
  p_schema_version bigint,
  p_original_payload jsonb,
  p_normalized_payload jsonb,
  p_checksum text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_source_record_id uuid;
  v_source_version_id uuid;
  v_version bigint;
  v_existing_hash text;
  v_request_hash text;
  v_event_id uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_checksum !~ '^[a-f0-9]{64}$' OR jsonb_typeof(p_original_payload) <> 'object' OR jsonb_typeof(p_normalized_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid checksum or payload' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  -- Complete hash: the business identity of the append (technical request/
  -- correlation ids are intentionally excluded so a retry of the same business
  -- command replays, while a different payload/reason is rejected).
  v_request_hash := encode(digest(concat_ws('|', 'append-source-record', p_source_system, p_source_entity_type, p_external_id, p_canonical_entity_type, p_schema_version, p_checksum, p_reason), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_source_version_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_source_version_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, p_source_system, p_source_entity_type, p_external_id), 0));
  SELECT id INTO v_source_record_id FROM mdm_data.source_record
   WHERE tenant_id = p_tenant_id AND source_system = p_source_system
     AND source_entity_type = p_source_entity_type AND external_id = p_external_id;
  IF NOT FOUND THEN
    v_source_record_id := gen_random_uuid();
    INSERT INTO mdm_data.source_record(id, tenant_id, source_system, source_entity_type, external_id, canonical_entity_type, first_seen_at)
    VALUES (v_source_record_id, p_tenant_id, p_source_system, p_source_entity_type, p_external_id, p_canonical_entity_type, transaction_timestamp());
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version FROM mdm_data.source_record_version
   WHERE tenant_id = p_tenant_id AND source_record_id = v_source_record_id;
  v_source_version_id := gen_random_uuid();
  INSERT INTO mdm_data.source_record_version(id, tenant_id, source_record_id, version, schema_version, original_payload, normalized_payload, checksum, received_at, ingested_by)
  VALUES (v_source_version_id, p_tenant_id, v_source_record_id, v_version, p_schema_version, p_original_payload, p_normalized_payload, p_checksum, transaction_timestamp(), mdm_security.current_actor());

  v_event_id := gen_random_uuid();
  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'source-record.appended', 'source-record', v_source_record_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('sourceRecordVersionId', v_source_version_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (v_event_id, p_tenant_id, 'source-record.received.v1', 'source-record', v_source_record_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('sourceRecordVersionId', v_source_version_id));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'append-source-record', v_source_version_id, transaction_timestamp());
  RETURN v_source_version_id;
END
$function$;

-- ---------------------------------------------------------------------------
-- A5 publish_model_version: reject transitions with an undeclared approvalPolicy
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mdm_api.publish_model_version(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_model_id text,
  p_base_version bigint,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_definition jsonb;
  v_checksum text;
  v_latest bigint;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
  v_transition jsonb;
  v_policy text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-model-version', p_model_id, p_base_version), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'model', p_model_id), 0));
  SELECT max(version) INTO v_latest
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND model_id = p_model_id;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION 'model % does not exist', p_model_id USING ERRCODE = '22023';
  END IF;
  IF v_latest <> p_base_version THEN
    RAISE EXCEPTION 'model % base version % is stale, latest is %', p_model_id, p_base_version, v_latest USING ERRCODE = '40001';
  END IF;

  SELECT definition, checksum INTO v_definition, v_checksum
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND model_id = p_model_id AND version = p_base_version;

  -- Every lifecycle transition must reference a declared approval policy.
  FOR v_transition IN SELECT jsonb_array_elements(coalesce(v_definition->'lifecycle'->'transitions', '[]'::jsonb))
  LOOP
    v_policy := v_transition->>'approvalPolicy';
    IF v_policy IS NULL OR NOT (v_definition->'approvalPolicies' ? v_policy) THEN
      RAISE EXCEPTION 'transition % references undeclared approval policy %', v_transition->>'event', coalesce(v_policy, '(null)') USING ERRCODE = '22023';
    END IF;
  END LOOP;

  v_version := v_latest + 1;
  v_id := gen_random_uuid();
  INSERT INTO mdm_control.model_version(id, tenant_id, model_id, version, definition, checksum, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_model_id, v_version, v_definition, v_checksum, 'published', transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'model.published', 'model', v_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('modelId', p_model_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'model.published.v1', 'model', v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('modelId', p_model_id, 'version', v_version));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'publish-model-version', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

-- ---------------------------------------------------------------------------
-- A5 record_lifecycle_approval: validate event, current state and approver role
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mdm_api.record_lifecycle_approval(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_event text,
  p_base_version bigint,
  p_approver_role text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_existing_hash text;
  v_existing_result uuid;
  v_request_hash text;
  v_entity_type text;
  v_state text;
  v_definition jsonb;
  v_transition jsonb;
  v_from text;
  v_policy text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_approver_role IS NULL OR btrim(p_approver_role) = '' THEN
    RAISE EXCEPTION 'approver role is required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'record-lifecycle-approval', p_master_entity_id, p_event, p_base_version), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_result
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_result;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'approval', p_master_entity_id, p_event, p_base_version), 0));

  SELECT entity_type INTO v_entity_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;
  SELECT lifecycle_state INTO v_state
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval references a non-existent golden version %', p_base_version USING ERRCODE = '22023';
  END IF;

  SELECT definition INTO v_definition
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = v_entity_type
   ORDER BY version DESC
   LIMIT 1;
  IF v_definition IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', v_entity_type USING ERRCODE = '22023';
  END IF;

  SELECT t INTO v_transition
    FROM jsonb_array_elements(coalesce(v_definition->'lifecycle'->'transitions', '[]'::jsonb)) t
   WHERE t->>'event' = p_event
   LIMIT 1;
  IF v_transition IS NULL THEN
    RAISE EXCEPTION 'event % is not a declared transition', p_event USING ERRCODE = '22023';
  END IF;
  v_from := v_transition->>'from';
  IF coalesce(v_state, v_definition->'lifecycle'->>'initialState') <> v_from THEN
    RAISE EXCEPTION 'event % is not permitted from lifecycle state %', p_event, coalesce(v_state, v_definition->'lifecycle'->>'initialState') USING ERRCODE = '22023';
  END IF;

  v_policy := v_transition->>'approvalPolicy';
  IF NOT (v_definition->'approvalPolicies' ? v_policy) THEN
    RAISE EXCEPTION 'transition % references undeclared approval policy %', p_event, coalesce(v_policy, '(null)') USING ERRCODE = '22023';
  END IF;
  IF NOT (p_approver_role IN (SELECT jsonb_array_elements_text(v_definition->'approvalPolicies'->v_policy->'requiredRoles'))) THEN
    RAISE EXCEPTION 'role % is not permitted by approval policy %', p_approver_role, v_policy USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM mdm_data.lifecycle_approval
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
       AND event = p_event AND base_version = p_base_version AND approved_by = p_actor_id
  ) THEN
    RAISE EXCEPTION 'this actor has already approved the transition' USING ERRCODE = '23505';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.lifecycle_approval(id, tenant_id, master_entity_id, event, base_version, approved_by, approver_role, reason, approved_at)
  VALUES (v_id, p_tenant_id, p_master_entity_id, p_event, p_base_version, p_actor_id, p_approver_role, p_reason, transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'lifecycle-approval.recorded', 'master-entity', p_master_entity_id, p_base_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('event', p_event, 'approverRole', p_approver_role, 'approvalId', v_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'lifecycle-approval.recorded.v1', 'master-entity', p_master_entity_id, p_base_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('event', p_event, 'approverRole', p_approver_role, 'approvalId', v_id));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'record-lifecycle-approval', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

-- ---------------------------------------------------------------------------
-- A1 idempotent atomic wrappers (derived-key, rich hash)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mdm_api.calculate_golden_record(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_schema_version bigint,
  p_payload jsonb,
  p_quality_score numeric,
  p_lifecycle_state text,
  p_provenance jsonb,
  p_issues jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_existing_hash text;
  v_existing_type text;
  v_existing_result uuid;
  v_request_hash text;
  v_derived uuid;
  v_initiator text;
  v_entity_type text;
  v_states jsonb;
BEGIN
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'calculate-golden-record-issues', p_master_entity_id, p_schema_version,
      encode(digest(coalesce(p_payload::text, ''), 'sha256'), 'hex'),
      encode(digest(coalesce(p_provenance::text, ''), 'sha256'), 'hex'),
      p_quality_score, p_lifecycle_state,
      encode(digest(coalesce(p_issues::text, ''), 'sha256'), 'hex'),
      p_reason), 'sha256'), 'hex');

  SELECT request_hash, command_type, result_id INTO v_existing_hash, v_existing_type, v_existing_result
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash OR v_existing_type <> 'calculate-golden-record-issues' THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_result;
  END IF;

  -- The lifecycle_state may not be arbitrary: it must be a state the published
  -- model declares for this entity type.
  IF p_lifecycle_state IS NOT NULL THEN
    SELECT entity_type INTO v_entity_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
    SELECT definition->'lifecycle'->'states' INTO v_states
      FROM mdm_control.model_version
     WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = v_entity_type
     ORDER BY version DESC LIMIT 1;
    IF v_states IS NOT NULL AND NOT (v_states @> to_jsonb(p_lifecycle_state)) THEN
      RAISE EXCEPTION 'lifecycle state % is not declared by the model', p_lifecycle_state USING ERRCODE = '22023';
    END IF;
  END IF;

  v_derived := md5(p_idempotency_key::text || '|calc-issues')::uuid;
  v_id := mdm_api.calculate_golden_record(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, v_derived,
      p_master_entity_id, p_schema_version, p_payload, p_quality_score, p_lifecycle_state, p_provenance, p_reason);
  PERFORM mdm_api.apply_validation_issues_run(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, p_master_entity_id, v_id, p_issues,
      concat(p_reason, ' (atomic quality reconciliation)'));

  SELECT srv.ingested_by INTO v_initiator
    FROM mdm_data.entity_membership em
    JOIN mdm_data.source_record_version srv
      ON srv.tenant_id = em.tenant_id AND srv.source_record_id = em.source_record_id
   WHERE em.tenant_id = p_tenant_id AND em.master_entity_id = p_master_entity_id AND em.removed_at IS NULL
   ORDER BY srv.received_at DESC, srv.version DESC
   LIMIT 1;
  INSERT INTO mdm_audit.golden_version_origin(id, tenant_id, golden_record_version_id, master_entity_id, initiated_by, initiated_via, recorded_at)
  VALUES (gen_random_uuid(), p_tenant_id, v_id, p_master_entity_id, v_initiator, 'recalculation', transaction_timestamp());

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'calculate-golden-record-issues', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE OR REPLACE FUNCTION mdm_api.publish_change_request(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_change_request_id uuid,
  p_final_payload jsonb,
  p_provenance jsonb,
  p_quality_score numeric,
  p_lifecycle_state text,
  p_issues jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_master uuid;
  v_requested_by text;
  v_golden uuid;
  v_blocking integer;
  v_run uuid;
  v_derived uuid;
  v_existing_hash text;
  v_existing_type text;
  v_existing_result uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  SELECT master_entity_id, requested_by INTO v_master, v_requested_by
    FROM mdm_data.change_request
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'change request does not exist' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-change-request-issues', p_change_request_id,
      encode(digest(coalesce(p_final_payload::text, ''), 'sha256'), 'hex'),
      encode(digest(coalesce(p_provenance::text, ''), 'sha256'), 'hex'),
      p_quality_score, p_lifecycle_state,
      encode(digest(coalesce(p_issues::text, ''), 'sha256'), 'hex'),
      p_reason), 'sha256'), 'hex');

  SELECT request_hash, command_type, result_id INTO v_existing_hash, v_existing_type, v_existing_result
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash OR v_existing_type <> 'publish-change-request-issues' THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_result;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'validation', v_master), 0));

  v_run := mdm_api.apply_validation_issues_run(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, v_master, NULL, p_issues,
      concat(p_reason, ' (pre-publication re-validation)'));

  SELECT count(*) INTO v_blocking
    FROM mdm_data.validation_issue
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_master
     AND status IN ('open', 'acknowledged') AND severity IN ('error', 'critical');
  IF v_blocking > 0 THEN
    RAISE EXCEPTION 'publication blocked: % open blocking validation issues exist', v_blocking USING ERRCODE = '55000';
  END IF;

  v_derived := md5(p_idempotency_key::text || '|pub-issues')::uuid;
  v_golden := mdm_api.publish_change_request(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, v_derived,
      p_change_request_id, p_final_payload, p_provenance, p_quality_score, p_lifecycle_state, p_reason);

  -- Bind ONLY this run's issues to the new golden version.
  UPDATE mdm_data.validation_issue
     SET golden_record_version_id = v_golden
   WHERE tenant_id = p_tenant_id AND validation_run_id = v_run;

  INSERT INTO mdm_audit.golden_version_origin(id, tenant_id, golden_record_version_id, master_entity_id, initiated_by, initiated_via, recorded_at)
  VALUES (gen_random_uuid(), p_tenant_id, v_golden, v_master, v_requested_by, 'change-request', transaction_timestamp());

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'publish-change-request-issues', v_golden, transaction_timestamp());
  RETURN v_golden;
END
$function$;

-- ---------------------------------------------------------------------------
-- A4 add_membership / merge_match_case / unmerge_entity on lock_cluster
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mdm_api.add_membership(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_entity_type text,
  p_source_record_id uuid,
  p_target_master_entity_id uuid,
  p_membership_type text,
  p_match_decision_id uuid,
  p_explanations jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_master uuid;
  v_master_type text;
  v_membership uuid;
  v_current_master uuid;
  v_canonical text;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
  v_member_count bigint;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_membership_type NOT IN ('automatic', 'manual', 'trusted-link', 'imported-link') THEN
    RAISE EXCEPTION 'invalid membership type' USING ERRCODE = '22023';
  END IF;
  IF p_explanations IS NOT NULL AND jsonb_typeof(p_explanations) <> 'array' THEN
    RAISE EXCEPTION 'explanations must be an array' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  -- Complete hash: entity type, membership type, explanations and reason are part
  -- of the business command; technical request/correlation ids are not.
  v_request_hash := encode(digest(concat_ws('|', 'add-membership', p_source_record_id, p_target_master_entity_id, p_match_decision_id,
      p_entity_type, p_membership_type, encode(digest(coalesce(p_explanations::text, ''), 'sha256'), 'hex'), p_reason), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  -- Phase 1: lock the source record before reading membership.
  PERFORM mdm_api.lock_cluster(p_tenant_id, ARRAY[p_source_record_id]);

  SELECT canonical_entity_type INTO v_canonical
    FROM mdm_data.source_record
   WHERE tenant_id = p_tenant_id AND id = p_source_record_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'source record does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_canonical <> p_entity_type THEN
    RAISE EXCEPTION 'source record entity type mismatch' USING ERRCODE = '22023';
  END IF;

  SELECT master_entity_id INTO v_current_master
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND source_record_id = p_source_record_id AND removed_at IS NULL;
  IF FOUND THEN
    IF p_target_master_entity_id IS NULL OR p_target_master_entity_id = v_current_master THEN
      SELECT id INTO v_membership
        FROM mdm_data.entity_membership
       WHERE tenant_id = p_tenant_id AND source_record_id = p_source_record_id AND removed_at IS NULL;
      INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
      VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'add-membership', v_membership, transaction_timestamp());
      RETURN v_membership;
    END IF;
    RAISE EXCEPTION 'source record is already linked to another master entity' USING ERRCODE = '23505';
  END IF;

  IF p_target_master_entity_id IS NULL THEN
    v_master := gen_random_uuid();
    INSERT INTO mdm_data.master_entity(id, tenant_id, entity_type, created_at)
    VALUES (v_master, p_tenant_id, p_entity_type, transaction_timestamp());
  ELSE
    -- Phase 2: lock the target master before the guard reads its membership.
    PERFORM mdm_api.lock_cluster(p_tenant_id, ARRAY[p_target_master_entity_id]);
    SELECT id, entity_type INTO v_master, v_master_type
      FROM mdm_data.master_entity
     WHERE tenant_id = p_tenant_id AND id = p_target_master_entity_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'target master entity does not exist' USING ERRCODE = '22023';
    END IF;
    IF v_master_type <> p_entity_type THEN
      RAISE EXCEPTION 'target master entity type mismatch' USING ERRCODE = '55000';
    END IF;
    PERFORM mdm_api.assert_cluster_guards(p_tenant_id, p_entity_type, ARRAY[p_source_record_id], v_master);
  END IF;

  v_membership := gen_random_uuid();
  INSERT INTO mdm_data.entity_membership(id, tenant_id, master_entity_id, source_record_id, membership_type, match_decision_id, added_at, added_by)
  VALUES (v_membership, p_tenant_id, v_master, p_source_record_id, p_membership_type, coalesce(p_match_decision_id, gen_random_uuid()), transaction_timestamp(), p_actor_id);

  SELECT count(*) INTO v_member_count
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_master AND removed_at IS NULL;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'entity.membership-added', 'master-entity', v_master, v_member_count, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('sourceRecordId', p_source_record_id, 'membershipId', v_membership, 'explanations', coalesce(p_explanations, '[]'::jsonb)));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-added.v1', p_entity_type, v_master, v_member_count, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('sourceRecordId', p_source_record_id, 'membershipId', v_membership));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'add-membership', v_membership, transaction_timestamp());
  RETURN v_membership;
END
$function$;

CREATE OR REPLACE FUNCTION mdm_api.merge_match_case(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_match_case_id uuid,
  p_target_master_entity_id uuid,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_case mdm_data.match_case%ROWTYPE;
  v_winner uuid;
  v_source uuid;
  v_membership uuid;
  v_current_master uuid;
  v_member_count bigint;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
  v_left_type text;
  v_right_type text;
  v_winner_type text;
  v_left_master uuid;
  v_right_master uuid;
  v_incoming uuid[];
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'merge-match-case', p_match_case_id, p_target_master_entity_id), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  -- Serialise the specific case first (merge-only namespace).
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'match-case', p_match_case_id), 0));

  SELECT * INTO v_case
    FROM mdm_data.match_case
   WHERE tenant_id = p_tenant_id AND id = p_match_case_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'match case does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_case.status <> 'open' THEN
    RAISE EXCEPTION 'match case is already resolved' USING ERRCODE = '55000';
  END IF;

  -- Phase 1: lock the two source records (sorted) before deriving masters.
  PERFORM mdm_api.lock_cluster(p_tenant_id, ARRAY[v_case.left_source_record_id, v_case.right_source_record_id]);

  IF p_target_master_entity_id IS NOT NULL THEN
    SELECT id INTO v_winner FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_target_master_entity_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'target master entity does not exist' USING ERRCODE = '22023';
    END IF;
  ELSE
    SELECT master_entity_id INTO v_winner
      FROM mdm_data.entity_membership
     WHERE tenant_id = p_tenant_id AND source_record_id = v_case.left_source_record_id AND removed_at IS NULL;
    IF NOT FOUND THEN
      SELECT master_entity_id INTO v_winner
        FROM mdm_data.entity_membership
       WHERE tenant_id = p_tenant_id AND source_record_id = v_case.right_source_record_id AND removed_at IS NULL;
    END IF;
    IF v_winner IS NULL THEN
      v_winner := gen_random_uuid();
      INSERT INTO mdm_data.master_entity(id, tenant_id, entity_type, created_at)
      VALUES (v_winner, p_tenant_id, v_case.entity_type, transaction_timestamp());
    END IF;
  END IF;

  SELECT canonical_entity_type INTO v_left_type FROM mdm_data.source_record WHERE tenant_id = p_tenant_id AND id = v_case.left_source_record_id;
  SELECT canonical_entity_type INTO v_right_type FROM mdm_data.source_record WHERE tenant_id = p_tenant_id AND id = v_case.right_source_record_id;
  SELECT entity_type INTO v_winner_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = v_winner;
  IF v_left_type <> v_right_type OR v_left_type <> v_case.entity_type OR v_left_type <> v_winner_type THEN
    RAISE EXCEPTION 'merge blocked: entity type mismatch between records, case and target' USING ERRCODE = '55000';
  END IF;

  SELECT master_entity_id INTO v_left_master
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND source_record_id = v_case.left_source_record_id AND removed_at IS NULL;
  SELECT master_entity_id INTO v_right_master
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND source_record_id = v_case.right_source_record_id AND removed_at IS NULL;

  -- Phase 2: lock all involved masters (sorted) before the guard reads them.
  PERFORM mdm_api.lock_cluster(p_tenant_id, ARRAY[v_winner, v_left_master, v_right_master]);

  SELECT coalesce(array_agg(DISTINCT member), ARRAY[]::uuid[]) INTO v_incoming
    FROM (
      SELECT em.source_record_id AS member
        FROM mdm_data.entity_membership em
       WHERE em.tenant_id = p_tenant_id AND em.removed_at IS NULL
         AND ((v_left_master IS NOT NULL AND em.master_entity_id = v_left_master)
           OR (v_right_master IS NOT NULL AND em.master_entity_id = v_right_master))
         AND em.master_entity_id IS DISTINCT FROM v_winner
      UNION
      SELECT unnest(ARRAY[v_case.left_source_record_id, v_case.right_source_record_id])
    ) candidates
   WHERE NOT EXISTS (
     SELECT 1 FROM mdm_data.entity_membership target_membership
      WHERE target_membership.tenant_id = p_tenant_id
        AND target_membership.source_record_id = candidates.member
        AND target_membership.master_entity_id = v_winner
        AND target_membership.removed_at IS NULL
   );

  IF EXISTS (
    SELECT 1 FROM mdm_data.cannot_link cl
     WHERE cl.tenant_id = p_tenant_id
       AND cl.left_source_record_id = ANY (v_incoming)
       AND cl.right_source_record_id = ANY (v_incoming)
  ) THEN
    RAISE EXCEPTION 'merge blocked: cannot-link exists across the merged records' USING ERRCODE = '55000';
  END IF;

  PERFORM mdm_api.assert_cluster_guards(p_tenant_id, v_case.entity_type, v_incoming, v_winner);

  FOR v_source IN SELECT unnest(ARRAY[v_case.left_source_record_id, v_case.right_source_record_id])
  LOOP
    SELECT master_entity_id, id INTO v_current_master, v_membership
      FROM mdm_data.entity_membership
     WHERE tenant_id = p_tenant_id AND source_record_id = v_source AND removed_at IS NULL;
    IF FOUND AND v_current_master <> v_winner THEN
      UPDATE mdm_data.entity_membership
         SET removed_at = transaction_timestamp(), removed_by = p_actor_id, removal_reason = p_reason
       WHERE tenant_id = p_tenant_id AND id = v_membership;
      INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
      VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'entity.membership-removed', 'entity-membership', v_membership, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
              jsonb_build_object('sourceRecordId', v_source, 'previousMasterEntityId', v_current_master));
      INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
      VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-removed.v1', v_case.entity_type, v_current_master, 1, transaction_timestamp(), p_correlation_id, p_request_id,
              jsonb_build_object('sourceRecordId', v_source, 'membershipId', v_membership));
    END IF;
    IF v_current_master IS NULL OR v_current_master <> v_winner THEN
      v_membership := gen_random_uuid();
      INSERT INTO mdm_data.entity_membership(id, tenant_id, master_entity_id, source_record_id, membership_type, match_decision_id, added_at, added_by)
      VALUES (v_membership, p_tenant_id, v_winner, v_source, 'manual', p_match_case_id, transaction_timestamp(), p_actor_id);
      INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
      VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'entity.membership-added', 'entity-membership', v_membership, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
              jsonb_build_object('sourceRecordId', v_source, 'masterEntityId', v_winner));
      INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
      VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-added.v1', v_case.entity_type, v_winner, 1, transaction_timestamp(), p_correlation_id, p_request_id,
              jsonb_build_object('sourceRecordId', v_source, 'membershipId', v_membership));
    END IF;
    v_current_master := NULL;
    v_membership := NULL;
  END LOOP;

  UPDATE mdm_data.match_case
     SET status = 'merged', resolved_at = transaction_timestamp(), resolved_by = p_actor_id, resolution_reason = p_reason
   WHERE tenant_id = p_tenant_id AND id = p_match_case_id;

  SELECT count(*) INTO v_member_count
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_winner AND removed_at IS NULL;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'match-case.merged', 'match-case', p_match_case_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('winnerMasterEntityId', v_winner, 'memberCount', v_member_count));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'match-case.resolved.v1', 'match-case', p_match_case_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('resolution', 'merged', 'winnerMasterEntityId', v_winner));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'merge-match-case', v_winner, transaction_timestamp());
  RETURN v_winner;
END
$function$;

CREATE OR REPLACE FUNCTION mdm_api.unmerge_entity(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_source_record_ids uuid[],
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_new_master uuid;
  v_entity_type text;
  v_source uuid;
  v_source_type text;
  v_membership uuid;
  v_moved integer := 0;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_source_record_ids IS NULL OR array_length(p_source_record_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'at least one source record is required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'unmerge-entity', p_master_entity_id, array_to_string(p_source_record_ids, ',')), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  -- Unified protocol: lock source records (phase 1) then the master (phase 2),
  -- each set sorted, sharing the 'cluster' namespace with add/merge.
  PERFORM mdm_api.lock_cluster(p_tenant_id, p_source_record_ids);
  PERFORM mdm_api.lock_cluster(p_tenant_id, ARRAY[p_master_entity_id]);

  SELECT entity_type INTO v_entity_type
    FROM mdm_data.master_entity
   WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  FOREACH v_source IN ARRAY p_source_record_ids
  LOOP
    SELECT canonical_entity_type INTO v_source_type
      FROM mdm_data.source_record
     WHERE tenant_id = p_tenant_id AND id = v_source;
    IF NOT FOUND OR v_source_type <> v_entity_type THEN
      RAISE EXCEPTION 'unmerge blocked: source record % does not match the master entity type', v_source USING ERRCODE = '55000';
    END IF;
  END LOOP;

  v_new_master := gen_random_uuid();
  INSERT INTO mdm_data.master_entity(id, tenant_id, entity_type, created_at)
  VALUES (v_new_master, p_tenant_id, v_entity_type, transaction_timestamp());

  FOREACH v_source IN ARRAY p_source_record_ids
  LOOP
    SELECT id INTO v_membership
      FROM mdm_data.entity_membership
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND source_record_id = v_source AND removed_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'source record % is not an active member of the master entity', v_source USING ERRCODE = '22023';
    END IF;
    UPDATE mdm_data.entity_membership
       SET removed_at = transaction_timestamp(), removed_by = p_actor_id, removal_reason = p_reason
     WHERE tenant_id = p_tenant_id AND id = v_membership;
    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-removed.v1', v_entity_type, p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('sourceRecordId', v_source, 'membershipId', v_membership));
    v_membership := gen_random_uuid();
    INSERT INTO mdm_data.entity_membership(id, tenant_id, master_entity_id, source_record_id, membership_type, match_decision_id, added_at, added_by)
    VALUES (v_membership, p_tenant_id, v_new_master, v_source, 'manual', p_request_id, transaction_timestamp(), p_actor_id);
    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-added.v1', v_entity_type, v_new_master, 1, transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('sourceRecordId', v_source, 'membershipId', v_membership));
    v_moved := v_moved + 1;
  END LOOP;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'entity.unmerged', 'master-entity', p_master_entity_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('newMasterEntityId', v_new_master, 'movedSourceRecords', v_moved));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'unmerge-entity', v_new_master, transaction_timestamp());
  RETURN v_new_master;
END
$function$;

-- ---------------------------------------------------------------------------
-- A0 forbid app_runtime from the base CR publish (only the wrapper is reachable)
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION mdm_api.publish_change_request(uuid, text, uuid, uuid, uuid, uuid, jsonb, jsonb, numeric, text, text) FROM app_runtime;
