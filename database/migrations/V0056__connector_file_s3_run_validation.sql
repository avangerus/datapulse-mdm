-- V0056 — allow file-s3 in the connector run enqueue/record functions and the scheduler due-set.

SET search_path = pg_catalog;

CREATE OR REPLACE FUNCTION mdm_api.enqueue_connector_run(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_source_object_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_run_id uuid;
  v_source_system_id uuid;
  v_connection_type text;
  v_status text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('enqueue-connector-run', jsonb_build_object(
      'sourceObjectId', p_source_object_id, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'enqueue-connector-run', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT ss.id, ss.connection_type, ss.status INTO v_source_system_id, v_connection_type, v_status
    FROM mdm_control.source_object so
    JOIN mdm_control.source_system ss
      ON ss.tenant_id = so.tenant_id AND ss.id = so.source_system_id
   WHERE so.tenant_id = p_tenant_id AND so.id = p_source_object_id;
  IF v_source_system_id IS NULL THEN
    RAISE EXCEPTION 'source object % does not exist', p_source_object_id USING ERRCODE = '22023';
  END IF;
  IF v_connection_type NOT IN ('jdbc-pull', 'file-sftp', 'file-s3') OR v_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'source is not an active connector' USING ERRCODE = '22023';
  END IF;

  v_run_id := gen_random_uuid();
  INSERT INTO mdm_control.connector_run(id, tenant_id, source_object_id, event_type, batch_id, error_code, error_message, occurred_at, actor, reason)
  VALUES (v_run_id, p_tenant_id, p_source_object_id, 'run.started', NULL, NULL, NULL, transaction_timestamp(), mdm_security.current_actor(), p_reason);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'connector.run-enqueued', 'source-object', p_source_object_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('runId', v_run_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'connector.run.due.v1', 'source-object', p_source_object_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('sourceObjectId', p_source_object_id, 'runId', v_run_id, 'reason', p_reason));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'enqueue-connector-run', v_run_id);
  RETURN v_run_id;
END
$function$;

ALTER FUNCTION mdm_api.enqueue_connector_run(uuid, text, uuid, uuid, uuid, uuid, text) OWNER TO app_owner;
REVOKE ALL ON FUNCTION mdm_api.enqueue_connector_run(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.enqueue_connector_run(uuid, text, uuid, uuid, uuid, uuid, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.enqueue_connector_run(uuid, text, uuid, uuid, uuid, uuid, text) TO app_owner;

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

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

  IF NOT EXISTS (
    SELECT 1 FROM mdm_control.source_object so
    JOIN mdm_control.source_system ss
      ON ss.tenant_id = so.tenant_id AND ss.id = so.source_system_id
     WHERE so.tenant_id = p_tenant_id AND so.id = p_source_object_id
       AND ss.connection_type IN ('jdbc-pull', 'file-sftp', 'file-s3')
  ) THEN
    RAISE EXCEPTION 'source object % is not a connector', p_source_object_id USING ERRCODE = '22023';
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

CREATE OR REPLACE FUNCTION mdm_api.list_due_connector_sources()
RETURNS TABLE(
  tenant_id uuid,
  source_system_id uuid,
  source_object_id uuid,
  source_system_code text,
  target_entity_type text,
  schedule_seconds integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
  SELECT so.tenant_id,
         ss.id AS source_system_id,
         so.id AS source_object_id,
         ss.code AS source_system_code,
         md.target_entity_type,
         ss.schedule_seconds
    FROM mdm_control.source_object so
    JOIN mdm_control.source_system ss
      ON ss.tenant_id = so.tenant_id AND ss.id = so.source_system_id
    JOIN mdm_control.mapping_definition md
      ON md.tenant_id = so.tenant_id AND md.source_object_id = so.id
   WHERE ss.connection_type IN ('jdbc-pull', 'file-sftp', 'file-s3')
     AND ss.status = 'active'
     AND ss.schedule_seconds IS NOT NULL
     AND ss.schedule_seconds BETWEEN 1 AND 604800
     AND md.active_version IS NOT NULL
     AND (
           ss.last_run_at IS NULL
           OR ss.last_run_at + make_interval(secs => ss.schedule_seconds) <= clock_timestamp()
         )
     AND NOT EXISTS (
           SELECT 1
             FROM mdm_delivery.outbox_event o
             JOIN mdm_delivery.pipeline_event_state s
               ON s.tenant_id = o.tenant_id AND s.event_id = o.event_id
              AND s.consumer = 'connector-pull'
            WHERE o.tenant_id = so.tenant_id
              AND o.event_type = 'connector.run.due.v1'
              AND o.aggregate_id = so.id
              AND s.state IN ('pending', 'waiting', 'quarantined')
         )
   ORDER BY so.tenant_id, ss.code, so.id;
$function$;

REVOKE ALL ON FUNCTION mdm_api.list_due_connector_sources() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.list_due_connector_sources() TO app_worker;
