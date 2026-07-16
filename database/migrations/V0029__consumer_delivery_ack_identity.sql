-- =====================================================================
-- V0029 — Consumer Delivery ack: exact consumer identity + correct audit fact
--         (P3-I3-S2 correction, bounded, append-only over V0001..V0028)
-- =====================================================================
-- Independently-found defects of V0028's mdm_api.record_delivery_ack, corrected
-- append-only WITHOUT editing a byte of any prior migration:
--
--   (A) EXACT CONSUMER IDENTITY. V0028 authorized the ack by the snapshot owner's
--       `sub` ALONE (v_consumer_sub IS DISTINCT FROM p_actor_id). delivery_consumer
--       is UNIQUE (tenant_id, iss, sub) but NOT unique on (tenant_id, sub) (V0024), so
--       two consumers in one tenant may share a `sub` under DIFFERENT `iss`; a caller
--       presenting the same sub but a different iss could acknowledge another consumer's
--       snapshot. iss is not resolvable inside mdm_api (SECURITY DEFINER / GUC-based), so
--       the corrected function is threaded the caller's CANONICAL consumer id — which the
--       application resolves FROM the verified (iss, sub) pair — and authorizes PRIMARILY
--       by v_sub.consumer_id <> p_consumer_id (42501), mirroring build_delivery_snapshot's
--       own-subscription/own-actor check (V0026). The sub-string check is retained as
--       defense-in-depth. This closes the same-sub / different-iss bypass.
--
--   (B) CORRECT IMMUTABLE AUDIT FACT. The ack's audit_event actor_type is 'service' (the
--       caller is an OAuth client_credentials service account), matching
--       build_delivery_snapshot (V0026), not 'user'; and the audit + outbox details now
--       carry the canonical consumerId so the fact is unambiguously tied to the identity
--       that was authority-checked. Append-only: existing history is never rewritten.
--
-- The OLD 9-arg record_delivery_ack (sub-only authority) is DROPPED so app_runtime can no
-- longer execute it and no runtime binding can reach it; the new 10-arg overload is the
-- ONLY record_delivery_ack app_runtime may call. There is NO table/column change:
-- delivery_ack and its immutability trigger + RLS are exactly as V0028 created them, and
-- every existing ack row / audit_event / command_receipt is left byte-identical.
-- V0001..V0028 are not edited.
-- =====================================================================

SET search_path = pg_catalog;

-- Remove the sub-only overload entirely (the identity bypass). Nothing binds the 9-arg form
-- after this migration; the safe 10-arg overload below is its sole replacement.
DROP FUNCTION IF EXISTS mdm_api.record_delivery_ack(uuid, text, uuid, uuid, uuid, uuid, text, text, text);

CREATE FUNCTION mdm_api.record_delivery_ack(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_consumer_id uuid, p_snapshot_id uuid, p_outcome text, p_error_code text, p_error_message text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_id uuid;
  v_snap mdm_delivery.delivery_snapshot%ROWTYPE;
  v_sub mdm_delivery.delivery_subscription%ROWTYPE;
  v_consumer_sub text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  IF p_consumer_id IS NULL THEN
    RAISE EXCEPTION 'consumer is required' USING ERRCODE = '22023';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('INSTALLED', 'FAILED') THEN
    RAISE EXCEPTION 'outcome must be INSTALLED or FAILED' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'FAILED' AND (p_error_code IS NULL OR btrim(p_error_code) = '') THEN
    RAISE EXCEPTION 'errorCode is required when outcome is FAILED' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'INSTALLED' AND (p_error_code IS NOT NULL OR p_error_message IS NOT NULL) THEN
    RAISE EXCEPTION 'errorCode/errorMessage must be absent when outcome is INSTALLED' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);

  -- SECURITY DEFINER: resolve the snapshot WITHOUT a tenant filter so "absent" (22023) and
  -- "exists but not yours" (42501) stay distinct authority categories, never a bare 404.
  SELECT * INTO v_snap FROM mdm_delivery.delivery_snapshot WHERE id = p_snapshot_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'snapshot does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_snap.tenant_id <> p_tenant_id THEN
    RAISE EXCEPTION 'snapshot belongs to a different tenant' USING ERRCODE = '42501';
  END IF;
  IF v_snap.state <> 'READY' THEN
    RAISE EXCEPTION 'snapshot % is not READY', v_snap.id USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_sub FROM mdm_delivery.delivery_subscription WHERE tenant_id = p_tenant_id AND id = v_snap.subscription_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription does not exist' USING ERRCODE = '22023';
  END IF;

  -- PRIMARY identity authorization (mirrors build_delivery_snapshot): the snapshot's
  -- subscription MUST belong to the caller's EXACT canonical consumer id (the application
  -- resolved it from the verified iss+sub). A sub-only check would let a same-sub /
  -- different-iss caller through; this consumer-id check does not.
  IF v_sub.consumer_id <> p_consumer_id THEN
    RAISE EXCEPTION 'snapshot does not belong to the calling consumer' USING ERRCODE = '42501';
  END IF;

  -- DEFENSE IN DEPTH: the asserted actor's sub must also equal the owning consumer's sub.
  -- If the threaded consumer id and the token sub ever disagree, fail closed.
  SELECT sub INTO v_consumer_sub FROM mdm_delivery.delivery_consumer WHERE tenant_id = p_tenant_id AND id = v_sub.consumer_id;
  IF v_consumer_sub IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION 'snapshot does not belong to the calling consumer' USING ERRCODE = '42501';
  END IF;

  -- Idempotency hash is unchanged from V0028 (snapshot + outcome + error): a legitimate
  -- same-key retry by the same consumer converges; a different request under a reused key
  -- 23505-conflicts (409). Consumer identity is enforced above, before begin_idempotent.
  v_hash := mdm_api.idem_hash('record-delivery-ack', jsonb_build_object(
      'snapshotId', p_snapshot_id, 'outcome', p_outcome, 'errorCode', p_error_code, 'errorMessage', p_error_message));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'record-delivery-ack', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_ack(
    id, tenant_id, consumer_id, subscription_id, snapshot_id, snapshot_generation, outcome, error_code, error_message, acknowledged_at)
  VALUES (v_id, p_tenant_id, v_sub.consumer_id, v_sub.id, p_snapshot_id, v_snap.generation, p_outcome, p_error_code, p_error_message, transaction_timestamp());

  -- actor_type = 'service' (client_credentials service account), matching build_delivery_snapshot;
  -- consumerId included so the immutable fact is tied to the authority-checked identity.
  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'delivery-ack.recorded', 'delivery-snapshot', p_snapshot_id, NULL, NULL,
          'consumer acknowledgement: ' || p_outcome, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('ackId', v_id, 'consumerId', v_sub.consumer_id, 'subscriptionId', v_sub.id, 'outcome', p_outcome, 'errorCode', p_error_code));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'delivery-ack.recorded.v1', 'delivery-snapshot', p_snapshot_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('ackId', v_id, 'consumerId', v_sub.consumer_id, 'subscriptionId', v_sub.id, 'outcome', p_outcome));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'record-delivery-ack', v_id);
  RETURN v_id;
END
$function$;

-- Least privilege — the safe overload is the only record_delivery_ack app_runtime may call.
REVOKE ALL ON FUNCTION mdm_api.record_delivery_ack(uuid, text, uuid, uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_delivery_ack(uuid, text, uuid, uuid, uuid, uuid, uuid, text, text, text) TO app_runtime;
