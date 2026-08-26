-- V0051 — SFTP/CSV file connector: transport passport and scheduler due-set.
--
-- Extends the same command family as V0045: a file-sftp source stores host/username/secretRef/
-- remotePath/optional CSV dialect in transport_config and flows through the same connector-pull
-- worker and ingestion contract.

SET search_path = pg_catalog;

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
  ELSIF v_connection_type = 'file-sftp' THEN
    IF p_transport_config->>'host' IS NULL OR btrim(p_transport_config->>'host') = ''
       OR p_transport_config->>'username' IS NULL OR btrim(p_transport_config->>'username') = ''
       OR p_transport_config->>'secretRef' IS NULL OR btrim(p_transport_config->>'secretRef') = ''
       OR p_transport_config->>'remotePath' IS NULL OR btrim(p_transport_config->>'remotePath') = '' THEN
      RAISE EXCEPTION 'host, username, secretRef and remotePath are required' USING ERRCODE = '22023';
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
   WHERE ss.connection_type IN ('jdbc-pull', 'file-sftp')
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
