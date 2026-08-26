-- V0045 — JDBC pull connector framework (P3-C1).
--
-- New area, not an edit of V0001..V0044. Adds:
--   * jdbc-pull as a first-class source connection type with a transport passport (jdbcUrl,
--     username, secretRef, query), schedule and freshness expectations;
--   * an append-only connector_run journal so every run start/success/failure is visible and
--     auditable without mutating history;
--   * enqueue-connector-run / save-source-transport as the same idempotent, audited, outbox-ed
--     command family as every other mutation;
--   * record-connector-run as the worker-side freshness journal writer (app_worker only).
--
-- Secrets never enter this schema: transport_config stores only a secretRef; the value is
-- resolved by the application from the environment (AEAD secret storage is a later wave).

SET LOCAL search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- 1. Source system connector passport.
-- ---------------------------------------------------------------------------
ALTER TABLE mdm_control.source_system
  DROP CONSTRAINT IF EXISTS source_system_connection_type_check;

ALTER TABLE mdm_control.source_system
  ADD CONSTRAINT source_system_connection_type_check
  CHECK (connection_type IN ('csv-file', 'rest-api', 'jdbc-pull'));

ALTER TABLE mdm_control.source_system
  ADD COLUMN IF NOT EXISTS transport_config jsonb,
  ADD COLUMN IF NOT EXISTS schedule_seconds integer
    CHECK (schedule_seconds IS NULL OR schedule_seconds BETWEEN 1 AND 604800),
  ADD COLUMN IF NOT EXISTS freshness_expected_seconds integer
    CHECK (freshness_expected_seconds IS NULL OR freshness_expected_seconds BETWEEN 1 AND 604800),
  ADD COLUMN IF NOT EXISTS last_run_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_run_status text
    CHECK (last_run_status IS NULL OR last_run_status IN ('running', 'succeeded', 'failed')),
  ADD COLUMN IF NOT EXISTS last_run_error text,
  ADD COLUMN IF NOT EXISTS last_run_batch_id uuid;

-- ---------------------------------------------------------------------------
-- 2. Append-only connector run journal.
-- ---------------------------------------------------------------------------
CREATE TABLE mdm_control.connector_run (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_object_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('run.started', 'run.succeeded', 'run.failed')),
  batch_id uuid,
  error_code text,
  error_message text,
  occurred_at timestamptz NOT NULL,
  actor text NOT NULL CHECK (btrim(actor) <> ''),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, source_object_id) REFERENCES mdm_control.source_object (tenant_id, id)
);

ALTER TABLE mdm_control.connector_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.connector_run FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.connector_run
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());
CREATE TRIGGER immutable_connector_run
  BEFORE UPDATE OR DELETE ON mdm_control.connector_run
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

CREATE INDEX idx_connector_run_object
  ON mdm_control.connector_run (tenant_id, source_object_id, occurred_at DESC);

GRANT SELECT ON mdm_control.connector_run TO app_runtime;
GRANT SELECT, INSERT ON mdm_control.connector_run TO app_owner;

-- ---------------------------------------------------------------------------
-- 3. Pipeline consumer policy for the connector-pull worker.
-- ---------------------------------------------------------------------------
INSERT INTO mdm_delivery.consumer_event_policy(consumer, event_type) VALUES
  ('connector-pull', 'connector.run.due.v1');

-- ---------------------------------------------------------------------------
-- 4. save_source_transport: idempotent, audited transport passport update.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.save_source_transport(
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
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_transport_config) <> 'object' THEN
    RAISE EXCEPTION 'transport config must be an object' USING ERRCODE = '22023';
  END IF;
  IF p_transport_config->>'jdbcUrl' IS NULL OR btrim(p_transport_config->>'jdbcUrl') = ''
     OR p_transport_config->>'username' IS NULL OR btrim(p_transport_config->>'username') = ''
     OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = ''
     OR p_transport_config->>'query' IS NULL OR btrim(p_transport_config->>'query') = '' THEN
    RAISE EXCEPTION 'jdbcUrl, username, secretRef and query are required' USING ERRCODE = '22023';
  END IF;
  IF position(';' in p_transport_config->>'query') > 0 THEN
    RAISE EXCEPTION 'multi-statement queries are forbidden' USING ERRCODE = '22023';
  END IF;
  IF p_schedule_seconds IS NOT NULL AND p_schedule_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION 'invalid schedule' USING ERRCODE = '22023';
  END IF;
  IF p_freshness_expected_seconds IS NOT NULL AND p_freshness_expected_seconds NOT BETWEEN 1 AND 604800 THEN
    RAISE EXCEPTION 'invalid freshness expectation' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('save-source-transport', jsonb_build_object(
      'sourceSystemId', p_source_system_id, 'transportConfig', p_transport_config,
      'scheduleSeconds', p_schedule_seconds, 'freshnessExpectedSeconds', p_freshness_expected_seconds,
      'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'save-source-transport', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT connection_type INTO v_connection_type
    FROM mdm_control.source_system
   WHERE tenant_id = p_tenant_id AND id = p_source_system_id;
  IF v_connection_type IS DISTINCT FROM 'jdbc-pull' THEN
    RAISE EXCEPTION 'transport passport can only be saved for jdbc-pull sources' USING ERRCODE = '22023';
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

-- ---------------------------------------------------------------------------
-- 5. enqueue_connector_run: user-requested run, same command family.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.enqueue_connector_run(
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
  IF v_connection_type IS DISTINCT FROM 'jdbc-pull' OR v_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'source is not an active jdbc-pull connector' USING ERRCODE = '22023';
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

-- ---------------------------------------------------------------------------
-- 6. record_connector_run: worker-side freshness journal (app_worker only).
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.record_connector_run(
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
  IF NOT EXISTS (
    SELECT 1 FROM mdm_control.source_object so
    JOIN mdm_control.source_system ss
      ON ss.tenant_id = so.tenant_id AND ss.id = so.source_system_id
     WHERE so.tenant_id = p_tenant_id AND so.id = p_source_object_id
       AND ss.connection_type = 'jdbc-pull'
  ) THEN
    RAISE EXCEPTION 'source object % is not a jdbc-pull connector', p_source_object_id USING ERRCODE = '22023';
  END IF;

  -- Worker function: no interactive identity; the tenant/actor GUCs are set from the arguments,
  -- and current_actor()/current_tenant() are used for audit attribution exactly like the pipeline
  -- acknowledgement functions do.
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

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
  VALUES (gen_random_uuid(), p_tenant_id, p_actor_id, 'service', 'connector.run-recorded', 'source-object', p_source_object_id, 1, p_reason, transaction_timestamp(), NULL, NULL,
          jsonb_build_object('runId', v_run_id, 'eventType', p_event_type, 'batchId', p_batch_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'connector.run.recorded.v1', 'source-object', p_source_object_id, 1, transaction_timestamp(), NULL, NULL,
          jsonb_build_object('runId', v_run_id, 'sourceObjectId', p_source_object_id, 'eventType', p_event_type));

  RETURN v_run_id;
END
$function$;

-- ---------------------------------------------------------------------------
-- 7. Least privilege.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION mdm_api.save_source_transport(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.save_source_transport(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer, integer, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.enqueue_connector_run(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.enqueue_connector_run(uuid, text, uuid, uuid, uuid, uuid, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.record_connector_run(uuid, text, uuid, text, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_connector_run(uuid, text, uuid, text, uuid, text, text, text) TO app_worker;

GRANT EXECUTE ON FUNCTION mdm_api.save_source_transport(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer, integer, text) TO app_owner;
GRANT EXECUTE ON FUNCTION mdm_api.enqueue_connector_run(uuid, text, uuid, uuid, uuid, uuid, text) TO app_owner;
GRANT EXECUTE ON FUNCTION mdm_api.record_connector_run(uuid, text, uuid, text, uuid, text, text, text) TO app_owner;

ALTER FUNCTION mdm_api.save_source_transport(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer, integer, text) OWNER TO app_owner;
ALTER FUNCTION mdm_api.enqueue_connector_run(uuid, text, uuid, uuid, uuid, uuid, text) OWNER TO app_owner;
ALTER FUNCTION mdm_api.record_connector_run(uuid, text, uuid, text, uuid, text, text, text) OWNER TO app_owner;
