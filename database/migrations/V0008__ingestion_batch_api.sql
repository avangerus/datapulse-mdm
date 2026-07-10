CREATE TABLE mdm_data.ingestion_batch (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_system text NOT NULL CHECK (source_system ~ '^[a-z][a-z0-9-]{1,62}$'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'failed')),
  expected_count bigint,
  submitted_count bigint NOT NULL DEFAULT 0 CHECK (submitted_count >= 0),
  accepted_count bigint NOT NULL DEFAULT 0 CHECK (accepted_count >= 0),
  rejected_count bigint NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  closed_at timestamptz,
  UNIQUE (tenant_id, id),
  CHECK ((status = 'open' AND closed_at IS NULL) OR (status <> 'open' AND closed_at IS NOT NULL))
);

ALTER TABLE mdm_data.ingestion_batch ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.ingestion_batch FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.ingestion_batch USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
GRANT SELECT ON mdm_data.ingestion_batch TO app_runtime;

CREATE TABLE mdm_data.source_record_rejection (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  batch_id uuid,
  source_system text NOT NULL CHECK (btrim(source_system) <> ''),
  source_entity_type text NOT NULL CHECK (btrim(source_entity_type) <> ''),
  external_id text,
  error_code text NOT NULL CHECK (btrim(error_code) <> ''),
  error_message text NOT NULL CHECK (btrim(error_message) <> ''),
  rejected_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  rejected_by text NOT NULL CHECK (btrim(rejected_by) <> ''),
  UNIQUE (tenant_id, id)
);

ALTER TABLE mdm_data.source_record_rejection ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.source_record_rejection FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.source_record_rejection USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
GRANT SELECT ON mdm_data.source_record_rejection TO app_runtime;
CREATE TRIGGER immutable_source_record_rejection BEFORE UPDATE OR DELETE ON mdm_data.source_record_rejection FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

CREATE FUNCTION mdm_api.register_ingestion_batch(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_source_system text,
  p_expected_count bigint,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_source_system !~ '^[a-z][a-z0-9-]{1,62}$' THEN
    RAISE EXCEPTION 'invalid source system' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'register-ingestion-batch', p_source_system, p_request_id), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.ingestion_batch(id, tenant_id, source_system, status, expected_count, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_source_system, 'open', p_expected_count, transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'ingestion.batch-registered', 'ingestion-batch', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('sourceSystem', p_source_system));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'ingestion.batch-registered.v1', 'ingestion-batch', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('sourceSystem', p_source_system));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'register-ingestion-batch', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.close_ingestion_batch(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_batch_id uuid,
  p_submitted_count bigint,
  p_accepted_count bigint,
  p_rejected_count bigint,
  p_status text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_status text;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_status NOT IN ('closed', 'failed') THEN
    RAISE EXCEPTION 'batch can only be closed or failed' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'close-ingestion-batch', p_batch_id, p_status), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'ingestion-batch', p_batch_id), 0));

  SELECT status INTO v_status
    FROM mdm_data.ingestion_batch
   WHERE tenant_id = p_tenant_id AND id = p_batch_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ingestion batch does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'ingestion batch is already closed' USING ERRCODE = '55000';
  END IF;

  UPDATE mdm_data.ingestion_batch
     SET status = p_status,
         submitted_count = coalesce(p_submitted_count, submitted_count),
         accepted_count = coalesce(p_accepted_count, accepted_count),
         rejected_count = coalesce(p_rejected_count, rejected_count),
         closed_at = transaction_timestamp()
   WHERE tenant_id = p_tenant_id AND id = p_batch_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'ingestion.batch-closed', 'ingestion-batch', p_batch_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('status', p_status, 'accepted', p_accepted_count, 'rejected', p_rejected_count));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'ingestion.batch-closed.v1', 'ingestion-batch', p_batch_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('status', p_status, 'accepted', p_accepted_count, 'rejected', p_rejected_count));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'close-ingestion-batch', p_batch_id, transaction_timestamp());
  RETURN p_batch_id;
END
$function$;

CREATE FUNCTION mdm_api.append_source_record_batched(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_batch_id uuid,
  p_source_system text,
  p_source_entity_type text,
  p_external_id text,
  p_canonical_entity_type text,
  p_schema_version bigint,
  p_original_payload jsonb,
  p_normalized_payload jsonb,
  p_checksum text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_source_record_id uuid;
  v_source_version_id uuid;
  v_version bigint;
  v_existing_hash text;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_checksum !~ '^[a-f0-9]{64}$' OR jsonb_typeof(p_original_payload) <> 'object' OR jsonb_typeof(p_normalized_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid checksum or payload' USING ERRCODE = '22023';
  END IF;
  IF p_batch_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM mdm_data.ingestion_batch WHERE tenant_id = p_tenant_id AND id = p_batch_id AND status = 'open'
  ) THEN
    RAISE EXCEPTION 'ingestion batch is not open' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', p_source_system, p_source_entity_type, p_external_id, p_schema_version, p_checksum), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_source_version_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_source_version_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, p_source_system, p_source_entity_type, p_external_id), 0));
  SELECT id INTO v_source_record_id FROM mdm_data.source_record
   WHERE tenant_id = p_tenant_id AND source_system = p_source_system
     AND source_entity_type = p_source_entity_type AND external_id = p_external_id;
  IF NOT FOUND THEN
    v_source_record_id := gen_random_uuid();
    INSERT INTO mdm_data.source_record(id, tenant_id, source_system, source_entity_type, external_id, canonical_entity_type, first_seen_at)
    VALUES (v_source_record_id, p_tenant_id, p_source_system, p_source_entity_type, p_external_id, p_canonical_entity_type, transaction_timestamp());
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version FROM mdm_data.source_record_version
   WHERE tenant_id = p_tenant_id AND source_record_id = v_source_record_id;
  v_source_version_id := gen_random_uuid();
  INSERT INTO mdm_data.source_record_version(id, tenant_id, source_record_id, version, schema_version, original_payload, normalized_payload, checksum, received_at, batch_id)
  VALUES (v_source_version_id, p_tenant_id, v_source_record_id, v_version, p_schema_version, p_original_payload, p_normalized_payload, p_checksum, transaction_timestamp(), p_batch_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'source-record.appended', 'source-record', v_source_record_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('sourceRecordVersionId', v_source_version_id, 'batchId', p_batch_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-record.received.v1', 'source-record', v_source_record_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('sourceRecordVersionId', v_source_version_id, 'canonicalEntityType', p_canonical_entity_type, 'batchId', p_batch_id));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'append-source-record', v_source_version_id, transaction_timestamp());
  RETURN v_source_version_id;
END
$function$;

CREATE FUNCTION mdm_api.reject_source_record(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_batch_id uuid,
  p_source_system text,
  p_source_entity_type text,
  p_external_id text,
  p_error_code text,
  p_error_message text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_error_code IS NULL OR btrim(p_error_code) = '' OR p_error_message IS NULL OR btrim(p_error_message) = '' THEN
    RAISE EXCEPTION 'error code and message are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'reject-source-record', p_source_system, p_source_entity_type, p_external_id, p_error_code, p_request_id), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.source_record_rejection(id, tenant_id, batch_id, source_system, source_entity_type, external_id, error_code, error_message, rejected_at, rejected_by)
  VALUES (v_id, p_tenant_id, p_batch_id, p_source_system, p_source_entity_type, p_external_id, p_error_code, p_error_message, transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'source-record.rejected', 'source-record-rejection', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('errorCode', p_error_code, 'batchId', p_batch_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-record.rejected.v1', 'source-record-rejection', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('errorCode', p_error_code, 'errorMessage', p_error_message, 'batchId', p_batch_id));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'reject-source-record', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.register_ingestion_batch(uuid, text, uuid, uuid, uuid, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.register_ingestion_batch(uuid, text, uuid, uuid, uuid, text, bigint, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.close_ingestion_batch(uuid, text, uuid, uuid, uuid, uuid, bigint, bigint, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.close_ingestion_batch(uuid, text, uuid, uuid, uuid, uuid, bigint, bigint, bigint, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.append_source_record_batched(uuid, text, uuid, uuid, uuid, uuid, text, text, text, text, bigint, jsonb, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.append_source_record_batched(uuid, text, uuid, uuid, uuid, uuid, text, text, text, text, bigint, jsonb, jsonb, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.reject_source_record(uuid, text, uuid, uuid, uuid, uuid, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.reject_source_record(uuid, text, uuid, uuid, uuid, uuid, text, text, text, text, text, text) TO app_runtime;
