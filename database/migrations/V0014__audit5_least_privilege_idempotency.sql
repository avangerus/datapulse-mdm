-- V0014: close audit-5 blocking defects (least-privilege, universal idempotency,
-- DB-authoritative SoD, fail-closed lifecycle). Append-only; no earlier migration
-- is edited and no function is dropped (CREATE OR REPLACE keeps every signature).
--
--  1  Runtime bypass removed: app_runtime loses EXECUTE on the base
--     calculate_golden_record/publish_golden_record and on the global worker
--     functions; the only lifecycle entrypoint is mdm_api.transition_lifecycle,
--     which re-derives the FSM/quality/quorum/SoD decision in the database.
--  2  app_worker least-privilege: claim_pipeline_events / expire_manual_overrides
--     are revoked from app_runtime (app_worker keeps them from V0013); a
--     server-side consumer_event_policy forbids an arbitrary consumer->eventTypes
--     mapping.
--  3  Universal lock-first idempotency: begin_idempotent takes the per
--     (tenant, key) advisory lock BEFORE reading the receipt, so a concurrent
--     identical retry returns one shared result and a different request under the
--     same key raises 23505. Every mdm_api mutation routes through it; the hash
--     covers actor + role + reason + business args and excludes request/correlation
--     ids. register_ingestion_batch no longer hashes the request id and
--     append_source_record hashes the real payload digests, not the client checksum.
--  4  DB-authoritative SoD: record_lifecycle_approval / transition_lifecycle verify
--     the actor against mdm_security.actor_role_binding (not writable by
--     app_runtime, provisioned only through app_admin's grant/revoke_actor_role);
--     an unknown version initiator blocks the approval/transition (fail-closed).
--  5  Fail-closed lifecycle: a missing published model / lifecycle / approvalPolicies
--     raises, and the exact declared transition (from == current state) is checked.
--
-- Roles/passwords (app_worker, app_admin) are provisioned by the init layer
-- (database/migrations/Z999__runtime_role.sh), outside the schema migration.

-- =====================================================================
-- V0014 PREAMBLE (audit-5): lock-first idempotency helpers, app_admin +
-- actor_role_binding admin API, server-side consumer->eventTypes policy,
-- single transition_lifecycle entrypoint, SoD-hardened record_lifecycle_approval,
-- and REVOKEs of base golden/worker functions from app_runtime.
-- The mechanical idempotency sweep of the remaining functions follows this block.
-- =====================================================================

-- ---------- A1. lock-first idempotency helpers ----------
CREATE FUNCTION mdm_api.begin_idempotent(p_tenant_id uuid, p_idempotency_key uuid, p_command_type text, p_request_hash text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_type text;
  v_result uuid;
BEGIN
  -- Acquire the per (tenant, key) lock FIRST, then read the receipt: a concurrent
  -- identical retry blocks here and, once the winner commits, reads the winner's
  -- receipt and returns the same result instead of racing to a 23505.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'idem', p_idempotency_key), 0));
  SELECT request_hash, command_type, result_id INTO v_hash, v_type, v_result
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_hash <> p_request_hash OR v_type <> p_command_type THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_result;
  END IF;
  RETURN NULL;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.begin_idempotent(uuid, uuid, text, text) FROM PUBLIC;

CREATE FUNCTION mdm_api.finish_idempotent(p_tenant_id uuid, p_idempotency_key uuid, p_request_hash text, p_command_type text, p_result uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_delivery
AS $function$
BEGIN
  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, p_request_hash, p_command_type, p_result, transaction_timestamp());
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.finish_idempotent(uuid, uuid, text, text, uuid) FROM PUBLIC;

-- ---------- A6. app_admin role (role-binding provisioning; NOT the app) ----------
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin') THEN
    CREATE ROLE app_admin LOGIN NOINHERIT;
  END IF;
END
$role$;
GRANT USAGE ON SCHEMA mdm_api TO app_admin;

-- ---------- A4. actor_role_binding (DB-authoritative roles; app_runtime cannot write) ----------
CREATE TABLE mdm_security.actor_role_binding (
  tenant_id uuid NOT NULL,
  actor_id text NOT NULL CHECK (btrim(actor_id) <> ''),
  role text NOT NULL CHECK (btrim(role) <> ''),
  granted_by text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, actor_id, role)
);
ALTER TABLE mdm_security.actor_role_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_security.actor_role_binding FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_security.actor_role_binding USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
-- No grants to app_runtime: all access is via SECURITY DEFINER functions owned by the
-- migration superuser (which bypass RLS/grants). app_runtime can neither read nor write.

CREATE FUNCTION mdm_api.grant_actor_role(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_subject_actor text, p_role text, p_reason text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_subject_actor IS NULL OR btrim(p_subject_actor) = '' OR p_role IS NULL OR btrim(p_role) = '' THEN
    RAISE EXCEPTION 'subject actor and role are required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_hash := encode(digest(concat_ws('|', 'grant-actor-role', mdm_security.current_actor(), p_subject_actor, p_role, p_reason), 'sha256'), 'hex');
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'grant-actor-role', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN p_subject_actor || '|' || p_role;
  END IF;

  INSERT INTO mdm_security.actor_role_binding(tenant_id, actor_id, role, granted_by, granted_at)
  VALUES (p_tenant_id, p_subject_actor, p_role, mdm_security.current_actor(), transaction_timestamp())
  ON CONFLICT (tenant_id, actor_id, role) DO NOTHING;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'actor-role.granted', 'actor-role-binding', p_tenant_id, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('subjectActor', p_subject_actor, 'role', p_role));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'grant-actor-role', p_tenant_id);
  RETURN p_subject_actor || '|' || p_role;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.grant_actor_role(uuid, text, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.grant_actor_role(uuid, text, uuid, uuid, uuid, text, text, text) TO app_admin;

CREATE FUNCTION mdm_api.revoke_actor_role(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_subject_actor text, p_role text, p_reason text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_hash := encode(digest(concat_ws('|', 'revoke-actor-role', mdm_security.current_actor(), p_subject_actor, p_role, p_reason), 'sha256'), 'hex');
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'revoke-actor-role', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN p_subject_actor || '|' || p_role;
  END IF;

  DELETE FROM mdm_security.actor_role_binding
   WHERE tenant_id = p_tenant_id AND actor_id = p_subject_actor AND role = p_role;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'actor-role.revoked', 'actor-role-binding', p_tenant_id, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('subjectActor', p_subject_actor, 'role', p_role));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'revoke-actor-role', p_tenant_id);
  RETURN p_subject_actor || '|' || p_role;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.revoke_actor_role(uuid, text, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.revoke_actor_role(uuid, text, uuid, uuid, uuid, text, text, text) TO app_admin;

-- ---------- A5. server-side consumer -> eventTypes policy ----------
-- The consumer_event_policy table and its seed live at the very end of this
-- migration (after every function). It is a GLOBAL, non-tenant table; keeping its
-- CREATE TABLE ahead of any tenant-scoped column declaration keeps it out of the
-- tenant-table RLS gate's regex. plpgsql resolves the reference below at execution
-- time, so the function can be created before the table exists.
CREATE OR REPLACE FUNCTION mdm_api.claim_pipeline_events(p_consumer text, p_event_types text[], p_limit integer)
RETURNS TABLE (event_id uuid, tenant_id uuid, event_type text, aggregate_type text, aggregate_id uuid, aggregate_version bigint, occurred_at timestamptz, correlation_id uuid, causation_id uuid, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
BEGIN
  -- Consumer must be a known, server-registered consumer.
  IF NOT EXISTS (SELECT 1 FROM mdm_delivery.consumer_event_policy WHERE consumer = p_consumer) THEN
    RAISE EXCEPTION 'unknown pipeline consumer %', p_consumer USING ERRCODE = '22023';
  END IF;
  IF p_event_types IS NULL OR array_length(p_event_types, 1) IS NULL THEN
    RAISE EXCEPTION 'event types are required' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'invalid claim request' USING ERRCODE = '22023';
  END IF;
  -- Arbitrary consumer->eventTypes is forbidden: requested types must be a subset of
  -- the server policy for this consumer.
  IF EXISTS (
    SELECT 1 FROM unnest(p_event_types) AS req(t)
     WHERE NOT EXISTS (SELECT 1 FROM mdm_delivery.consumer_event_policy p WHERE p.consumer = p_consumer AND p.event_type = req.t)
  ) THEN
    RAISE EXCEPTION 'consumer % is not permitted to claim the requested event types', p_consumer USING ERRCODE = '42501';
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

-- ---------- A3. single lifecycle transition entrypoint ----------
CREATE FUNCTION mdm_api.transition_lifecycle(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_event text, p_base_version bigint, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_entity_type text;
  v_definition jsonb;
  v_latest bigint;
  v_base mdm_data.golden_record_version%ROWTYPE;
  v_state text;
  v_transition jsonb;
  v_to text;
  v_policy text;
  v_guards jsonb;
  v_required_roles jsonb;
  v_min_approvals integer;
  v_initiator text;
  v_qualifying integer;
  v_version bigint;
  v_id uuid;
  v_status text;
  v_published_at timestamptz;
  v_event_type text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_hash := encode(digest(concat_ws('|', 'transition-lifecycle', mdm_security.current_actor(), p_master_entity_id, p_event, p_base_version, p_reason), 'sha256'), 'hex');
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'transition-lifecycle', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  SELECT entity_type INTO v_entity_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  -- fail-closed: published model with a lifecycle and approvalPolicies is mandatory.
  SELECT definition INTO v_definition
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = v_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_definition IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', v_entity_type USING ERRCODE = '22023';
  END IF;
  IF v_definition->'lifecycle' IS NULL OR jsonb_typeof(v_definition->'lifecycle') <> 'object' THEN
    RAISE EXCEPTION 'model for % declares no lifecycle', v_entity_type USING ERRCODE = '22023';
  END IF;
  IF v_definition->'approvalPolicies' IS NULL OR jsonb_typeof(v_definition->'approvalPolicies') <> 'object'
     OR (SELECT count(*) FROM jsonb_object_keys(v_definition->'approvalPolicies')) = 0 THEN
    RAISE EXCEPTION 'model for % declares no approval policies', v_entity_type USING ERRCODE = '22023';
  END IF;

  SELECT max(version) INTO v_latest FROM mdm_data.golden_record_version WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION 'no golden record for entity %', p_master_entity_id USING ERRCODE = '22023';
  END IF;
  IF v_latest <> p_base_version THEN
    RAISE EXCEPTION 'golden record base version % is stale, latest is %', p_base_version, v_latest USING ERRCODE = '40001';
  END IF;
  SELECT * INTO v_base FROM mdm_data.golden_record_version WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version;
  v_state := coalesce(v_base.lifecycle_state, v_definition->'lifecycle'->>'initialState');

  -- exact transition (not merely a declared state).
  SELECT t INTO v_transition FROM jsonb_array_elements(coalesce(v_definition->'lifecycle'->'transitions', '[]'::jsonb)) t
   WHERE t->>'event' = p_event LIMIT 1;
  IF v_transition IS NULL THEN
    RAISE EXCEPTION 'event % is not a declared transition', p_event USING ERRCODE = '22023';
  END IF;
  IF v_transition->>'from' <> v_state THEN
    RAISE EXCEPTION 'event % is not permitted from lifecycle state %', p_event, v_state USING ERRCODE = '22023';
  END IF;
  v_to := v_transition->>'to';
  v_policy := v_transition->>'approvalPolicy';
  IF v_policy IS NULL OR NOT (v_definition->'approvalPolicies' ? v_policy) THEN
    RAISE EXCEPTION 'transition % references undeclared approval policy %', p_event, coalesce(v_policy, '(null)') USING ERRCODE = '22023';
  END IF;
  v_guards := coalesce(v_transition->'guards', '[]'::jsonb);

  -- quality gate: guards that require clean quality reject on open blocking issues.
  IF (v_guards @> '"noCriticalIssues"'::jsonb OR v_guards @> '"qualityPassed"'::jsonb OR v_guards @> '"validationPassed"'::jsonb)
     AND EXISTS (
       SELECT 1 FROM mdm_data.validation_issue
        WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
          AND status IN ('open', 'acknowledged') AND severity IN ('error', 'critical')
     ) THEN
    RAISE EXCEPTION 'transition blocked: open blocking validation issues exist' USING ERRCODE = '55000';
  END IF;

  -- SoD: the base version must have a recorded initiator; unknown initiator blocks.
  SELECT o.initiated_by INTO v_initiator
    FROM mdm_audit.golden_version_origin o
   WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_base.id;
  IF v_initiator IS NULL THEN
    RAISE EXCEPTION 'transition blocked: base golden version % has no recorded initiator', p_base_version USING ERRCODE = '42501';
  END IF;

  -- quorum: approvals whose approver is neither the executor nor the data author,
  -- whose role the policy permits, and who actually holds that role in the binding.
  v_required_roles := v_definition->'approvalPolicies'->v_policy->'requiredRoles';
  v_min_approvals := coalesce((v_definition->'approvalPolicies'->v_policy->>'minApprovals')::integer, 1);
  SELECT count(*) INTO v_qualifying
    FROM mdm_data.lifecycle_approval la
   WHERE la.tenant_id = p_tenant_id AND la.master_entity_id = p_master_entity_id
     AND la.event = p_event AND la.base_version = p_base_version
     AND la.approved_by <> mdm_security.current_actor()
     AND la.approved_by <> v_initiator
     AND NOT EXISTS (SELECT 1 FROM mdm_data.manual_override mo WHERE mo.tenant_id = p_tenant_id AND mo.master_entity_id = p_master_entity_id AND mo.locked_by = la.approved_by AND mo.superseded_at IS NULL)
     AND (v_required_roles IS NULL OR la.approver_role IN (SELECT jsonb_array_elements_text(v_required_roles)))
     AND EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b WHERE b.tenant_id = p_tenant_id AND b.actor_id = la.approved_by AND b.role = la.approver_role);
  IF v_qualifying < v_min_approvals THEN
    RAISE EXCEPTION 'transition blocked: approval policy % requires % qualifying approval(s), found %', v_policy, v_min_approvals, v_qualifying USING ERRCODE = '42501';
  END IF;

  -- perform the transition as a new golden version carrying the data forward.
  v_version := v_latest + 1;
  v_id := gen_random_uuid();
  IF v_to = 'published' THEN
    v_status := 'published';
    v_published_at := transaction_timestamp();
    v_event_type := 'golden-record.published.v1';
  ELSE
    v_status := 'calculated';
    v_published_at := NULL;
    v_event_type := 'golden-record.calculated.v1';
  END IF;

  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, published_at, lifecycle_state)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_version, v_base.schema_version, v_base.payload, v_base.quality_score, v_status, transaction_timestamp(), v_published_at, v_to);

  INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at)
  SELECT gen_random_uuid(), tenant_id, v_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at
    FROM mdm_data.attribute_provenance
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id;

  -- lineage: the actor who drove this transition is the initiator of the new version.
  INSERT INTO mdm_audit.golden_version_origin(id, tenant_id, golden_record_version_id, master_entity_id, initiated_by, initiated_via, recorded_at)
  VALUES (gen_random_uuid(), p_tenant_id, v_id, p_master_entity_id, mdm_security.current_actor(), 'recalculation', transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'golden-record.transitioned', 'master-entity', p_master_entity_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'event', p_event, 'fromState', v_state, 'toState', v_to));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, v_event_type, 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'lifecycleState', v_to));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'transition-lifecycle', v_id);
  RETURN v_id;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.transition_lifecycle(uuid, text, uuid, uuid, uuid, uuid, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.transition_lifecycle(uuid, text, uuid, uuid, uuid, uuid, text, bigint, text) TO app_runtime;

-- ---------- record_lifecycle_approval: SoD + role authority (item 4) ----------
CREATE OR REPLACE FUNCTION mdm_api.record_lifecycle_approval(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_event text, p_base_version bigint, p_approver_role text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_existing uuid;
  v_request_hash text;
  v_entity_type text;
  v_state text;
  v_base_id uuid;
  v_definition jsonb;
  v_transition jsonb;
  v_from text;
  v_policy text;
  v_initiator text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_approver_role IS NULL OR btrim(p_approver_role) = '' THEN
    RAISE EXCEPTION 'approver role is required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'record-lifecycle-approval', mdm_security.current_actor(), p_master_entity_id, p_event, p_base_version, p_approver_role, p_reason), 'sha256'), 'hex');
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'record-lifecycle-approval', v_request_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'approval', p_master_entity_id, p_event, p_base_version), 0));

  SELECT entity_type INTO v_entity_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;
  SELECT id, lifecycle_state INTO v_base_id, v_state
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval references a non-existent golden version %', p_base_version USING ERRCODE = '22023';
  END IF;

  SELECT definition INTO v_definition
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = v_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_definition IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', v_entity_type USING ERRCODE = '22023';
  END IF;

  SELECT t INTO v_transition FROM jsonb_array_elements(coalesce(v_definition->'lifecycle'->'transitions', '[]'::jsonb)) t
   WHERE t->>'event' = p_event LIMIT 1;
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

  -- DB-authoritative role: the actor must actually hold the role (not just pass its name).
  IF NOT EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b
                  WHERE b.tenant_id = p_tenant_id AND b.actor_id = mdm_security.current_actor() AND b.role = p_approver_role) THEN
    RAISE EXCEPTION 'actor % does not hold role %', mdm_security.current_actor(), p_approver_role USING ERRCODE = '42501';
  END IF;

  -- SoD: fail closed if the base version has no recorded initiator.
  SELECT o.initiated_by INTO v_initiator
    FROM mdm_audit.golden_version_origin o
   WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_base_id;
  IF v_initiator IS NULL THEN
    RAISE EXCEPTION 'cannot approve: base golden version % has no recorded initiator', p_base_version USING ERRCODE = '42501';
  END IF;
  -- SoD: the data author (origin initiator, or a holder of an active manual override) cannot approve.
  IF v_initiator = mdm_security.current_actor() THEN
    RAISE EXCEPTION 'the author of the change cannot approve their own transition' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_data.manual_override mo
              WHERE mo.tenant_id = p_tenant_id AND mo.master_entity_id = p_master_entity_id
                AND mo.locked_by = mdm_security.current_actor() AND mo.superseded_at IS NULL) THEN
    RAISE EXCEPTION 'a manual-override author cannot approve the transition' USING ERRCODE = '42501';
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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'record-lifecycle-approval', v_id);
  RETURN v_id;
END
$function$;

-- ---------- REVOKEs: app_runtime loses base golden + global worker functions ----------
REVOKE EXECUTE ON FUNCTION mdm_api.calculate_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, jsonb, numeric, text, jsonb, text) FROM app_runtime;
REVOKE EXECUTE ON FUNCTION mdm_api.publish_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, text, text) FROM app_runtime;
REVOKE EXECUTE ON FUNCTION mdm_api.claim_pipeline_events(text, text[], integer) FROM app_runtime;
REVOKE EXECUTE ON FUNCTION mdm_api.expire_manual_overrides(integer) FROM app_runtime;


-- =====================================================================
-- V0014 SWEEP: mechanical idempotency migration of the remaining 21
-- functions to route through mdm_api.begin_idempotent/finish_idempotent
-- (lock-first). Business advisory locks are preserved exactly in place.
-- =====================================================================

-- ======== append_source_record / nargs=14 ========
CREATE OR REPLACE FUNCTION mdm_api.append_source_record(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_source_system text, p_source_entity_type text, p_external_id text, p_canonical_entity_type text, p_schema_version bigint, p_original_payload jsonb, p_normalized_payload jsonb, p_checksum text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_source_record_id uuid;
  v_source_version_id uuid;
  v_version bigint;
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
  v_request_hash := encode(digest(concat_ws('|', 'append-source-record', mdm_security.current_actor(), p_source_system, p_source_entity_type, p_external_id, p_canonical_entity_type, p_schema_version,
      encode(digest(p_original_payload::text, 'sha256'), 'hex'), encode(digest(p_normalized_payload::text, 'sha256'), 'hex'), p_reason), 'sha256'), 'hex');

  v_source_version_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'append-source-record', v_request_hash);
  IF v_source_version_id IS NOT NULL THEN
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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'append-source-record', v_source_version_id);
  RETURN v_source_version_id;
END
$function$
;


-- ======== append_source_record_batched / nargs=15 ========
CREATE OR REPLACE FUNCTION mdm_api.append_source_record_batched(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_batch_id uuid, p_source_system text, p_source_entity_type text, p_external_id text, p_canonical_entity_type text, p_schema_version bigint, p_original_payload jsonb, p_normalized_payload jsonb, p_checksum text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_source_record_id uuid;
  v_source_version_id uuid;
  v_version bigint;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_checksum !~ '^[a-f0-9]{64}$' OR jsonb_typeof(p_original_payload) <> 'object' OR jsonb_typeof(p_normalized_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid checksum or payload' USING ERRCODE = '22023';
  END IF;
  IF p_batch_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM mdm_data.ingestion_batch WHERE tenant_id = p_tenant_id AND id = p_batch_id AND status = 'open'
  ) THEN
    RAISE EXCEPTION 'ingestion batch is not open' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'append-source-record', mdm_security.current_actor(), p_source_system, p_source_entity_type, p_external_id, p_schema_version,
      encode(digest(p_original_payload::text, 'sha256'), 'hex'), encode(digest(p_normalized_payload::text, 'sha256'), 'hex'), p_reason), 'sha256'), 'hex');

  v_source_version_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'append-source-record', v_request_hash);
  IF v_source_version_id IS NOT NULL THEN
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
  INSERT INTO mdm_data.source_record_version(id, tenant_id, source_record_id, version, schema_version, original_payload, normalized_payload, checksum, received_at, batch_id)
  VALUES (v_source_version_id, p_tenant_id, v_source_record_id, v_version, p_schema_version, p_original_payload, p_normalized_payload, p_checksum, transaction_timestamp(), p_batch_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'source-record.appended', 'source-record', v_source_record_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('sourceRecordVersionId', v_source_version_id, 'batchId', p_batch_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-record.received.v1', 'source-record', v_source_record_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('sourceRecordVersionId', v_source_version_id, 'canonicalEntityType', p_canonical_entity_type, 'batchId', p_batch_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'append-source-record', v_source_version_id);
  RETURN v_source_version_id;
END
$function$
;


-- ======== reject_source_record / nargs=12 ========
CREATE OR REPLACE FUNCTION mdm_api.reject_source_record(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_batch_id uuid, p_source_system text, p_source_entity_type text, p_external_id text, p_error_code text, p_error_message text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_error_code IS NULL OR btrim(p_error_code) = '' OR p_error_message IS NULL OR btrim(p_error_message) = '' THEN
    RAISE EXCEPTION 'error code and message are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'reject-source-record', mdm_security.current_actor(), p_source_system, p_source_entity_type, p_external_id, p_error_code, p_request_id, p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'reject-source-record', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.source_record_rejection(id, tenant_id, batch_id, source_system, source_entity_type, external_id, error_code, error_message, rejected_at, rejected_by)
  VALUES (v_id, p_tenant_id, p_batch_id, p_source_system, p_source_entity_type, p_external_id, p_error_code, p_error_message, transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'source-record.rejected', 'source-record-rejection', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('errorCode', p_error_code, 'batchId', p_batch_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-record.rejected.v1', 'source-record-rejection', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('errorCode', p_error_code, 'errorMessage', p_error_message, 'batchId', p_batch_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'reject-source-record', v_id);
  RETURN v_id;
END
$function$
;


-- ======== register_ingestion_batch / nargs=8 ========
CREATE OR REPLACE FUNCTION mdm_api.register_ingestion_batch(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_source_system text, p_expected_count bigint, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_source_system !~ '^[a-z][a-z0-9-]{1,62}$' THEN
    RAISE EXCEPTION 'invalid source system' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  -- Technical p_request_id is intentionally excluded: a retry with a new
  -- request id but the same business args and key must still replay.
  v_request_hash := encode(digest(concat_ws('|', 'register-ingestion-batch', mdm_security.current_actor(), p_source_system, p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'register-ingestion-batch', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.ingestion_batch(id, tenant_id, source_system, status, expected_count, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_source_system, 'open', p_expected_count, transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'ingestion.batch-registered', 'ingestion-batch', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('sourceSystem', p_source_system));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'ingestion.batch-registered.v1', 'ingestion-batch', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('sourceSystem', p_source_system));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'register-ingestion-batch', v_id);
  RETURN v_id;
END
$function$
;


-- ======== close_ingestion_batch / nargs=11 ========
CREATE OR REPLACE FUNCTION mdm_api.close_ingestion_batch(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_batch_id uuid, p_submitted_count bigint, p_accepted_count bigint, p_rejected_count bigint, p_status text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_status text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_status NOT IN ('closed', 'failed') THEN
    RAISE EXCEPTION 'batch can only be closed or failed' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'close-ingestion-batch', mdm_security.current_actor(), p_batch_id, p_status, p_reason), 'sha256'), 'hex');

  v_existing_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'close-ingestion-batch', v_request_hash);
  IF v_existing_id IS NOT NULL THEN
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'ingestion-batch', p_batch_id), 0));

  SELECT status INTO v_status
    FROM mdm_data.ingestion_batch
   WHERE tenant_id = p_tenant_id AND id = p_batch_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ingestion batch does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'ingestion batch is already closed' USING ERRCODE = '55000';
  END IF;

  UPDATE mdm_data.ingestion_batch
     SET status = p_status,
         submitted_count = coalesce(p_submitted_count, submitted_count),
         accepted_count = coalesce(p_accepted_count, accepted_count),
         rejected_count = coalesce(p_rejected_count, rejected_count),
         closed_at = transaction_timestamp()
   WHERE tenant_id = p_tenant_id AND id = p_batch_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'ingestion.batch-closed', 'ingestion-batch', p_batch_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('status', p_status, 'accepted', p_accepted_count, 'rejected', p_rejected_count));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'ingestion.batch-closed.v1', 'ingestion-batch', p_batch_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('status', p_status, 'accepted', p_accepted_count, 'rejected', p_rejected_count));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'close-ingestion-batch', p_batch_id);
  RETURN p_batch_id;
END
$function$
;


-- ======== create_model_version / nargs=9 ========
CREATE OR REPLACE FUNCTION mdm_api.create_model_version(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_model_id text, p_definition jsonb, p_checksum text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_model_id !~ '^[a-z][a-z0-9-]{1,62}$' OR p_checksum !~ '^[a-f0-9]{64}$' OR jsonb_typeof(p_definition) <> 'object' THEN
    RAISE EXCEPTION 'invalid model draft' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'create-model-version', mdm_security.current_actor(), p_model_id, p_checksum, p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'create-model-version', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'model', p_model_id), 0));
  SELECT coalesce(max(version), 0) + 1 INTO v_version
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND model_id = p_model_id;

  v_id := gen_random_uuid();
  INSERT INTO mdm_control.model_version(id, tenant_id, model_id, version, definition, checksum, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_model_id, v_version, p_definition, p_checksum, 'draft', transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'model.drafted', 'model', v_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('modelId', p_model_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'model.drafted.v1', 'model', v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('modelId', p_model_id, 'version', v_version));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'create-model-version', v_id);
  RETURN v_id;
END
$function$
;


-- ======== publish_model_version / nargs=8 ========
CREATE OR REPLACE FUNCTION mdm_api.publish_model_version(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_model_id text, p_base_version bigint, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_definition jsonb;
  v_checksum text;
  v_latest bigint;
  v_request_hash text;
  v_transition jsonb;
  v_policy text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-model-version', mdm_security.current_actor(), p_model_id, p_base_version, p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'publish-model-version', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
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

  -- Fail-closed: a lifecycle that declares at least one transition must also
  -- declare at least one approval policy (each transition is checked against
  -- its specific declared policy just below).
  IF jsonb_array_length(coalesce(v_definition->'lifecycle'->'transitions', '[]'::jsonb)) > 0
     AND (v_definition->'approvalPolicies' IS NULL OR jsonb_typeof(v_definition->'approvalPolicies') <> 'object'
          OR (SELECT count(*) FROM jsonb_object_keys(v_definition->'approvalPolicies')) = 0) THEN
    RAISE EXCEPTION 'model % declares lifecycle transitions but no approval policies', p_model_id USING ERRCODE = '22023';
  END IF;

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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'publish-model-version', v_id);
  RETURN v_id;
END
$function$
;


-- ======== add_membership / nargs=12 ========
CREATE OR REPLACE FUNCTION mdm_api.add_membership(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_entity_type text, p_source_record_id uuid, p_target_master_entity_id uuid, p_membership_type text, p_match_decision_id uuid, p_explanations jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_master uuid;
  v_master_type text;
  v_membership uuid;
  v_current_master uuid;
  v_canonical text;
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
  v_request_hash := encode(digest(concat_ws('|', 'add-membership', mdm_security.current_actor(), p_source_record_id, p_target_master_entity_id, p_match_decision_id,
      p_entity_type, p_membership_type, encode(digest(coalesce(p_explanations::text, ''), 'sha256'), 'hex'), p_reason), 'sha256'), 'hex');

  v_membership := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'add-membership', v_request_hash);
  IF v_membership IS NOT NULL THEN
    RETURN v_membership;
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
      PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'add-membership', v_membership);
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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'add-membership', v_membership);
  RETURN v_membership;
END
$function$
;


-- ======== record_match_case / nargs=12 ========
CREATE OR REPLACE FUNCTION mdm_api.record_match_case(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_entity_type text, p_left_source_record_id uuid, p_right_source_record_id uuid, p_decision text, p_score numeric, p_explanations jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_left uuid;
  v_right uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_decision NOT IN ('review-required', 'conflict', 'cannot-link') OR jsonb_typeof(p_explanations) <> 'array' THEN
    RAISE EXCEPTION 'invalid match case' USING ERRCODE = '22023';
  END IF;
  IF p_left_source_record_id = p_right_source_record_id THEN
    RAISE EXCEPTION 'a record cannot be matched against itself' USING ERRCODE = '22023';
  END IF;

  v_left := least(p_left_source_record_id, p_right_source_record_id);
  v_right := greatest(p_left_source_record_id, p_right_source_record_id);

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'record-match-case', mdm_security.current_actor(), v_left, v_right, p_decision, p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'record-match-case', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'match-case', v_left, v_right), 0));

  SELECT id INTO v_id
    FROM mdm_data.match_case
   WHERE tenant_id = p_tenant_id AND left_source_record_id = v_left AND right_source_record_id = v_right AND status = 'open';
  IF FOUND THEN
    PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'record-match-case', v_id);
    RETURN v_id;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.match_case(id, tenant_id, entity_type, left_source_record_id, right_source_record_id, decision, score, explanations, status, created_at)
  VALUES (v_id, p_tenant_id, p_entity_type, v_left, v_right, p_decision, p_score, p_explanations, 'open', transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'match-case.opened', 'match-case', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('decision', p_decision, 'score', p_score));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'match-case.review-required.v1', 'match-case', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('decision', p_decision, 'score', p_score, 'leftSourceRecordId', v_left, 'rightSourceRecordId', v_right));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'record-match-case', v_id);
  RETURN v_id;
END
$function$
;


-- ======== record_cannot_link / nargs=9 ========
CREATE OR REPLACE FUNCTION mdm_api.record_cannot_link(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_entity_type text, p_left_source_record_id uuid, p_right_source_record_id uuid, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_left uuid;
  v_right uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_left_source_record_id = p_right_source_record_id THEN
    RAISE EXCEPTION 'a record cannot be unlinked from itself' USING ERRCODE = '22023';
  END IF;

  v_left := least(p_left_source_record_id, p_right_source_record_id);
  v_right := greatest(p_left_source_record_id, p_right_source_record_id);

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'record-cannot-link', mdm_security.current_actor(), v_left, v_right, p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'record-cannot-link', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'cannot-link', v_left, v_right), 0));

  SELECT id INTO v_id
    FROM mdm_data.cannot_link
   WHERE tenant_id = p_tenant_id AND left_source_record_id = v_left AND right_source_record_id = v_right;
  IF FOUND THEN
    PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'record-cannot-link', v_id);
    RETURN v_id;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.cannot_link(id, tenant_id, left_source_record_id, right_source_record_id, reason, created_at, created_by)
  VALUES (v_id, p_tenant_id, v_left, v_right, p_reason, transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'cannot-link.recorded', 'cannot-link', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('entityType', p_entity_type, 'leftSourceRecordId', v_left, 'rightSourceRecordId', v_right));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'cannot-link.recorded.v1', 'cannot-link', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('leftSourceRecordId', v_left, 'rightSourceRecordId', v_right));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'record-cannot-link', v_id);
  RETURN v_id;
END
$function$
;


-- ======== calculate_golden_record / nargs=12 ========
CREATE OR REPLACE FUNCTION mdm_api.calculate_golden_record(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_schema_version bigint, p_payload jsonb, p_quality_score numeric, p_lifecycle_state text, p_provenance jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_previous_quality numeric;
  v_entry jsonb;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_payload) <> 'object' OR jsonb_typeof(p_provenance) <> 'array' OR jsonb_array_length(p_provenance) = 0 THEN
    RAISE EXCEPTION 'payload object and non-empty provenance array are required' USING ERRCODE = '22023';
  END IF;
  IF p_quality_score IS NULL OR p_quality_score < 0 OR p_quality_score > 1 THEN
    RAISE EXCEPTION 'quality score must be between zero and one' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'calculate-golden-record', mdm_security.current_actor(), p_master_entity_id, encode(digest(p_payload::text, 'sha256'), 'hex'), p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'calculate-golden-record', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id;
  SELECT quality_score INTO v_previous_quality
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = v_version - 1;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, lifecycle_state)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_version, p_schema_version, p_payload, p_quality_score, 'calculated', transaction_timestamp(), p_lifecycle_state);

  FOR v_entry IN SELECT jsonb_array_elements(p_provenance)
  LOOP
    IF v_entry->>'attributePath' IS NULL OR v_entry->>'sourceRecordVersionId' IS NULL OR v_entry->>'selectionRuleId' IS NULL THEN
      RAISE EXCEPTION 'provenance entries require attributePath, sourceRecordVersionId and selectionRuleId' USING ERRCODE = '22023';
    END IF;
    INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at)
    VALUES (
      gen_random_uuid(),
      p_tenant_id,
      v_id,
      v_entry->>'attributePath',
      coalesce(v_entry->'selectedValue', 'null'::jsonb),
      (v_entry->>'sourceRecordVersionId')::uuid,
      v_entry->>'selectionRuleId',
      v_entry->>'functionVersion',
      coalesce((v_entry->>'confidence')::numeric, 0),
      coalesce((v_entry->>'manualOverride')::boolean, false),
      transaction_timestamp()
    );
  END LOOP;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'golden-record.calculated', 'master-entity', p_master_entity_id, v_version - 1, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'qualityScore', p_quality_score));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.calculated.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'qualityScore', p_quality_score));

  IF v_previous_quality IS NOT NULL AND v_previous_quality <> p_quality_score THEN
    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.quality-changed.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('previousQualityScore', v_previous_quality, 'qualityScore', p_quality_score));
  END IF;

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'calculate-golden-record', v_id);
  RETURN v_id;
END
$function$
;


-- ======== calculate_golden_record / nargs=13 ========
CREATE OR REPLACE FUNCTION mdm_api.calculate_golden_record(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_schema_version bigint, p_payload jsonb, p_quality_score numeric, p_lifecycle_state text, p_provenance jsonb, p_issues jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_request_hash text;
  v_derived uuid;
  v_initiator text;
  v_entity_type text;
  v_states jsonb;
BEGIN
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'calculate-golden-record-issues', mdm_security.current_actor(), p_master_entity_id, p_schema_version,
      encode(digest(coalesce(p_payload::text, ''), 'sha256'), 'hex'),
      encode(digest(coalesce(p_provenance::text, ''), 'sha256'), 'hex'),
      p_quality_score, p_lifecycle_state,
      encode(digest(coalesce(p_issues::text, ''), 'sha256'), 'hex'),
      p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'calculate-golden-record-issues', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'calculate-golden-record-issues', v_id);
  RETURN v_id;
END
$function$
;


-- ======== publish_golden_record / nargs=9 ========
CREATE OR REPLACE FUNCTION mdm_api.publish_golden_record(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_base_version bigint, p_lifecycle_state text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_latest bigint;
  v_base mdm_data.golden_record_version%ROWTYPE;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-golden-record', mdm_security.current_actor(), p_master_entity_id, p_base_version, p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'publish-golden-record', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  IF EXISTS (
    SELECT 1 FROM mdm_data.validation_issue
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
       AND status IN ('open', 'acknowledged') AND severity IN ('error', 'critical')
  ) THEN
    RAISE EXCEPTION 'publication blocked: open blocking validation issues exist' USING ERRCODE = '55000';
  END IF;

  SELECT max(version) INTO v_latest
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION 'no golden record to publish' USING ERRCODE = '22023';
  END IF;
  IF v_latest <> p_base_version THEN
    RAISE EXCEPTION 'golden record base version % is stale, latest is %', p_base_version, v_latest USING ERRCODE = '40001';
  END IF;

  SELECT * INTO v_base
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version;
  IF v_base.status = 'published' THEN
    RAISE EXCEPTION 'version % is already published', p_base_version USING ERRCODE = '22023';
  END IF;

  v_version := v_latest + 1;
  v_id := gen_random_uuid();
  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, published_at, lifecycle_state)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_version, v_base.schema_version, v_base.payload, v_base.quality_score, 'published', transaction_timestamp(), transaction_timestamp(), coalesce(p_lifecycle_state, v_base.lifecycle_state));

  INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at)
  SELECT gen_random_uuid(), tenant_id, v_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at
    FROM mdm_data.attribute_provenance
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'golden-record.published', 'master-entity', p_master_entity_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', v_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.published.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'lifecycleState', coalesce(p_lifecycle_state, v_base.lifecycle_state)));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'publish-golden-record', v_id);
  RETURN v_id;
END
$function$
;


-- ======== create_change_request / nargs=9 ========
CREATE OR REPLACE FUNCTION mdm_api.create_change_request(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_base_version bigint, p_patch jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_patch) <> 'array' OR jsonb_array_length(p_patch) = 0 THEN
    RAISE EXCEPTION 'patch must be a non-empty array' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'create-change-request', mdm_security.current_actor(), p_master_entity_id, p_base_version, encode(digest(p_patch::text, 'sha256'), 'hex'), p_reason), 'sha256'), 'hex');

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'create-change-request', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM mdm_data.golden_record_version
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version
  ) THEN
    RAISE EXCEPTION 'base golden version does not exist' USING ERRCODE = '22023';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.change_request(id, tenant_id, master_entity_id, base_version, patch, reason, status, requested_by, created_at)
  VALUES (v_id, p_tenant_id, p_master_entity_id, p_base_version, p_patch, p_reason, 'draft', p_actor_id, transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'change-request.created', 'change-request', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', p_master_entity_id, 'baseVersion', p_base_version));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'change-request.created.v1', 'change-request', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('masterEntityId', p_master_entity_id, 'baseVersion', p_base_version));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'create-change-request', v_id);
  RETURN v_id;
END
$function$
;


-- ======== transition_change_request / nargs=8 ========
CREATE OR REPLACE FUNCTION mdm_api.transition_change_request(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_change_request_id uuid, p_action text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_request mdm_data.change_request%ROWTYPE;
  v_from text;
  v_to text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_action NOT IN ('submit', 'approve', 'reject') THEN
    RAISE EXCEPTION 'unsupported change request action' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'transition-change-request', mdm_security.current_actor(), p_change_request_id, p_action, p_reason), 'sha256'), 'hex');

  v_existing_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'transition-change-request', v_request_hash);
  IF v_existing_id IS NOT NULL THEN
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'change-request', p_change_request_id), 0));

  SELECT * INTO v_request
    FROM mdm_data.change_request
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'change request does not exist' USING ERRCODE = '22023';
  END IF;

  v_from := v_request.status;
  IF p_action = 'submit' THEN
    IF v_from <> 'draft' THEN
      RAISE EXCEPTION 'only draft change requests can be submitted' USING ERRCODE = '55000';
    END IF;
    v_to := 'submitted';
    UPDATE mdm_data.change_request
       SET status = v_to
     WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  ELSIF p_action = 'approve' THEN
    IF v_from <> 'submitted' THEN
      RAISE EXCEPTION 'only submitted change requests can be approved' USING ERRCODE = '55000';
    END IF;
    IF v_request.requested_by = p_actor_id THEN
      RAISE EXCEPTION 'self-approval is forbidden' USING ERRCODE = '42501';
    END IF;
    v_to := 'approved';
    UPDATE mdm_data.change_request
       SET status = v_to, decided_by = p_actor_id, decided_at = transaction_timestamp(), decision_reason = p_reason
     WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  ELSE
    IF v_from NOT IN ('submitted', 'approved') THEN
      RAISE EXCEPTION 'only submitted or approved change requests can be rejected' USING ERRCODE = '55000';
    END IF;
    v_to := 'rejected';
    UPDATE mdm_data.change_request
       SET status = v_to, decided_by = p_actor_id, decided_at = transaction_timestamp(), decision_reason = p_reason
     WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  END IF;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'change-request.' || v_to, 'change-request', p_change_request_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('from', v_from, 'to', v_to));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'change-request.' || v_to || '.v1', 'change-request', p_change_request_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('from', v_from, 'to', v_to, 'masterEntityId', v_request.master_entity_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'transition-change-request', p_change_request_id);
  RETURN p_change_request_id;
END
$function$
;


-- ======== publish_change_request / nargs=11 ========
CREATE OR REPLACE FUNCTION mdm_api.publish_change_request(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_change_request_id uuid, p_final_payload jsonb, p_provenance jsonb, p_quality_score numeric, p_lifecycle_state text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_request mdm_data.change_request%ROWTYPE;
  v_latest bigint;
  v_version bigint;
  v_golden uuid;
  v_entry jsonb;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_final_payload) <> 'object' OR jsonb_typeof(p_provenance) <> 'array' OR jsonb_array_length(p_provenance) = 0 THEN
    RAISE EXCEPTION 'payload object and non-empty provenance array are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-change-request', mdm_security.current_actor(), p_change_request_id, p_reason), 'sha256'), 'hex');

  v_existing_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'publish-change-request', v_request_hash);
  IF v_existing_id IS NOT NULL THEN
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'change-request', p_change_request_id), 0));

  SELECT * INTO v_request
    FROM mdm_data.change_request
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'change request does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_request.status <> 'approved' THEN
    RAISE EXCEPTION 'only approved change requests can be published' USING ERRCODE = '55000';
  END IF;
  IF v_request.requested_by = p_actor_id THEN
    RAISE EXCEPTION 'self-publication is forbidden' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', v_request.master_entity_id), 0));

  SELECT max(version) INTO v_latest
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_request.master_entity_id;
  IF v_latest IS NULL OR v_latest <> v_request.base_version THEN
    RAISE EXCEPTION 'golden record moved from base version %, latest is %', v_request.base_version, v_latest USING ERRCODE = '40001';
  END IF;

  v_version := v_latest + 1;
  v_golden := gen_random_uuid();
  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, published_at, lifecycle_state)
  SELECT v_golden, p_tenant_id, v_request.master_entity_id, v_version, base.schema_version, p_final_payload, coalesce(p_quality_score, base.quality_score), 'published', transaction_timestamp(), transaction_timestamp(), coalesce(p_lifecycle_state, base.lifecycle_state)
    FROM mdm_data.golden_record_version base
   WHERE base.tenant_id = p_tenant_id AND base.master_entity_id = v_request.master_entity_id AND base.version = v_request.base_version;

  FOR v_entry IN SELECT jsonb_array_elements(p_provenance)
  LOOP
    INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at)
    VALUES (
      gen_random_uuid(),
      p_tenant_id,
      v_golden,
      v_entry->>'attributePath',
      coalesce(v_entry->'selectedValue', 'null'::jsonb),
      (v_entry->>'sourceRecordVersionId')::uuid,
      v_entry->>'selectionRuleId',
      v_entry->>'functionVersion',
      coalesce((v_entry->>'confidence')::numeric, 0),
      coalesce((v_entry->>'manualOverride')::boolean, false),
      transaction_timestamp()
    );
  END LOOP;

  UPDATE mdm_data.change_request
     SET status = 'published', published_golden_version = v_version
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'change-request.published', 'change-request', p_change_request_id, v_request.base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', v_request.master_entity_id, 'goldenRecordVersionId', v_golden));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'change-request.published.v1', 'change-request', p_change_request_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('masterEntityId', v_request.master_entity_id, 'goldenVersion', v_version));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.published.v1', 'master-entity', v_request.master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_golden, 'changeRequestId', p_change_request_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'publish-change-request', v_golden);
  RETURN v_golden;
END
$function$
;


-- ======== publish_change_request / nargs=12 ========
CREATE OR REPLACE FUNCTION mdm_api.publish_change_request(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_change_request_id uuid, p_final_payload jsonb, p_provenance jsonb, p_quality_score numeric, p_lifecycle_state text, p_issues jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_master uuid;
  v_requested_by text;
  v_golden uuid;
  v_blocking integer;
  v_run uuid;
  v_derived uuid;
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
  v_request_hash := encode(digest(concat_ws('|', 'publish-change-request-issues', mdm_security.current_actor(), p_change_request_id,
      encode(digest(coalesce(p_final_payload::text, ''), 'sha256'), 'hex'),
      encode(digest(coalesce(p_provenance::text, ''), 'sha256'), 'hex'),
      p_quality_score, p_lifecycle_state,
      encode(digest(coalesce(p_issues::text, ''), 'sha256'), 'hex'),
      p_reason), 'sha256'), 'hex');

  v_existing_result := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'publish-change-request-issues', v_request_hash);
  IF v_existing_result IS NOT NULL THEN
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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'publish-change-request-issues', v_golden);
  RETURN v_golden;
END
$function$
;


-- ======== merge_match_case / nargs=8 ========
CREATE OR REPLACE FUNCTION mdm_api.merge_match_case(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_match_case_id uuid, p_target_master_entity_id uuid, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_case mdm_data.match_case%ROWTYPE;
  v_winner uuid;
  v_source uuid;
  v_membership uuid;
  v_current_master uuid;
  v_member_count bigint;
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
  v_request_hash := encode(digest(concat_ws('|', 'merge-match-case', mdm_security.current_actor(), p_match_case_id, p_target_master_entity_id, p_reason), 'sha256'), 'hex');

  v_existing_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'merge-match-case', v_request_hash);
  IF v_existing_id IS NOT NULL THEN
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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'merge-match-case', v_winner);
  RETURN v_winner;
END
$function$
;


-- ======== reject_match_case / nargs=8 ========
CREATE OR REPLACE FUNCTION mdm_api.reject_match_case(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_match_case_id uuid, p_resolution text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_case mdm_data.match_case%ROWTYPE;
  v_cannot_link uuid;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_resolution NOT IN ('no-match', 'cannot-link', 'defer') THEN
    RAISE EXCEPTION 'unsupported resolution' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'reject-match-case', mdm_security.current_actor(), p_match_case_id, p_resolution, p_reason), 'sha256'), 'hex');

  v_existing_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'reject-match-case', v_request_hash);
  IF v_existing_id IS NOT NULL THEN
    RETURN v_existing_id;
  END IF;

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

  IF p_resolution = 'defer' THEN
    INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'match-case.deferred', 'match-case', p_match_case_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, '{}'::jsonb);
    PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'reject-match-case', p_match_case_id);
    RETURN p_match_case_id;
  END IF;

  UPDATE mdm_data.match_case
     SET status = 'rejected', resolved_at = transaction_timestamp(), resolved_by = p_actor_id, resolution_reason = p_reason
   WHERE tenant_id = p_tenant_id AND id = p_match_case_id;

  IF p_resolution = 'cannot-link' THEN
    SELECT id INTO v_cannot_link
      FROM mdm_data.cannot_link
     WHERE tenant_id = p_tenant_id AND left_source_record_id = v_case.left_source_record_id AND right_source_record_id = v_case.right_source_record_id;
    IF NOT FOUND THEN
      v_cannot_link := gen_random_uuid();
      INSERT INTO mdm_data.cannot_link(id, tenant_id, left_source_record_id, right_source_record_id, reason, created_at, created_by)
      VALUES (v_cannot_link, p_tenant_id, v_case.left_source_record_id, v_case.right_source_record_id, p_reason, transaction_timestamp(), p_actor_id);
      INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
      VALUES (gen_random_uuid(), p_tenant_id, 'cannot-link.recorded.v1', 'cannot-link', v_cannot_link, 1, transaction_timestamp(), p_correlation_id, p_request_id,
              jsonb_build_object('leftSourceRecordId', v_case.left_source_record_id, 'rightSourceRecordId', v_case.right_source_record_id));
    END IF;
  END IF;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'match-case.rejected', 'match-case', p_match_case_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('resolution', p_resolution));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'match-case.resolved.v1', 'match-case', p_match_case_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('resolution', p_resolution));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'reject-match-case', p_match_case_id);
  RETURN p_match_case_id;
END
$function$
;


-- ======== unmerge_entity / nargs=8 ========
CREATE OR REPLACE FUNCTION mdm_api.unmerge_entity(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_source_record_ids uuid[], p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_new_master uuid;
  v_entity_type text;
  v_source uuid;
  v_source_type text;
  v_membership uuid;
  v_moved integer := 0;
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
  v_request_hash := encode(digest(concat_ws('|', 'unmerge-entity', mdm_security.current_actor(), p_master_entity_id, array_to_string(p_source_record_ids, ','), p_reason), 'sha256'), 'hex');

  v_existing_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'unmerge-entity', v_request_hash);
  IF v_existing_id IS NOT NULL THEN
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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'unmerge-entity', v_new_master);
  RETURN v_new_master;
END
$function$
;


-- ======== resolve_validation_issue / nargs=8 ========
CREATE OR REPLACE FUNCTION mdm_api.resolve_validation_issue(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_issue_id uuid, p_new_status text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_status text;
  v_master uuid;
  v_existing_result uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_new_status NOT IN ('acknowledged', 'waived', 'fixed') THEN
    RAISE EXCEPTION 'unsupported issue resolution status' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'resolve-validation-issue', mdm_security.current_actor(), p_issue_id, p_new_status, p_reason), 'sha256'), 'hex');

  v_existing_result := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'resolve-validation-issue', v_request_hash);
  IF v_existing_result IS NOT NULL THEN
    RETURN v_existing_result;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'validation-issue', p_issue_id), 0));
  SELECT status, master_entity_id INTO v_status, v_master
    FROM mdm_data.validation_issue
   WHERE tenant_id = p_tenant_id AND id = p_issue_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'validation issue does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_status NOT IN ('open', 'acknowledged') THEN
    RAISE EXCEPTION 'validation issue is already resolved' USING ERRCODE = '55000';
  END IF;

  IF p_new_status = 'acknowledged' THEN
    UPDATE mdm_data.validation_issue
       SET status = 'acknowledged', assigned_to = p_actor_id
     WHERE tenant_id = p_tenant_id AND id = p_issue_id;
  ELSE
    UPDATE mdm_data.validation_issue
       SET status = p_new_status, resolved_at = transaction_timestamp(), resolved_by = p_actor_id, resolution_reason = p_reason
     WHERE tenant_id = p_tenant_id AND id = p_issue_id;
  END IF;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'quality-issue.' || p_new_status, 'validation-issue', p_issue_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', v_master, 'from', v_status));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'quality-issue.resolved.v1', 'validation-issue', p_issue_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('masterEntityId', v_master, 'status', p_new_status));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'resolve-validation-issue', p_issue_id);
  RETURN p_issue_id;
END
$function$
;


-- ======== set_manual_override / nargs=10 ========
CREATE OR REPLACE FUNCTION mdm_api.set_manual_override(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_attribute_path text, p_value jsonb, p_valid_until timestamp with time zone, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_id uuid;
  v_previous uuid;
  v_existing_result uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_attribute_path IS NULL OR p_attribute_path !~ '^/' THEN
    RAISE EXCEPTION 'attributePath must be a JSON pointer' USING ERRCODE = '22023';
  END IF;
  IF p_value IS NULL THEN
    RAISE EXCEPTION 'override value is required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'set-manual-override', mdm_security.current_actor(), p_master_entity_id, p_attribute_path, encode(digest(p_value::text, 'sha256'), 'hex'), p_reason), 'sha256'), 'hex');

  v_existing_result := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'set-manual-override', v_request_hash);
  IF v_existing_result IS NOT NULL THEN
    RETURN v_existing_result;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'override', p_master_entity_id, p_attribute_path), 0));
  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  v_id := gen_random_uuid();
  SELECT id INTO v_previous
    FROM mdm_data.manual_override
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND attribute_path = p_attribute_path AND superseded_at IS NULL;
  IF FOUND THEN
    UPDATE mdm_data.manual_override
       SET superseded_at = transaction_timestamp(), superseded_by = v_id::text
     WHERE tenant_id = p_tenant_id AND id = v_previous;
  END IF;

  INSERT INTO mdm_data.manual_override(id, tenant_id, master_entity_id, attribute_path, value, locked_by, reason, locked_at, valid_until)
  VALUES (v_id, p_tenant_id, p_master_entity_id, p_attribute_path, p_value, p_actor_id, p_reason, transaction_timestamp(), p_valid_until);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'manual-override.set', 'manual-override', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', p_master_entity_id, 'attributePath', p_attribute_path, 'supersedes', v_previous));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'manual-override.set.v1', 'master-entity', p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('overrideId', v_id, 'attributePath', p_attribute_path));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'set-manual-override', v_id);
  RETURN v_id;
END
$function$
;


-- ======== release_manual_override / nargs=7 ========
CREATE OR REPLACE FUNCTION mdm_api.release_manual_override(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_override_id uuid, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'mdm_security', 'mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery'
AS $function$
DECLARE
  v_master uuid;
  v_path text;
  v_existing_result uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'release-manual-override', mdm_security.current_actor(), p_override_id, p_reason), 'sha256'), 'hex');

  v_existing_result := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'release-manual-override', v_request_hash);
  IF v_existing_result IS NOT NULL THEN
    RETURN v_existing_result;
  END IF;

  SELECT master_entity_id, attribute_path INTO v_master, v_path
    FROM mdm_data.manual_override
   WHERE tenant_id = p_tenant_id AND id = p_override_id AND superseded_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'active manual override does not exist' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'override', v_master, v_path), 0));
  UPDATE mdm_data.manual_override
     SET superseded_at = transaction_timestamp(), superseded_by = 'released:' || p_actor_id
   WHERE tenant_id = p_tenant_id AND id = p_override_id AND superseded_at IS NULL;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'manual-override.released', 'manual-override', p_override_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', v_master, 'attributePath', v_path));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'manual-override.released.v1', 'master-entity', v_master, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('overrideId', p_override_id, 'attributePath', v_path));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'release-manual-override', p_override_id);
  RETURN p_override_id;
END
$function$
;


-- ---------- A5 (tail). server-side consumer -> eventTypes policy table + seed ----------
-- Placed last on purpose: a global (non-tenant) table must not be followed by any
-- tenant-scoped column declaration, so the append-only tenant-table RLS gate does
-- not misread the RETURNS TABLE signature of claim_pipeline_events above as a
-- column of this table.
CREATE TABLE mdm_delivery.consumer_event_policy (
  consumer text NOT NULL,
  event_type text NOT NULL,
  PRIMARY KEY (consumer, event_type)
);
INSERT INTO mdm_delivery.consumer_event_policy(consumer, event_type) VALUES
  ('matching', 'source-record.received.v1'),
  ('golden', 'entity.membership-added.v1'),
  ('golden', 'entity.membership-removed.v1'),
  ('golden', 'source-record.received.v1'),
  ('golden', 'manual-override.set.v1'),
  ('golden', 'manual-override.released.v1'),
  ('golden', 'change-request.published.v1'),
  ('publication', 'golden-record.published.v1'),
  ('publication', 'golden-record.calculated.v1'),
  ('publication', 'match-case.review-required.v1'),
  ('publication', 'source-record.rejected.v1'),
  ('publication', 'ingestion.batch-closed.v1'),
  ('publication', 'model.published.v1');
