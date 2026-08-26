-- V0059 — managed push worker contour: enqueue, due-set, attempt journal and consumer policy.
--
-- The scheduler asks the database for due (channel, latest validated READY snapshot) pairs and
-- enqueues one delivery.push.due.v1 per snapshot attempt window; the delivery-push pipeline
-- consumer performs the actual push and records the outcome through record_delivery_push
-- (app_worker only). Retries flow through the existing pipeline budget/quarantine/redrive.

SET search_path = pg_catalog;

INSERT INTO mdm_delivery.consumer_event_policy(consumer, event_type) VALUES
  ('delivery-push', 'delivery.push.due.v1');

-- The push worker reads validated READY snapshots and their items directly (tenant-scoped by RLS),
-- so the existing delivery tables become readable by app_worker as well as app_runtime.
GRANT USAGE ON SCHEMA mdm_delivery TO app_worker;
GRANT SELECT ON mdm_delivery.delivery_subscription TO app_worker;
GRANT SELECT ON mdm_delivery.delivery_projection TO app_worker;
GRANT SELECT ON mdm_delivery.delivery_snapshot TO app_worker;
GRANT SELECT ON mdm_delivery.delivery_snapshot_item TO app_worker;

CREATE OR REPLACE FUNCTION mdm_api.list_due_delivery_push()
RETURNS TABLE(
  tenant_id uuid,
  subscription_id uuid,
  snapshot_id uuid,
  generation bigint,
  attempt_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
  SELECT ch.tenant_id,
         ch.subscription_id,
         sn.id AS snapshot_id,
         sn.generation,
         coalesce((
           SELECT count(*)
             FROM mdm_delivery.delivery_push_attempt pa
            WHERE pa.tenant_id = ch.tenant_id
              AND pa.subscription_id = ch.subscription_id
              AND pa.snapshot_id = sn.id
         ), 0)::bigint AS attempt_count
    FROM mdm_delivery.delivery_channel ch
    JOIN mdm_delivery.delivery_subscription s
      ON s.tenant_id = ch.tenant_id AND s.id = ch.subscription_id
    JOIN mdm_delivery.delivery_projection pj
      ON pj.tenant_id = ch.tenant_id AND pj.subscription_id = ch.subscription_id
    JOIN LATERAL (
      SELECT sn2.id, sn2.generation
        FROM mdm_delivery.delivery_snapshot sn2
       WHERE sn2.tenant_id = ch.tenant_id
         AND sn2.subscription_id = ch.subscription_id
         AND sn2.state = 'READY'
       ORDER BY sn2.generation DESC
       LIMIT 1
    ) sn ON true
   WHERE ch.active
     AND s.active
     AND pj.validated_model_version IS NOT NULL
     AND pj.revision = (
           SELECT max(pj2.revision)
             FROM mdm_delivery.delivery_projection pj2
            WHERE pj2.tenant_id = ch.tenant_id AND pj2.subscription_id = ch.subscription_id
         )
     AND (
           ch.last_generation IS NULL
           OR ch.last_generation < sn.generation
           OR (
                ch.last_status = 'failed'
                AND (
                  SELECT count(*)
                    FROM mdm_delivery.delivery_push_attempt pa
                   WHERE pa.tenant_id = ch.tenant_id
                     AND pa.subscription_id = ch.subscription_id
                     AND pa.snapshot_id = sn.id
                ) < 8
              )
         )
     AND NOT EXISTS (
           SELECT 1
             FROM mdm_delivery.outbox_event o
             JOIN mdm_delivery.pipeline_event_state st
               ON st.tenant_id = o.tenant_id AND st.event_id = o.event_id
              AND st.consumer = 'delivery-push'
            WHERE o.tenant_id = ch.tenant_id
              AND o.event_type = 'delivery.push.due.v1'
              AND o.aggregate_id = ch.subscription_id
              AND st.state IN ('pending', 'waiting', 'quarantined')
         )
   ORDER BY ch.tenant_id, ch.subscription_id, sn.generation;
$function$;

REVOKE ALL ON FUNCTION mdm_api.list_due_delivery_push() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.list_due_delivery_push() TO app_worker;

CREATE FUNCTION mdm_api.enqueue_delivery_push(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_subscription_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_event_id uuid;
  v_channel_id uuid;
  v_snapshot_id uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('enqueue-delivery-push', jsonb_build_object(
      'subscriptionId', p_subscription_id, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'enqueue-delivery-push', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT ch.id, sn.id INTO v_channel_id, v_snapshot_id
    FROM mdm_delivery.delivery_channel ch
    JOIN mdm_delivery.delivery_subscription s
      ON s.tenant_id = ch.tenant_id AND s.id = ch.subscription_id
    JOIN LATERAL (
      SELECT sn2.id
        FROM mdm_delivery.delivery_snapshot sn2
       WHERE sn2.tenant_id = ch.tenant_id
         AND sn2.subscription_id = ch.subscription_id
         AND sn2.state = 'READY'
       ORDER BY sn2.generation DESC
       LIMIT 1
    ) sn ON true
   WHERE ch.tenant_id = p_tenant_id AND ch.subscription_id = p_subscription_id AND ch.active AND s.active;
  IF v_channel_id IS NULL THEN
    RAISE EXCEPTION 'subscription has no active channel or no ready snapshot' USING ERRCODE = '22023';
  END IF;

  v_event_id := gen_random_uuid();
  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (v_event_id, p_tenant_id, 'delivery.push.due.v1', 'delivery-subscription', p_subscription_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('subscriptionId', p_subscription_id, 'snapshotId', v_snapshot_id));

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-push.enqueued', 'delivery-subscription', p_subscription_id, NULL, NULL, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('channelId', v_channel_id, 'snapshotId', v_snapshot_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'enqueue-delivery-push', v_event_id);
  RETURN v_event_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.enqueue_delivery_push(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.enqueue_delivery_push(uuid, text, uuid, uuid, uuid, uuid, text) TO app_runtime;

CREATE FUNCTION mdm_api.record_delivery_push(
  p_tenant_id uuid, p_actor_id text, p_subscription_id uuid, p_snapshot_id uuid, p_status text,
  p_error_code text, p_error_message text, p_bytes_written bigint, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_attempt_id uuid;
  v_generation bigint;
  v_channel_id uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_status NOT IN ('succeeded', 'failed') THEN
    RAISE EXCEPTION 'push status must be succeeded or failed' USING ERRCODE = '22023';
  END IF;
  IF p_status = 'failed' AND (p_error_code IS NULL OR btrim(p_error_code) = '') THEN
    RAISE EXCEPTION 'errorCode is required when push failed' USING ERRCODE = '22023';
  END IF;
  IF p_bytes_written IS NOT NULL AND p_bytes_written < 0 THEN
    RAISE EXCEPTION 'bytesWritten must not be negative' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

  SELECT sn.generation, ch.id INTO v_generation, v_channel_id
    FROM mdm_delivery.delivery_snapshot sn
    JOIN mdm_delivery.delivery_channel ch
      ON ch.tenant_id = sn.tenant_id AND ch.subscription_id = sn.subscription_id
   WHERE sn.tenant_id = p_tenant_id AND sn.id = p_snapshot_id
     AND sn.subscription_id = p_subscription_id;
  IF v_channel_id IS NULL THEN
    RAISE EXCEPTION 'snapshot does not belong to a channel subscription' USING ERRCODE = '22023';
  END IF;

  v_attempt_id := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_push_attempt(
    id, tenant_id, subscription_id, snapshot_id, generation, status,
    error_code, error_message, bytes_written, pushed_at, actor, reason)
  VALUES (
    v_attempt_id, p_tenant_id, p_subscription_id, p_snapshot_id, v_generation, p_status,
    p_error_code, p_error_message, p_bytes_written, transaction_timestamp(), p_actor_id, p_reason);

  UPDATE mdm_delivery.delivery_channel
     SET last_snapshot_id = p_snapshot_id,
         last_generation = v_generation,
         last_status = p_status,
         last_error_code = CASE WHEN p_status = 'failed' THEN p_error_code ELSE NULL END,
         last_error_message = CASE WHEN p_status = 'failed' THEN p_error_message ELSE NULL END,
         last_pushed_at = transaction_timestamp(),
         updated_at = transaction_timestamp()
   WHERE tenant_id = p_tenant_id AND id = v_channel_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, p_actor_id, 'service', 'delivery-push.recorded', 'delivery-subscription', p_subscription_id, NULL, NULL, p_reason, transaction_timestamp(), v_attempt_id, v_attempt_id,
          jsonb_build_object('attemptId', v_attempt_id, 'snapshotId', p_snapshot_id, 'status', p_status, 'bytesWritten', p_bytes_written));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'delivery-push.recorded.v1', 'delivery-subscription', p_subscription_id, 1, transaction_timestamp(), v_attempt_id, v_attempt_id,
          jsonb_build_object('attemptId', v_attempt_id, 'subscriptionId', p_subscription_id, 'status', p_status));

  RETURN v_attempt_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.record_delivery_push(uuid, text, uuid, uuid, text, text, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_delivery_push(uuid, text, uuid, uuid, text, text, text, bigint, text) TO app_worker;
