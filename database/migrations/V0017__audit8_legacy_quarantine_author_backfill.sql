-- =====================================================================
-- V0017 (audit-8): production upgrade safety for V0016. Append-only over V0016.
--
-- Problem: V0016 made the golden-version AUTHOR SET the SoD authority and made
-- attribute_provenance.override_id mandatory for NEW rows (CHECK is NOT VALID so a
-- populated V0015 database upgrades without failing on legacy rows). But LEGACY golden
-- versions created under V0015 have NO golden_version_author rows, and some carry
-- provenance whose authorship cannot be proven (a manual override with no immutable
-- override_id, or a source version with no recorded ingester). Those versions must NOT
-- silently receive a guessed/empty author set.
--
-- Q1  Explicit fail-closed quarantine authority (mdm_audit.golden_version_quarantine).
-- Q2  One-time backfill: for every golden version that has NO author-set row, classify
--     by PROVABILITY. Fully provable -> backfill the EXACT author set. Ambiguous ->
--     quarantine with a precise reason; never a partial/permissive set, never a guessed
--     'unknown', never an invented override_id or author.
-- Q3  SoD in record_lifecycle_approval + transition_lifecycle rejects a quarantined base
--     version (42501) immediately after the base version is resolved and BEFORE the
--     author-set fail-closed check. Only the quarantine gate is added; every other line
--     of the V0016 bodies is preserved verbatim.
-- Q4  Recalculation already records the exact author set for the NEW version it produces,
--     and a new version is never in the quarantine table (the backfill only touches
--     versions lacking an author-set row at migration time) -- so after an operator
--     recalculates a quarantined entity, lifecycle works again. No change needed.
--
-- Trust boundary preserved: the replaced functions keep
--   PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
-- and never self-set the actor/tenant GUCs. DROP FUNCTION is not used -- each superseded
-- function is re-created with an IDENTICAL signature via CREATE OR REPLACE. The new
-- tenant-scoped table is the sole CREATE TABLE and is the trailing tenant table
-- (mirroring V0015/V0016); the one-time backfill DML runs last because it writes into it.
-- =====================================================================

-- =====================================================================
-- Q3. transition_lifecycle -- identical signature; the ONLY change vs V0016 is the
-- quarantine gate inserted immediately after v_base is resolved and BEFORE the C4
-- author-set fail-closed check. Every other line is verbatim from V0016.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.transition_lifecycle(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_event text, p_base_version bigint, p_reason text)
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
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('transition-lifecycle', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'event', p_event, 'baseVersion', p_base_version, 'reason', p_reason));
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

  -- Q3 (audit-8): a quarantined base version (ambiguous legacy authorship) can never
  -- ground a lifecycle transition; reject before any author-set evaluation.
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_quarantine q
              WHERE q.tenant_id = p_tenant_id AND q.golden_record_version_id = v_base.id) THEN
    RAISE EXCEPTION 'base golden version % is quarantined pending recalculation (ambiguous legacy authorship)', p_base_version USING ERRCODE = '42501';
  END IF;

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

  -- C5: validationPassed is a live evaluation of the CURRENT golden payload AND the
  -- entity's active cluster against the published model's blocking quality rules
  -- (all five kinds), not merely a stored-flag read.
  IF v_guards @> '"validationPassed"'::jsonb AND mdm_api.evaluate_blocking_quality(p_tenant_id, v_entity_type, p_master_entity_id, v_base.payload) THEN
    RAISE EXCEPTION 'transition blocked: current golden version fails validation' USING ERRCODE = '55000';
  END IF;

  -- SoD: the base version must have a recorded initiator; unknown initiator blocks.
  SELECT o.initiated_by INTO v_initiator
    FROM mdm_audit.golden_version_origin o
   WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_base.id;
  IF v_initiator IS NULL THEN
    RAISE EXCEPTION 'transition blocked: base golden version % has no recorded initiator', p_base_version USING ERRCODE = '42501';
  END IF;

  -- C4: the base version must have a recorded author set; a missing set blocks.
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                  WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_base.id) THEN
    RAISE EXCEPTION 'cannot transition: base golden version has no recorded author set' USING ERRCODE = '42501';
  END IF;

  -- quorum: approvals whose approver is neither the executor nor the data author, whose
  -- role the policy permits, who actually holds that role in the binding, who is not an
  -- immutable manual-override author bound to the base version, and (C4) who is not a
  -- member of the base version's recorded author set.
  v_required_roles := v_definition->'approvalPolicies'->v_policy->'requiredRoles';
  v_min_approvals := coalesce((v_definition->'approvalPolicies'->v_policy->>'minApprovals')::integer, 1);
  SELECT count(*) INTO v_qualifying
    FROM mdm_data.lifecycle_approval la
   WHERE la.tenant_id = p_tenant_id AND la.master_entity_id = p_master_entity_id
     AND la.event = p_event AND la.base_version = p_base_version
     AND la.approved_by <> mdm_security.current_actor()
     AND la.approved_by <> v_initiator
     AND NOT EXISTS (SELECT 1 FROM mdm_data.manual_override mo WHERE mo.tenant_id = p_tenant_id AND mo.master_entity_id = p_master_entity_id AND mo.locked_by = la.approved_by AND mo.superseded_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_override_author b WHERE b.tenant_id = p_tenant_id AND b.golden_record_version_id = v_base.id AND b.author = la.approved_by)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_base.id AND a.author = la.approved_by)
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

  -- C1: copy provenance forward INCLUDING the immutable override_id binding.
  INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, override_id, selected_at)
  SELECT gen_random_uuid(), tenant_id, v_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, override_id, selected_at
    FROM mdm_data.attribute_provenance
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id;

  -- C1: carry the immutable manual-override authorship forward so the SoD binding
  -- persists across transitions (authorship is independent of override lifecycle).
  INSERT INTO mdm_audit.golden_version_override_author(tenant_id, golden_record_version_id, override_id, author)
  SELECT p_tenant_id, v_id, override_id, author
    FROM mdm_audit.golden_version_override_author
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id;

  -- C3: copy the FULL author set forward (a lifecycle-only new version inherits the
  -- complete set of the base version).
  INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
  SELECT p_tenant_id, v_id, author, author_kind
    FROM mdm_audit.golden_version_author
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id
  ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;

  -- C1 lineage: the TRUE data author (carried forward from the base version's origin)
  -- is the initiator of the new version; the transition EXECUTOR appears only in audit.
  INSERT INTO mdm_audit.golden_version_origin(id, tenant_id, golden_record_version_id, master_entity_id, initiated_by, initiated_via, recorded_at)
  VALUES (gen_random_uuid(), p_tenant_id, v_id, p_master_entity_id, v_initiator, 'recalculation', transaction_timestamp());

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

-- =====================================================================
-- Q3. record_lifecycle_approval -- identical signature; the ONLY change vs V0016 is the
-- quarantine gate inserted immediately after v_base_id is resolved and BEFORE the C4
-- author-set fail-closed check. Every other line is verbatim from V0016.
-- =====================================================================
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
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_request_hash := mdm_api.idem_hash('record-lifecycle-approval', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'event', p_event, 'baseVersion', p_base_version,
      'approverRole', p_approver_role, 'reason', p_reason));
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

  -- Q3 (audit-8): a quarantined base version (ambiguous legacy authorship) can never
  -- ground an approval; reject before any author-set evaluation.
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_quarantine q
              WHERE q.tenant_id = p_tenant_id AND q.golden_record_version_id = v_base_id) THEN
    RAISE EXCEPTION 'base golden version % is quarantined pending recalculation (ambiguous legacy authorship)', p_base_version USING ERRCODE = '42501';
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
  -- C4: an immutable manual-override author bound to the base version's lineage cannot
  -- approve; this survives release/expiry because the binding is append-only.
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_override_author b
              WHERE b.tenant_id = p_tenant_id AND b.golden_record_version_id = v_base_id
                AND b.author = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'a manual-override author cannot approve the transition' USING ERRCODE = '42501';
  END IF;
  -- C4: fail closed if the base version has no recorded author set, and forbid EVERY
  -- author-set member (source / requester / override) from approving.
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                  WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_base_id) THEN
    RAISE EXCEPTION 'cannot approve: base golden version has no recorded author set' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
              WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_base_id
                AND a.author = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'a contributing author of the base version cannot approve the transition' USING ERRCODE = '42501';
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

-- =====================================================================
-- Q1. Append-only fail-closed QUARANTINE authority. Sole CREATE TABLE in this migration
-- and the trailing tenant table (mirroring V0015/V0016). RLS ENABLE+FORCE +
-- tenant_isolation policy + immutable reject_mutation trigger; written/read only through
-- SECURITY DEFINER functions and the migration superuser, so there are NO direct grants
-- to app_runtime.
-- =====================================================================
CREATE TABLE mdm_audit.golden_version_quarantine (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  golden_record_version_id uuid NOT NULL,
  reason text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE (tenant_id, golden_record_version_id),
  FOREIGN KEY (tenant_id, golden_record_version_id) REFERENCES mdm_data.golden_record_version (tenant_id, id)
);
ALTER TABLE mdm_audit.golden_version_quarantine ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_audit.golden_version_quarantine FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_audit.golden_version_quarantine USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
CREATE TRIGGER immutable_golden_version_quarantine BEFORE UPDATE OR DELETE ON mdm_audit.golden_version_quarantine FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
-- Written only through SECURITY DEFINER functions / the migration; no direct grants to
-- app_runtime. Ownership (app_owner) is reassigned by the init/runtime-role provisioning
-- layer, outside the schema migration (mirrors V0015/V0016).

-- =====================================================================
-- Q2. One-time backfill + quarantine of LEGACY golden versions. Runs LAST because it
-- writes into golden_version_quarantine (declared just above) and golden_version_author
-- (V0016). A "legacy" version is one that currently has NO golden_version_author row.
-- Runs as the migration superuser, which bypasses RLS, so cross-tenant reads and the RLS
-- WITH CHECK on the audit tables both pass. The FOR loop's implicit cursor snapshots the
-- legacy set at loop start, so author rows inserted for one version never change which
-- versions are iterated.
--
-- Classification by PROVABILITY (per version V):
--   AMBIGUOUS (-> quarantine, do NOT backfill) if EITHER
--     (a) a provenance row has manual_override = true AND override_id IS NULL
--         (legacy override whose author cannot be proven by immutable id), OR
--     (b) a contributing source_record_version has ingested_by IS NULL
--         (a source author cannot be proven).
--   FULLY PROVABLE otherwise -> backfill the exact author set:
--     source    = DISTINCT source_record_version.ingested_by over ALL provenance rows
--                 (all guaranteed non-NULL by the provability test);
--     override  = DISTINCT manual_override.locked_by bound by immutable override_id
--                 (override_id IS NOT NULL; binds regardless of superseded state);
--     requester = golden_version_origin.initiated_by WHERE initiated_via='change-request'
--                 for exactly this version (the only unambiguous requester link).
-- Fail-closed: provable -> exact backfill; anything ambiguous -> quarantine. Never invent
-- an override_id or an author; never write 'unknown'; never leave an empty permissive set.
-- =====================================================================
DO $backfill$
DECLARE
  v_legacy record;
  v_ambiguous_override boolean;
  v_ambiguous_source boolean;
BEGIN
  FOR v_legacy IN
    SELECT grv.tenant_id AS tenant_id, grv.id AS gvid
      FROM mdm_data.golden_record_version grv
     WHERE NOT EXISTS (
             SELECT 1 FROM mdm_audit.golden_version_author a
              WHERE a.tenant_id = grv.tenant_id AND a.golden_record_version_id = grv.id
           )
  LOOP
    -- (a) legacy manual override whose author cannot be proven by an immutable id.
    SELECT EXISTS (
      SELECT 1 FROM mdm_data.attribute_provenance ap
       WHERE ap.tenant_id = v_legacy.tenant_id
         AND ap.golden_record_version_id = v_legacy.gvid
         AND ap.manual_override = true AND ap.override_id IS NULL
    ) INTO v_ambiguous_override;

    -- (b) a contributing source version whose ingester (author) was never recorded.
    SELECT EXISTS (
      SELECT 1 FROM mdm_data.attribute_provenance ap
        JOIN mdm_data.source_record_version srv
          ON srv.tenant_id = ap.tenant_id AND srv.id = ap.source_record_version_id
       WHERE ap.tenant_id = v_legacy.tenant_id
         AND ap.golden_record_version_id = v_legacy.gvid
         AND srv.ingested_by IS NULL
    ) INTO v_ambiguous_source;

    IF v_ambiguous_override OR v_ambiguous_source THEN
      -- AMBIGUOUS: quarantine with a precise reason; insert NO author rows.
      INSERT INTO mdm_audit.golden_version_quarantine(tenant_id, golden_record_version_id, reason)
      VALUES (
        v_legacy.tenant_id, v_legacy.gvid,
        CASE WHEN v_ambiguous_override
             THEN 'legacy manual override without immutable override_id'
             ELSE 'legacy source version without recorded ingester'
        END
      )
      ON CONFLICT (tenant_id, golden_record_version_id) DO NOTHING;
      CONTINUE;
    END IF;

    -- FULLY PROVABLE: backfill the EXACT author set.
    -- source: every contributing ingester (all non-NULL by the provability test).
    INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
    SELECT DISTINCT v_legacy.tenant_id, v_legacy.gvid, srv.ingested_by, 'source'
      FROM mdm_data.attribute_provenance ap
      JOIN mdm_data.source_record_version srv
        ON srv.tenant_id = ap.tenant_id AND srv.id = ap.source_record_version_id
     WHERE ap.tenant_id = v_legacy.tenant_id
       AND ap.golden_record_version_id = v_legacy.gvid
    ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;

    -- override: manual-override authorship bound by the immutable override_id only
    -- (a fully provable version has no override_id-NULL manual-override rows).
    INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
    SELECT DISTINCT v_legacy.tenant_id, v_legacy.gvid, mo.locked_by, 'override'
      FROM mdm_data.attribute_provenance ap
      JOIN mdm_data.manual_override mo
        ON mo.tenant_id = ap.tenant_id AND mo.id = ap.override_id
     WHERE ap.tenant_id = v_legacy.tenant_id
       AND ap.golden_record_version_id = v_legacy.gvid
       AND ap.override_id IS NOT NULL
    ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;

    -- requester: only on the unambiguous change-request origin link for this version.
    INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
    SELECT DISTINCT v_legacy.tenant_id, v_legacy.gvid, o.initiated_by, 'requester'
      FROM mdm_audit.golden_version_origin o
     WHERE o.tenant_id = v_legacy.tenant_id
       AND o.golden_record_version_id = v_legacy.gvid
       AND o.initiated_via = 'change-request'
       AND o.initiated_by IS NOT NULL
    ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;
  END LOOP;
END
$backfill$;
