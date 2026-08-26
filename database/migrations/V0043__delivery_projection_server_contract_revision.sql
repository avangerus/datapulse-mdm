-- V0043 — make delivery projection contract numbering server-authoritative.
--
-- V0027 already serializes projection changes under the subscription advisory lock, but its
-- caller-provided p_contract_revision can make two concurrent admins persist the same (or a
-- regressing) contract number. The request field remains accepted for legacy wire compatibility
-- and remains part of the idempotency body hash; it no longer controls immutable stored metadata.
-- Every successful append now uses the locked current maximum + 1.

SET search_path = pg_catalog;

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
  -- Validate before any lock or receipt: an invalid request leaves no side effect.
  v_model_version := mdm_api.validate_field_allowlist(p_tenant_id, v_entity_type, p_field_allowlist);
  v_hash := mdm_api.idem_hash('set-projection', jsonb_build_object(
      'subscriptionId', p_subscription_id, 'fieldAllowlist', p_field_allowlist, 'contractRevision', p_contract_revision));

  -- Keep the lock order shared with build_delivery_snapshot and the V0027 implementation.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-snapshot', p_subscription_id), 0));

  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'set-projection', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT max(revision), max(contract_revision) INTO v_revision, v_contract
    FROM mdm_delivery.delivery_projection
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id;
  IF v_revision IS NULL OR v_contract IS NULL THEN
    RAISE EXCEPTION 'subscription does not exist or has no projection' USING ERRCODE = '22023';
  END IF;

  v_proj := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_projection(id, tenant_id, subscription_id, revision, contract_revision, field_allowlist, validated_model_version, created_at, created_by)
  VALUES (v_proj, p_tenant_id, p_subscription_id, v_revision + 1, v_contract + 1, p_field_allowlist, v_model_version, transaction_timestamp(), mdm_security.current_actor());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-projection.revised', 'delivery-subscription', p_subscription_id, v_revision, v_revision + 1, 'new projection revision', transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('projectionId', v_proj, 'revision', v_revision + 1, 'contractRevision', v_contract + 1));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'set-projection', p_subscription_id);
  RETURN p_subscription_id;
END
$function$;
