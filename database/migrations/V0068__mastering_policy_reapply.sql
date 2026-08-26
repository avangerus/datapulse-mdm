-- V0068 — Mastering Policy: explicit reapply operation (R1.0/W3′).
--
-- T2: switching a policy must never silently recalculate already-recorded decisions.
-- "Reapply" is the explicit counterpart: it copies the CURRENT PUBLISHED version's
-- component vector into a NEW DRAFT version (next monotonic number). The draft then
-- goes through the normal SoD publish flow (independent data_steward), so every
-- recalculation is a visible, approved event. Existing decisions are untouched until
-- a later worker pass explicitly consumes the reapply-requested event; no silent
-- backfill happens here.

SET search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- reapply_mastering_policy: create a new draft version from the current published one.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.reapply_mastering_policy(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_policy_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_id uuid;
  v_version bigint;
  v_domain text;
  v_entity_type text;
  v_component_versions jsonb;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = ''
     OR p_policy_id IS NULL THEN
    RAISE EXCEPTION 'actor, policy id and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('reapply-mastering-policy', jsonb_build_object(
      'policyId', p_policy_id, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'reapply-mastering-policy', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT domain, entity_type, component_versions
    INTO v_domain, v_entity_type, v_component_versions
    FROM mdm_control.mastering_policy
   WHERE tenant_id = p_tenant_id AND id = p_policy_id AND status = 'published';
  IF v_domain IS NULL THEN
    RAISE EXCEPTION 'published policy does not exist' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version
    FROM mdm_control.mastering_policy
   WHERE tenant_id = p_tenant_id AND domain = v_domain AND entity_type = v_entity_type;
  v_id := gen_random_uuid();
  INSERT INTO mdm_control.mastering_policy(
    id, tenant_id, domain, entity_type, version, status, component_versions, reason,
    created_by, created_at)
  VALUES (
    v_id, p_tenant_id, v_domain, v_entity_type, v_version, 'draft', v_component_versions,
    'переприменить политику: ' || p_reason,
    mdm_security.current_actor(), transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(
    event_id, tenant_id, actor, actor_type, action, object_type, object_id,
    previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (
    gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'mastering-policy.reapply-requested',
    'mastering-policy', v_id, NULL, v_version, p_reason, transaction_timestamp(),
    p_request_id, p_correlation_id,
    jsonb_build_object('domain', v_domain, 'entityType', v_entity_type, 'version', v_version,
                       'sourcePolicyId', p_policy_id));

  INSERT INTO mdm_delivery.outbox_event(
    event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
    occurred_at, correlation_id, causation_id, payload)
  VALUES (
    gen_random_uuid(), p_tenant_id, 'mastering-policy.reapply-requested.v1', 'mastering-policy',
    v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
    jsonb_build_object('domain', v_domain, 'entityType', v_entity_type, 'version', v_version,
                       'sourcePolicyId', p_policy_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'reapply-mastering-policy', v_id);
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.reapply_mastering_policy(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.reapply_mastering_policy(uuid, text, uuid, uuid, uuid, uuid, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.reapply_mastering_policy(uuid, text, uuid, uuid, uuid, uuid, text) TO app_owner;
ALTER FUNCTION mdm_api.reapply_mastering_policy(uuid, text, uuid, uuid, uuid, uuid, text) OWNER TO app_owner;
