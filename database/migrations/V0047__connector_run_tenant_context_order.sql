-- V0047 — set tenant/actor context before record_connector_run validates the source object.
--
-- V0045 placed the existence check BEFORE set_config, so the SECURITY DEFINER worker function
-- called current_tenant() with no session context and failed with 42501 on every connector run.
-- This replacement keeps the same contract and moves the context setup first.

SET LOCAL search_path = pg_catalog;

CREATE OR REPLACE FUNCTION mdm_api.record_connector_run(
  p_tenant_id uuid, p_actor_id text, p_source_object_id uuid, p_event_type text,
  p_batch_id uuid, p_error_code text, p_error_message text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_run_id uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_event_type NOT IN ('run.started', 'run.succeeded', 'run.failed') THEN
    RAISE EXCEPTION 'unknown connector run event' USING ERRCODE = '22023';
  END IF;

  -- Worker function: no interactive identity; the tenant/actor GUCs are set from the arguments
  -- BEFORE any RLS/current_tenant() evaluation.
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

  IF NOT EXISTS (
    SELECT 1 FROM mdm_control.source_object so
    JOIN mdm_control.source_system ss
      ON ss.tenant_id = so.tenant_id AND ss.id = so.source_system_id
     WHERE so.tenant_id = p_tenant_id AND so.id = p_source_object_id
       AND ss.connection_type = 'jdbc-pull'
  ) THEN
    RAISE EXCEPTION 'source object % is not a jdbc-pull connector', p_source_object_id USING ERRCODE = '22023';
  END IF;

  v_run_id := gen_random_uuid();
  INSERT INTO mdm_control.connector_run(id, tenant_id, source_object_id, event_type, batch_id, error_code, error_message, occurred_at, actor, reason)
  VALUES (v_run_id, p_tenant_id, p_source_object_id, p_event_type, p_batch_id, p_error_code, p_error_message, transaction_timestamp(), p_actor_id, p_reason);

  UPDATE mdm_control.source_system ss
     SET last_run_at = transaction_timestamp(),
         last_run_status = CASE p_event_type WHEN 'run.started' THEN 'running' WHEN 'run.succeeded' THEN 'succeeded' ELSE 'failed' END,
         last_run_error = CASE WHEN p_event_type = 'run.failed' THEN p_error_message ELSE NULL END,
         last_run_batch_id = p_batch_id
    FROM mdm_control.source_object so
   WHERE ss.tenant_id = so.tenant_id AND ss.id = so.source_system_id
     AND so.tenant_id = p_tenant_id AND so.id = p_source_object_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, p_actor_id, 'service', 'connector.run-recorded', 'source-object', p_source_object_id, 1, p_reason, transaction_timestamp(), v_run_id, v_run_id,
          jsonb_build_object('runId', v_run_id, 'eventType', p_event_type, 'batchId', p_batch_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'connector.run.recorded.v1', 'source-object', p_source_object_id, 1, transaction_timestamp(), v_run_id, v_run_id,
          jsonb_build_object('runId', v_run_id, 'sourceObjectId', p_source_object_id, 'eventType', p_event_type));

  RETURN v_run_id;
END
$function$;

ALTER FUNCTION mdm_api.record_connector_run(uuid, text, uuid, text, uuid, text, text, text) OWNER TO app_owner;
REVOKE ALL ON FUNCTION mdm_api.record_connector_run(uuid, text, uuid, text, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_connector_run(uuid, text, uuid, text, uuid, text, text, text) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_api.record_connector_run(uuid, text, uuid, text, uuid, text, text, text) TO app_owner;
