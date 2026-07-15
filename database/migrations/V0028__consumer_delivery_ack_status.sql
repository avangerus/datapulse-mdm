-- =====================================================================
-- V0028 — Consumer Delivery V1 acknowledgement + delivery status (P3-I3-S2)
-- =====================================================================
-- Adds exactly what S2 needs on top of the frozen V0024..V0027 delivery surface:
--
--   * ACKNOWLEDGEMENT: an append-only ledger of consumer-reported install outcomes
--     (INSTALLED or FAILED) for one snapshot. Recorded ONLY by the verified
--     (iss, sub) consumer that owns the snapshot's subscription (mirrors
--     build_delivery_snapshot's own-subscription/own-actor defense-in-depth
--     checks); a caller whose resolved snapshot belongs to a DIFFERENT tenant or
--     a DIFFERENT consumer is rejected 42501 (HTTP 403) -- not a bare "not
--     found" -- because this is an identity-authority decision (the same
--     category as assert_caller_identity), not a resource-visibility one.
--     "Stale ack must not regress recorded latest" is a structural property of
--     the read side (current-install is always the MAX(snapshot_generation)
--     among INSTALLED acks), not a write-time rule: a late-arriving ack for an
--     older generation is still appended (it is a true historical fact) but can
--     never become "current" once a higher generation has already been acked.
--
--   * DELIVERY STATUS read support: the delivery_ack table is plain
--     app_runtime-readable (RLS tenant-scoped, like every other delivery read
--     table); the operator/consumer status view is composed in the Java read
--     port from delivery_subscription + delivery_ack + delivery_snapshot, no new
--     SECURITY DEFINER function needed for it. Freshness is derived from the
--     ACKED snapshot's own finalized_at against the subscription's
--     target_freshness_seconds (never from ack transmission time).
--
--   * QUARANTINE HTTP surface needs NO new DB logic: mdm_api.list_delivery_quarantine
--     (V0026) is already SECURITY DEFINER, already GRANTed to app_runtime, and
--     already tenant/actor-asserting; S2 only adds a read-port call + HTTP route.
--
-- V0001..V0027 are not edited; this migration only adds V0028.
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. Acknowledgement ledger (append-only)
-- =====================================================================
CREATE TABLE mdm_delivery.delivery_ack (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  consumer_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  snapshot_generation bigint NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('INSTALLED', 'FAILED')),
  error_code text CHECK (error_code IS NULL OR btrim(error_code) <> ''),
  error_message text,
  acknowledged_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, consumer_id) REFERENCES mdm_delivery.delivery_consumer (tenant_id, id),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES mdm_delivery.delivery_subscription (tenant_id, id),
  FOREIGN KEY (tenant_id, snapshot_id) REFERENCES mdm_delivery.delivery_snapshot (tenant_id, id),
  CHECK (
    (outcome = 'INSTALLED' AND error_code IS NULL AND error_message IS NULL) OR
    (outcome = 'FAILED' AND error_code IS NOT NULL)
  )
);

-- Read pattern: "latest INSTALLED by generation" (non-regression projection) and
-- "most recent ack of any outcome" (headline/failed-state signal) per subscription.
CREATE INDEX idx_delivery_ack_subscription_generation
  ON mdm_delivery.delivery_ack (tenant_id, subscription_id, outcome, snapshot_generation DESC);
CREATE INDEX idx_delivery_ack_subscription_recent
  ON mdm_delivery.delivery_ack (tenant_id, subscription_id, acknowledged_at DESC);

ALTER TABLE mdm_delivery.delivery_ack ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_ack FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.delivery_ack
  USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE TRIGGER immutable_delivery_ack
  BEFORE UPDATE OR DELETE ON mdm_delivery.delivery_ack
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

-- =====================================================================
-- 2. record_delivery_ack — canonical idempotent-mutation idiom. Domain
--    validation (including the identity-authority checks) runs BEFORE
--    begin_idempotent, so a rejected ack leaves no receipt/side effect.
-- =====================================================================
CREATE FUNCTION mdm_api.record_delivery_ack(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_snapshot_id uuid, p_outcome text, p_error_code text, p_error_message text)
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

  -- This function runs as the migration superuser (SECURITY DEFINER), so it is not
  -- subject to RLS and resolves the snapshot WITHOUT a tenant filter first: a
  -- genuinely absent id is "does not exist" (22023); an id that exists but belongs
  -- to a DIFFERENT tenant or a DIFFERENT consumer is an AUTHORITY violation
  -- (42501 -> HTTP 403), the same category as assert_caller_identity's own
  -- actor/tenant mismatch -- never a bare 404 that would conflate "doesn't exist"
  -- with "exists but you may not touch it".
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
  SELECT sub INTO v_consumer_sub FROM mdm_delivery.delivery_consumer WHERE tenant_id = p_tenant_id AND id = v_sub.consumer_id;
  IF v_consumer_sub IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION 'snapshot does not belong to the calling consumer' USING ERRCODE = '42501';
  END IF;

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

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-ack.recorded', 'delivery-snapshot', p_snapshot_id, NULL, NULL,
          'consumer acknowledgement: ' || p_outcome, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('ackId', v_id, 'subscriptionId', v_sub.id, 'outcome', p_outcome, 'errorCode', p_error_code));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'delivery-ack.recorded.v1', 'delivery-snapshot', p_snapshot_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('ackId', v_id, 'subscriptionId', v_sub.id, 'outcome', p_outcome));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'record-delivery-ack', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- 3. Grants (least privilege — mirror the existing delivery pattern)
-- =====================================================================
GRANT SELECT ON mdm_delivery.delivery_ack TO app_runtime;

REVOKE ALL ON FUNCTION mdm_api.record_delivery_ack(uuid, text, uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_delivery_ack(uuid, text, uuid, uuid, uuid, uuid, text, text, text) TO app_runtime;
