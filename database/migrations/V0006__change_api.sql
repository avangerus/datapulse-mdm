CREATE TABLE mdm_data.change_request (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  base_version bigint NOT NULL CHECK (base_version > 0),
  patch jsonb NOT NULL CHECK (jsonb_typeof(patch) = 'array'),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'published')),
  requested_by text NOT NULL CHECK (btrim(requested_by) <> ''),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  decided_by text,
  decided_at timestamptz,
  decision_reason text,
  published_golden_version bigint,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, master_entity_id) REFERENCES mdm_data.master_entity (tenant_id, id),
  CHECK ((status IN ('draft', 'submitted') AND decided_at IS NULL) OR status IN ('approved', 'rejected', 'published'))
);

ALTER TABLE mdm_data.change_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.change_request FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.change_request USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
GRANT SELECT ON mdm_data.change_request TO app_runtime;

CREATE FUNCTION mdm_api.create_change_request(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_base_version bigint,
  p_patch jsonb,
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
  IF jsonb_typeof(p_patch) <> 'array' OR jsonb_array_length(p_patch) = 0 THEN
    RAISE EXCEPTION 'patch must be a non-empty array' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'create-change-request', p_master_entity_id, p_base_version, encode(digest(p_patch::text, 'sha256'), 'hex')), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM mdm_data.golden_record_version
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version
  ) THEN
    RAISE EXCEPTION 'base golden version does not exist' USING ERRCODE = '22023';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.change_request(id, tenant_id, master_entity_id, base_version, patch, reason, status, requested_by, created_at)
  VALUES (v_id, p_tenant_id, p_master_entity_id, p_base_version, p_patch, p_reason, 'draft', p_actor_id, transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'change-request.created', 'change-request', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', p_master_entity_id, 'baseVersion', p_base_version));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'change-request.created.v1', 'change-request', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('masterEntityId', p_master_entity_id, 'baseVersion', p_base_version));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'create-change-request', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.transition_change_request(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_change_request_id uuid,
  p_action text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_request mdm_data.change_request%ROWTYPE;
  v_from text;
  v_to text;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_action NOT IN ('submit', 'approve', 'reject') THEN
    RAISE EXCEPTION 'unsupported change request action' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'transition-change-request', p_change_request_id, p_action), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'change-request', p_change_request_id), 0));

  SELECT * INTO v_request
    FROM mdm_data.change_request
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'change request does not exist' USING ERRCODE = '22023';
  END IF;

  v_from := v_request.status;
  IF p_action = 'submit' THEN
    IF v_from <> 'draft' THEN
      RAISE EXCEPTION 'only draft change requests can be submitted' USING ERRCODE = '55000';
    END IF;
    v_to := 'submitted';
    UPDATE mdm_data.change_request
       SET status = v_to
     WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  ELSIF p_action = 'approve' THEN
    IF v_from <> 'submitted' THEN
      RAISE EXCEPTION 'only submitted change requests can be approved' USING ERRCODE = '55000';
    END IF;
    IF v_request.requested_by = p_actor_id THEN
      RAISE EXCEPTION 'self-approval is forbidden' USING ERRCODE = '42501';
    END IF;
    v_to := 'approved';
    UPDATE mdm_data.change_request
       SET status = v_to, decided_by = p_actor_id, decided_at = transaction_timestamp(), decision_reason = p_reason
     WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  ELSE
    IF v_from NOT IN ('submitted', 'approved') THEN
      RAISE EXCEPTION 'only submitted or approved change requests can be rejected' USING ERRCODE = '55000';
    END IF;
    v_to := 'rejected';
    UPDATE mdm_data.change_request
       SET status = v_to, decided_by = p_actor_id, decided_at = transaction_timestamp(), decision_reason = p_reason
     WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  END IF;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'change-request.' || v_to, 'change-request', p_change_request_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('from', v_from, 'to', v_to));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'change-request.' || v_to || '.v1', 'change-request', p_change_request_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('from', v_from, 'to', v_to, 'masterEntityId', v_request.master_entity_id));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'transition-change-request', p_change_request_id, transaction_timestamp());
  RETURN p_change_request_id;
END
$function$;

CREATE FUNCTION mdm_api.publish_change_request(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_change_request_id uuid,
  p_final_payload jsonb,
  p_provenance jsonb,
  p_quality_score numeric,
  p_lifecycle_state text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_request mdm_data.change_request%ROWTYPE;
  v_latest bigint;
  v_version bigint;
  v_golden uuid;
  v_entry jsonb;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_final_payload) <> 'object' OR jsonb_typeof(p_provenance) <> 'array' OR jsonb_array_length(p_provenance) = 0 THEN
    RAISE EXCEPTION 'payload object and non-empty provenance array are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-change-request', p_change_request_id), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'change-request', p_change_request_id), 0));

  SELECT * INTO v_request
    FROM mdm_data.change_request
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'change request does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_request.status <> 'approved' THEN
    RAISE EXCEPTION 'only approved change requests can be published' USING ERRCODE = '55000';
  END IF;
  IF v_request.requested_by = p_actor_id THEN
    RAISE EXCEPTION 'self-publication is forbidden' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', v_request.master_entity_id), 0));

  SELECT max(version) INTO v_latest
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_request.master_entity_id;
  IF v_latest IS NULL OR v_latest <> v_request.base_version THEN
    RAISE EXCEPTION 'golden record moved from base version %, latest is %', v_request.base_version, v_latest USING ERRCODE = '40001';
  END IF;

  v_version := v_latest + 1;
  v_golden := gen_random_uuid();
  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, published_at, lifecycle_state)
  SELECT v_golden, p_tenant_id, v_request.master_entity_id, v_version, base.schema_version, p_final_payload, coalesce(p_quality_score, base.quality_score), 'published', transaction_timestamp(), transaction_timestamp(), coalesce(p_lifecycle_state, base.lifecycle_state)
    FROM mdm_data.golden_record_version base
   WHERE base.tenant_id = p_tenant_id AND base.master_entity_id = v_request.master_entity_id AND base.version = v_request.base_version;

  FOR v_entry IN SELECT jsonb_array_elements(p_provenance)
  LOOP
    INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at)
    VALUES (
      gen_random_uuid(),
      p_tenant_id,
      v_golden,
      v_entry->>'attributePath',
      coalesce(v_entry->'selectedValue', 'null'::jsonb),
      (v_entry->>'sourceRecordVersionId')::uuid,
      v_entry->>'selectionRuleId',
      v_entry->>'functionVersion',
      coalesce((v_entry->>'confidence')::numeric, 0),
      coalesce((v_entry->>'manualOverride')::boolean, false),
      transaction_timestamp()
    );
  END LOOP;

  UPDATE mdm_data.change_request
     SET status = 'published', published_golden_version = v_version
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'change-request.published', 'change-request', p_change_request_id, v_request.base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', v_request.master_entity_id, 'goldenRecordVersionId', v_golden));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'change-request.published.v1', 'change-request', p_change_request_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('masterEntityId', v_request.master_entity_id, 'goldenVersion', v_version));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.published.v1', 'master-entity', v_request.master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_golden, 'changeRequestId', p_change_request_id));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'publish-change-request', v_golden, transaction_timestamp());
  RETURN v_golden;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.create_change_request(uuid, text, uuid, uuid, uuid, uuid, bigint, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.create_change_request(uuid, text, uuid, uuid, uuid, uuid, bigint, jsonb, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.transition_change_request(uuid, text, uuid, uuid, uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.transition_change_request(uuid, text, uuid, uuid, uuid, uuid, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.publish_change_request(uuid, text, uuid, uuid, uuid, uuid, jsonb, jsonb, numeric, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.publish_change_request(uuid, text, uuid, uuid, uuid, uuid, jsonb, jsonb, numeric, text, text) TO app_runtime;
