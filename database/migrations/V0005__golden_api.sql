ALTER TABLE mdm_data.golden_record_version ADD COLUMN lifecycle_state text CHECK (lifecycle_state IS NULL OR lifecycle_state ~ '^[a-z][a-zA-Z0-9-]{1,62}$');

CREATE INDEX idx_golden_record_fts ON mdm_data.golden_record_version USING gin (to_tsvector('simple', (payload)::text));
CREATE INDEX idx_golden_record_latest ON mdm_data.golden_record_version (tenant_id, master_entity_id, version DESC);

CREATE FUNCTION mdm_api.calculate_golden_record(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_schema_version bigint,
  p_payload jsonb,
  p_quality_score numeric,
  p_lifecycle_state text,
  p_provenance jsonb,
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
  v_previous_quality numeric;
  v_entry jsonb;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_payload) <> 'object' OR jsonb_typeof(p_provenance) <> 'array' OR jsonb_array_length(p_provenance) = 0 THEN
    RAISE EXCEPTION 'payload object and non-empty provenance array are required' USING ERRCODE = '22023';
  END IF;
  IF p_quality_score IS NULL OR p_quality_score < 0 OR p_quality_score > 1 THEN
    RAISE EXCEPTION 'quality score must be between zero and one' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'calculate-golden-record', p_master_entity_id, encode(digest(p_payload::text, 'sha256'), 'hex')), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id;
  SELECT quality_score INTO v_previous_quality
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = v_version - 1;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, lifecycle_state)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_version, p_schema_version, p_payload, p_quality_score, 'calculated', transaction_timestamp(), p_lifecycle_state);

  FOR v_entry IN SELECT jsonb_array_elements(p_provenance)
  LOOP
    IF v_entry->>'attributePath' IS NULL OR v_entry->>'sourceRecordVersionId' IS NULL OR v_entry->>'selectionRuleId' IS NULL THEN
      RAISE EXCEPTION 'provenance entries require attributePath, sourceRecordVersionId and selectionRuleId' USING ERRCODE = '22023';
    END IF;
    INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at)
    VALUES (
      gen_random_uuid(),
      p_tenant_id,
      v_id,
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

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'golden-record.calculated', 'master-entity', p_master_entity_id, v_version - 1, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'qualityScore', p_quality_score));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.calculated.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'qualityScore', p_quality_score));

  IF v_previous_quality IS NOT NULL AND v_previous_quality <> p_quality_score THEN
    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.quality-changed.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('previousQualityScore', v_previous_quality, 'qualityScore', p_quality_score));
  END IF;

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'calculate-golden-record', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.publish_golden_record(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_base_version bigint,
  p_lifecycle_state text,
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
  v_latest bigint;
  v_base mdm_data.golden_record_version%ROWTYPE;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-golden-record', p_master_entity_id, p_base_version), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  SELECT max(version) INTO v_latest
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION 'no golden record to publish' USING ERRCODE = '22023';
  END IF;
  IF v_latest <> p_base_version THEN
    RAISE EXCEPTION 'golden record base version % is stale, latest is %', p_base_version, v_latest USING ERRCODE = '40001';
  END IF;

  SELECT * INTO v_base
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version;
  IF v_base.status = 'published' THEN
    RAISE EXCEPTION 'version % is already published' , p_base_version USING ERRCODE = '22023';
  END IF;

  v_version := v_latest + 1;
  v_id := gen_random_uuid();
  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, published_at, lifecycle_state)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_version, v_base.schema_version, v_base.payload, v_base.quality_score, 'published', transaction_timestamp(), transaction_timestamp(), coalesce(p_lifecycle_state, v_base.lifecycle_state));

  INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at)
  SELECT gen_random_uuid(), tenant_id, v_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at
    FROM mdm_data.attribute_provenance
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'golden-record.published', 'master-entity', p_master_entity_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', v_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.published.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'lifecycleState', coalesce(p_lifecycle_state, v_base.lifecycle_state)));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'publish-golden-record', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.calculate_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, jsonb, numeric, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.calculate_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, jsonb, numeric, text, jsonb, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.publish_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.publish_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, text, text) TO app_runtime;
