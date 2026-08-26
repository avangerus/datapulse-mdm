-- V0046 — allow jdbc-pull in the DB-authoritative create_source_system function.
--
-- V0045 widened the table constraint and added the connector framework, but the original
-- SECURITY DEFINER function still validated connection_type against ('csv-file','rest-api').
-- This replacement keeps the exact V0018 body and only opens the type registry to jdbc-pull.

SET LOCAL search_path = pg_catalog;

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
  IF p_name IS NULL OR btrim(p_name) = '' OR p_connection_type NOT IN ('csv-file', 'rest-api', 'jdbc-pull') THEN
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
