-- V0044 — preserve exact idempotent replay across model rollover and fail loudly at integer exhaustion.
--
-- V0043 made contract numbering server-authoritative, but it validated a new projection body
-- before looking up the idempotency receipt. A byte-identical replay can therefore fail after
-- the referenced model changes, even though the original command already committed. This
-- replacement checks the receipt first; a new key still validates inside the same transaction,
-- so an invalid request leaves no receipt or projection behind.
--
-- V0027 historically allowed a caller to persist any positive integer contract revision. The
-- column remains integer for compatibility, so an existing INT_MAX history cannot be appended.
-- The preflight refuses such a populated upgrade, and the function keeps a fail-loud guard for
-- any future exhausted projection revision without rewriting immutable history.

SET search_path = pg_catalog;

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM mdm_delivery.delivery_projection
     GROUP BY tenant_id, subscription_id
    HAVING max(revision) = 2147483647 OR max(contract_revision) = 2147483647
  ) THEN
    RAISE EXCEPTION 'V0044 cannot be applied: a delivery projection revision is exhausted at integer maximum'
      USING ERRCODE = '22003';
  END IF;
END
$preflight$;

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

  -- Hash the complete legacy wire body before taking the shared subscription lock. An exact
  -- replay must be able to return its committed receipt even if the model has since rolled over.
  v_hash := mdm_api.idem_hash('set-projection', jsonb_build_object(
      'subscriptionId', p_subscription_id, 'fieldAllowlist', p_field_allowlist, 'contractRevision', p_contract_revision));

  -- Keep the lock order shared with build_delivery_snapshot and the V0027 implementation.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-snapshot', p_subscription_id), 0));

  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'set-projection', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  -- Only a new idempotency key reaches validation. If validation fails, the transaction rolls
  -- back the provisional receipt, preserving the fail-closed no-side-effect contract.
  v_model_version := mdm_api.validate_field_allowlist(p_tenant_id, v_entity_type, p_field_allowlist);

  SELECT max(revision), max(contract_revision) INTO v_revision, v_contract
    FROM mdm_delivery.delivery_projection
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id;
  IF v_revision IS NULL OR v_contract IS NULL THEN
    RAISE EXCEPTION 'subscription does not exist or has no projection' USING ERRCODE = '22023';
  END IF;
  IF v_revision = 2147483647 OR v_contract = 2147483647 THEN
    RAISE EXCEPTION 'delivery projection revision exhausted at integer maximum' USING ERRCODE = '22003';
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
