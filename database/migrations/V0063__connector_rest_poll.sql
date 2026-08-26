-- V0063 — universal REST poll transport: source type passport, scheduler due-set and run
-- validation. The transport config stores only url, secretRef and an optional dotted arrayPath;
-- the secret value is resolved by the worker from the environment and never stored.

SET search_path = pg_catalog;

ALTER TABLE mdm_control.source_system
  DROP CONSTRAINT IF EXISTS source_system_connection_type_check;

ALTER TABLE mdm_control.source_system
  ADD CONSTRAINT source_system_connection_type_check
  CHECK (connection_type IN ('csv-file', 'rest-api', 'jdbc-pull', 'file-sftp', 'file-s3', 'file-smb'));

CREATE OR REPLACE FUNCTION mdm_api.save_source_transport(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_source_system_id uuid, p_transport_config jsonb, p_schedule_seconds integer,
  p_freshness_expected_seconds integer, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_connection_type text;
  v_format text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_transport_config) <> 'object' THEN
    RAISE EXCEPTION 'transport config must be an object' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  SELECT connection_type INTO v_connection_type
    FROM mdm_control.source_system
   WHERE tenant_id = p_tenant_id AND id = p_source_system_id;
  IF v_connection_type IS NULL THEN
    RAISE EXCEPTION 'source system % does not exist', p_source_system_id USING ERRCODE = '22023';
  END IF;

  IF v_connection_type = 'jdbc-pull' THEN
    IF p_transport_config->>'jdbcUrl' IS NULL OR btrim(p_transport_config->>'jdbcUrl') = ''
       OR p_transport_config->>'username' IS NULL OR btrim(p_transport_config->>'username') = ''
       OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = ''
       OR p_transport_config->>'query' IS NULL OR btrim(p_transport_config->>'query') = '' THEN
      RAISE EXCEPTION 'jdbcUrl, username, secretRef and query are required' USING ERRCODE = '22023';
    END IF;
    IF position(';' in p_transport_config->>'query') > 0 THEN
      RAISE EXCEPTION 'multi-statement queries are forbidden' USING ERRCODE = '22023';
    END IF;
  ELSIF v_connection_type IN ('file-sftp', 'file-s3', 'file-smb') THEN
    v_format := p_transport_config->>'format';
    IF v_format IS NULL OR v_format NOT IN ('csv', 'tsv', 'xlsx', 'json', 'ndjson') THEN
      RAISE EXCEPTION 'format must be one of csv, tsv, xlsx, json, ndjson' USING ERRCODE = '22023';
    END IF;
    IF v_connection_type = 'file-sftp' THEN
      IF p_transport_config->>'host' IS NULL OR btrim(p_transport_config->>'host') = ''
         OR p_transport_config->>'username' IS NULL OR btrim(p_transport_config->>'username') = ''
         OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = ''
         OR p_transport_config->>'remotePath' IS NULL OR btrim(p_transport_config->>'remotePath') = '' THEN
        RAISE EXCEPTION 'host, username, secretRef and remotePath are required' USING ERRCODE = '22023';
      END IF;
    ELSIF v_connection_type = 'file-smb' THEN
      IF p_transport_config->>'host' IS NULL OR btrim(p_transport_config->>'host') = ''
         OR p_transport_config->>'share' IS NULL OR btrim(p_transport_config->>'share') = ''
         OR p_transport_config->>'remotePath' IS NULL OR btrim(p_transport_config->>'remotePath') = ''
         OR p_transport_config->>'username' IS NULL OR btrim(p_transport_config->>'username') = ''
         OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = '' THEN
        RAISE EXCEPTION 'host, share, remotePath, username and secretRef are required' USING ERRCODE = '22023';
      END IF;
    ELSE
      IF p_transport_config->>'endpoint' IS NULL OR btrim(p_transport_config->>'endpoint') = ''
         OR p_transport_config->>'bucket' IS NULL OR btrim(p_transport_config->>'bucket') = ''
         OR p_transport_config->>'objectKey' IS NULL OR btrim(p_transport_config->>'objectKey') = ''
         OR p_transport_config->>'accessKey' IS NULL OR btrim(p_transport_config->>'accessKey') = ''
         OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = '' THEN
        RAISE EXCEPTION 'endpoint, bucket, objectKey, accessKey and secretRef are required' USING ERRCODE = '22023';
      END IF;
    END IF;
  ELSIF v_connection_type = 'rest-api' THEN
    IF p_transport_config->>'url' IS NULL OR btrim(p_transport_config->>'url') = ''
       OR (substr(p_transport_config->>'url', 1, 7) <> 'http://' AND substr(p_transport_config->>'url', 1, 8) <> 'https://')
       OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = '' THEN
      RAISE EXCEPTION 'url (http/https) and secretRef are required' USING ERRCODE = '22023';
    END IF;
    IF p_transport_config->>'arrayPath' IS NOT NULL
       AND p_transport_config->>'arrayPath' !~ '^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$' THEN
      RAISE EXCEPTION 'arrayPath must be a dotted object path' USING ERRCODE = '22023';
    END IF;
  ELSE
    RAISE EXCEPTION 'transport passport cannot be saved for connection type %', v_connection_type USING ERRCODE = '22023';
  END IF;

  IF p_schedule_seconds IS NOT NULL AND p_schedule_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION 'invalid schedule' USING ERRCODE = '22023';
  END IF;
  IF p_freshness_expected_seconds IS NOT NULL AND p_freshness_expected_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION 'invalid freshness expectation' USING ERRCODE = '22023';
  END IF;

  v_hash := mdm_api.idem_hash('save-source-transport', jsonb_build_object(
      'sourceSystemId', p_source_system_id, 'transportConfig', p_transport_config,
      'scheduleSeconds', p_schedule_seconds, 'freshnessExpectedSeconds', p_freshness_expected_seconds,
      'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'save-source-transport', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  UPDATE mdm_control.source_system
     SET transport_config = p_transport_config,
         schedule_seconds = p_schedule_seconds,
         freshness_expected_seconds = p_freshness_expected_seconds
   WHERE tenant_id = p_tenant_id AND id = p_source_system_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'source-system.transport-updated', 'source-system', p_source_system_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('transportKeys', (SELECT coalesce(jsonb_agg(k), '[]'::jsonb) FROM jsonb_object_keys(p_transport_config) k)));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-system.transport-updated.v1', 'source-system', p_source_system_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('sourceSystemId', p_source_system_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'save-source-transport', p_source_system_id);
  RETURN p_source_system_id;
END
$function$;

ALTER FUNCTION mdm_api.save_source_transport(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer, integer, text) OWNER TO app_owner;
REVOKE ALL ON FUNCTION mdm_api.save_source_transport(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.save_source_transport(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer, integer, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.save_source_transport(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer, integer, text) TO app_owner;

CREATE OR REPLACE FUNCTION mdm_api.create_source_system(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_name text, p_description text, p_connection_type text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_code text;
  v_hash text;
  v_existing uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' OR p_connection_type NOT IN ('csv-file', 'rest-api', 'jdbc-pull', 'file-sftp', 'file-s3', 'file-smb') THEN
    RAISE EXCEPTION 'invalid source system' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('create-source-system', jsonb_build_object(
      'name', p_name, 'description', coalesce(p_description, ''), 'connectionType', p_connection_type, 'reason', p_reason));

  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'create-source-system', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  v_id := gen_random_uuid();
  v_code := 'sys-' || substr(replace(v_id::text, '-', ''), 1, 12);

  INSERT INTO mdm_control.source_system(id, tenant_id, code, name, description, connection_type, secret_ref, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, v_code, p_name, coalesce(p_description, ''), p_connection_type, NULL, 'active', transaction_timestamp(), mdm_security.current_actor());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'source-system.created', 'source-system', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('code', v_code, 'connectionType', p_connection_type));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-system.created.v1', 'source-system', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('code', v_code));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'create-source-system', v_id);
  RETURN v_id;
END
$function$;

ALTER FUNCTION mdm_api.create_source_system(uuid, text, uuid, uuid, uuid, text, text, text, text) OWNER TO app_owner;
REVOKE ALL ON FUNCTION mdm_api.create_source_system(uuid, text, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.create_source_system(uuid, text, uuid, uuid, uuid, text, text, text, text) TO app_runtime;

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
  IF v_connection_type NOT IN ('jdbc-pull', 'file-sftp', 'file-s3', 'file-smb', 'rest-api') OR v_status IS DISTINCT FROM 'active' THEN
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
       AND ss.connection_type IN ('jdbc-pull', 'file-sftp', 'file-s3', 'file-smb', 'rest-api')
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

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, p_actor_id, 'service', 'connector.run-recorded', 'source-object', p_source_object_id, NULL, 1, p_reason, transaction_timestamp(), v_run_id, v_run_id,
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
   WHERE ss.connection_type IN ('jdbc-pull', 'file-sftp', 'file-s3', 'file-smb', 'rest-api')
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
