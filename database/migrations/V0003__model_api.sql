ALTER EXTENSION pgcrypto SET SCHEMA mdm_security;

CREATE FUNCTION mdm_api.create_model_version(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_model_id text,
  p_definition jsonb,
  p_checksum text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_model_id !~ '^[a-z][a-z0-9-]{1,62}$' OR p_checksum !~ '^[a-f0-9]{64}$' OR jsonb_typeof(p_definition) <> 'object' THEN
    RAISE EXCEPTION 'invalid model draft' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'create-model-version', p_model_id, p_checksum), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'model', p_model_id), 0));
  SELECT coalesce(max(version), 0) + 1 INTO v_version
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND model_id = p_model_id;

  v_id := gen_random_uuid();
  INSERT INTO mdm_control.model_version(id, tenant_id, model_id, version, definition, checksum, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_model_id, v_version, p_definition, p_checksum, 'draft', transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'model.drafted', 'model', v_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('modelId', p_model_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'model.drafted.v1', 'model', v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('modelId', p_model_id, 'version', v_version));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'create-model-version', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.publish_model_version(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_model_id text,
  p_base_version bigint,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_definition jsonb;
  v_checksum text;
  v_latest bigint;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-model-version', p_model_id, p_base_version), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'model', p_model_id), 0));
  SELECT max(version) INTO v_latest
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND model_id = p_model_id;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION 'model % does not exist', p_model_id USING ERRCODE = '22023';
  END IF;
  IF v_latest <> p_base_version THEN
    RAISE EXCEPTION 'model % base version % is stale, latest is %', p_model_id, p_base_version, v_latest USING ERRCODE = '40001';
  END IF;

  SELECT definition, checksum INTO v_definition, v_checksum
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND model_id = p_model_id AND version = p_base_version;

  v_version := v_latest + 1;
  v_id := gen_random_uuid();
  INSERT INTO mdm_control.model_version(id, tenant_id, model_id, version, definition, checksum, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_model_id, v_version, v_definition, v_checksum, 'published', transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'model.published', 'model', v_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('modelId', p_model_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'model.published.v1', 'model', v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('modelId', p_model_id, 'version', v_version));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'publish-model-version', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.create_model_version(uuid, text, uuid, uuid, uuid, text, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.create_model_version(uuid, text, uuid, uuid, uuid, text, jsonb, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.publish_model_version(uuid, text, uuid, uuid, uuid, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.publish_model_version(uuid, text, uuid, uuid, uuid, text, bigint, text) TO app_runtime;
