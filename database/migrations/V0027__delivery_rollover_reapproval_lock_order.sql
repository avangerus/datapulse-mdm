-- =====================================================================
-- V0027 — Consumer Delivery V1 surgical closure (P3-I3-S1, two runtime blockers)
-- =====================================================================
-- Append-only over V0024+V0025+V0026 without editing a byte of any prior migration.
-- Closes exactly the two independently-reproduced runtime blockers of the V0026 REJECT:
--
--   BLOCKER 1 — rollover reapproval. The V0025 actor-unique on
--   mdm_delivery.withdrawal_approval — UNIQUE (tenant_id, master_entity_id,
--   effective_golden_record_version_id, approved_by) — forbids the same eligible actor from
--   recording a FRESH approval after a model rollover, even though the required model version
--   changed and the prior (stale) approval no longer qualifies at execute. That is a dead end:
--   the master can never be withdrawn again by the same approver. V0027 replaces that
--   uniqueness with one that ALSO distinguishes model_version + policy, so the exact
--   (golden, model_version, policy, actor) identity is still unique (a repeat under the same
--   golden/model/policy remains a 23505 conflict) but a rollover admits a new approval bound
--   to the new model version. approve_withdrawal's duplicate pre-check is widened to the same
--   exact identity. Old immutable approvals are never rewritten or deleted (this is DDL; the
--   BEFORE UPDATE/DELETE immutability trigger fires on rows, not on ALTER TABLE), and the
--   V0026 stale-invalidation at execute (wa.model_version = v_model_version AND wa.policy =
--   v_policy) is left exactly as-is.
--
--   BLOCKER 2 — ABBA lock order. set_projection took the per-key idempotency lock FIRST
--   (begin_idempotent) and the subscription serial lock SECOND, while build_delivery_snapshot
--   takes the subscription serial lock FIRST and the idempotency lock SECOND. A concurrent
--   set-projection + build on one subscription with a reused Idempotency-Key can therefore
--   deadlock (40P01). V0027 makes set_projection take the subscription serial lock BEFORE
--   begin_idempotent — the SAME order build already uses — so both commands acquire the two
--   locks in one global order. No deadlock is possible: the loser deterministically hits
--   begin_idempotent's 23505 (a 409), the winner returns 202, and neither leaves a partial
--   projection/snapshot/receipt/audit/outbox row. begin_idempotent still serialises per-key,
--   so ordinary monotonicity, projection pinning and same-command retry are unchanged.
--
-- No CREATE TABLE and no signature change: the only schema change is a UNIQUE constraint swap
-- on the existing (immutable, RLS-scoped) withdrawal_approval; the two function bodies are
-- CREATE OR REPLACE with unchanged signatures, so grants/ownership carry over. V0001..V0026
-- are unedited.
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. BLOCKER 1 — rollover reapproval: swap the V0025 actor-unique for a model/policy-aware
--    one. The V0025 constraint is auto-named, so it is located dynamically by its exact column
--    set (never by a guessed generated name) and dropped; a fail-loud RAISE fires if the
--    expected constraint is absent. The replacement is a strict SUPERSET of the dropped
--    columns, so it is WEAKER and every existing immutable row already satisfies it (no row is
--    touched by the validation).
-- =====================================================================
DO $rollover$
DECLARE
  v_conname text;
BEGIN
  SELECT c.conname INTO v_conname
    FROM pg_constraint c
   WHERE c.conrelid = 'mdm_delivery.withdrawal_approval'::regclass
     AND c.contype = 'u'
     AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
            FROM unnest(c.conkey) AS k(attnum)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum)
         = ARRAY['approved_by', 'effective_golden_record_version_id', 'master_entity_id', 'tenant_id']::text[];
  IF v_conname IS NULL THEN
    RAISE EXCEPTION 'V0027: expected V0025 withdrawal_approval actor-unique (tenant_id, master_entity_id, effective_golden_record_version_id, approved_by) not found';
  END IF;
  EXECUTE format('ALTER TABLE mdm_delivery.withdrawal_approval DROP CONSTRAINT %I', v_conname);
END
$rollover$;

ALTER TABLE mdm_delivery.withdrawal_approval
  ADD CONSTRAINT withdrawal_approval_actor_golden_model_unique
  UNIQUE (tenant_id, master_entity_id, effective_golden_record_version_id, model_version, policy, approved_by);

-- =====================================================================
-- 2. BLOCKER 1 — approve_withdrawal: widen the duplicate pre-check to the same exact identity
--    as the new constraint (golden + model_version + policy + actor). Identical to the V0026
--    body in every other respect. Signature unchanged -> grants preserved.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.approve_withdrawal(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_master_entity_id uuid, p_approver_role text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_id uuid;
  v_entity_type text;
  v_pol jsonb;
  v_model_version bigint;
  v_policy text;
  v_required_roles jsonb;
  v_golden_id uuid;
  v_golden_version bigint;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = ''
     OR p_approver_role IS NULL OR btrim(p_approver_role) = '' THEN
    RAISE EXCEPTION 'actor, approver role and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('approve-withdrawal', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'approverRole', p_approver_role, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'approve-withdrawal', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  SELECT entity_type INTO v_entity_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF v_entity_type IS NULL THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  -- Effective PUBLISH golden: the master's latest effective decision (a WITHDRAW counts
  -- only with authorization evidence) must be PUBLISH.
  SELECT latest.golden_record_version_id, gv.version
    INTO v_golden_id, v_golden_version
    FROM (
      SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.decision, pd.golden_record_version_id
        FROM mdm_audit.publication_decision pd
       WHERE pd.tenant_id = p_tenant_id AND pd.master_entity_id = p_master_entity_id
         AND ( pd.decision = 'PUBLISH'
               OR EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_authorization wa
                           WHERE wa.tenant_id = pd.tenant_id AND wa.publication_decision_id = pd.id) )
       ORDER BY pd.master_entity_id, pd.decision_seq DESC
    ) latest
    JOIN mdm_data.golden_record_version gv ON gv.tenant_id = p_tenant_id AND gv.id = latest.golden_record_version_id
   WHERE latest.decision = 'PUBLISH';
  IF v_golden_id IS NULL THEN
    RAISE EXCEPTION 'master % is not currently published; nothing to withdraw', p_master_entity_id USING ERRCODE = '22023';
  END IF;

  -- Withdrawal policy = the model's canonical PUBLISH transition policy (fail closed).
  v_pol := mdm_api.withdrawal_policy(p_tenant_id, v_entity_type);
  v_model_version := (v_pol->>'modelVersion')::bigint;
  v_policy := v_pol->>'policy';
  v_required_roles := v_pol->'requiredRoles';

  -- SoD parity with the golden lifecycle: a quarantined effective golden can never ground
  -- an approval; the golden must have a recorded initiator AND author set.
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_quarantine q
              WHERE q.tenant_id = p_tenant_id AND q.golden_record_version_id = v_golden_id) THEN
    RAISE EXCEPTION 'effective published version is quarantined pending recalculation' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_origin o
                  WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_golden_id AND o.initiated_by IS NOT NULL) THEN
    RAISE EXCEPTION 'cannot approve: effective published version has no recorded initiator' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                  WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_golden_id) THEN
    RAISE EXCEPTION 'cannot approve: effective published version has no recorded author set' USING ERRCODE = '42501';
  END IF;

  -- Role must be permitted by policy and actually held via the protected binding.
  IF NOT (p_approver_role IN (SELECT jsonb_array_elements_text(v_required_roles))) THEN
    RAISE EXCEPTION 'role % is not permitted by withdrawal policy %', p_approver_role, v_policy USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b
                  WHERE b.tenant_id = p_tenant_id AND b.actor_id = mdm_security.current_actor() AND b.role = p_approver_role) THEN
    RAISE EXCEPTION 'actor % does not hold role %', mdm_security.current_actor(), p_approver_role USING ERRCODE = '42501';
  END IF;

  -- SoD: the approver may not be the origin initiator, any author-set member, an immutable
  -- override author, or the holder of an active manual override of the effective golden.
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_origin o
              WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_golden_id AND o.initiated_by = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'the initiator of the published version cannot approve its withdrawal' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
              WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_golden_id AND a.author = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'a contributing author of the published version cannot approve its withdrawal' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_override_author b
              WHERE b.tenant_id = p_tenant_id AND b.golden_record_version_id = v_golden_id AND b.author = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'a manual-override author cannot approve the withdrawal' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_data.manual_override mo
              WHERE mo.tenant_id = p_tenant_id AND mo.master_entity_id = p_master_entity_id
                AND mo.locked_by = mdm_security.current_actor() AND mo.superseded_at IS NULL) THEN
    RAISE EXCEPTION 'a manual-override author cannot approve the withdrawal' USING ERRCODE = '42501';
  END IF;

  -- V0027 rollover reapproval: the duplicate pre-check is bound to the EXACT identity of the
  -- new uniqueness (golden + model_version + policy + actor). A repeat under the same
  -- golden/model/policy is still a 23505 conflict; a fresh approval after a model rollover
  -- (new model_version) is admitted so the same eligible actor can re-approve the new model.
  IF EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_approval
              WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
                AND effective_golden_record_version_id = v_golden_id
                AND model_version = v_model_version AND policy = v_policy
                AND approved_by = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'actor already approved this withdrawal for this model version and policy' USING ERRCODE = '23505';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_delivery.withdrawal_approval(
    id, tenant_id, master_entity_id, effective_golden_record_version_id, effective_version, model_version, policy, approved_by, approver_role, reason, approved_at)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_golden_id, v_golden_version, v_model_version, v_policy, mdm_security.current_actor(), p_approver_role, p_reason, transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-withdrawal.approved', 'master-entity', p_master_entity_id, NULL, NULL, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('withdrawalApprovalId', v_id, 'effectiveGoldenVersionId', v_golden_id, 'modelVersion', v_model_version, 'policy', v_policy));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'approve-withdrawal', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- 3. BLOCKER 2 — set_projection: take the shared subscription serial lock BEFORE
--    begin_idempotent, matching build_delivery_snapshot's order (sub-lock -> idem-lock). This
--    is the sole change from the V0026 body; validation still runs before any receipt, and the
--    idempotency hash/receipt semantics are untouched, so same-command retry, monotonicity and
--    projection pinning are preserved. Signature unchanged -> grants preserved.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.set_projection(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_subscription_id uuid, p_field_allowlist jsonb, p_contract_revision integer)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_entity_type text;
  v_revision integer;
  v_contract integer;
  v_proj uuid;
  v_model_version bigint;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  SELECT entity_type INTO v_entity_type FROM mdm_delivery.delivery_subscription
   WHERE tenant_id = p_tenant_id AND id = p_subscription_id;
  IF v_entity_type IS NULL THEN
    RAISE EXCEPTION 'subscription does not exist' USING ERRCODE = '22023';
  END IF;
  -- Validate BEFORE any lock or receipt: an invalid request leaves no side effect.
  v_model_version := mdm_api.validate_field_allowlist(p_tenant_id, v_entity_type, p_field_allowlist);
  v_hash := mdm_api.idem_hash('set-projection', jsonb_build_object(
      'subscriptionId', p_subscription_id, 'fieldAllowlist', p_field_allowlist, 'contractRevision', p_contract_revision));

  -- V0027 ABBA fix: subscription serial lock FIRST (identical to build_delivery_snapshot), THEN
  -- begin_idempotent's per-key idem lock. One global lock order across both commands: a
  -- set-projection and a build racing on the same subscription with a reused Idempotency-Key
  -- can no longer deadlock (40P01) — the loser deterministically hits begin_idempotent's 23505
  -- (409). This is also the shared serial lock that orders projection creation against snapshot
  -- generation (V0026 monotonicity), so that guarantee is preserved.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-snapshot', p_subscription_id), 0));

  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'set-projection', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT max(revision), max(contract_revision) INTO v_revision, v_contract
    FROM mdm_delivery.delivery_projection
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id;
  IF v_revision IS NULL THEN
    RAISE EXCEPTION 'subscription does not exist or has no projection' USING ERRCODE = '22023';
  END IF;

  v_proj := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_projection(id, tenant_id, subscription_id, revision, contract_revision, field_allowlist, validated_model_version, created_at, created_by)
  VALUES (v_proj, p_tenant_id, p_subscription_id, v_revision + 1, coalesce(p_contract_revision, v_contract + 1), p_field_allowlist, v_model_version, transaction_timestamp(), mdm_security.current_actor());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-projection.revised', 'delivery-subscription', p_subscription_id, v_revision, v_revision + 1, 'new projection revision', transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('projectionId', v_proj, 'revision', v_revision + 1));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'set-projection', p_subscription_id);
  RETURN p_subscription_id;
END
$function$;
