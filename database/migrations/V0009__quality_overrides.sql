CREATE TABLE mdm_data.validation_issue (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  rule_id text NOT NULL CHECK (btrim(rule_id) <> ''),
  attribute_path text CHECK (attribute_path IS NULL OR attribute_path ~ '^/'),
  severity text NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  message text NOT NULL CHECK (btrim(message) <> ''),
  actual_value jsonb,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'waived', 'fixed', 'obsolete')),
  assigned_to text,
  resolved_by text,
  resolution_reason text,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  resolved_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, master_entity_id) REFERENCES mdm_data.master_entity (tenant_id, id),
  CHECK ((status IN ('open', 'acknowledged') AND resolved_at IS NULL) OR (status IN ('waived', 'fixed', 'obsolete') AND resolved_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_validation_issue_active
  ON mdm_data.validation_issue (tenant_id, master_entity_id, rule_id, (coalesce(attribute_path, '')))
  WHERE status IN ('open', 'acknowledged');

ALTER TABLE mdm_data.validation_issue ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.validation_issue FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.validation_issue USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
GRANT SELECT ON mdm_data.validation_issue TO app_runtime;

CREATE TABLE mdm_data.manual_override (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  attribute_path text NOT NULL CHECK (attribute_path ~ '^/'),
  value jsonb NOT NULL,
  locked_by text NOT NULL CHECK (btrim(locked_by) <> ''),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  locked_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  valid_until timestamptz,
  superseded_at timestamptz,
  superseded_by text,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, master_entity_id) REFERENCES mdm_data.master_entity (tenant_id, id),
  CHECK ((superseded_at IS NULL AND superseded_by IS NULL) OR (superseded_at IS NOT NULL AND superseded_by IS NOT NULL))
);

CREATE UNIQUE INDEX uq_manual_override_active
  ON mdm_data.manual_override (tenant_id, master_entity_id, attribute_path)
  WHERE superseded_at IS NULL;

ALTER TABLE mdm_data.manual_override ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.manual_override FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.manual_override USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
GRANT SELECT ON mdm_data.manual_override TO app_runtime;

CREATE FUNCTION mdm_api.reconcile_validation_issues(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_issues jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_entry jsonb;
  v_existing_id uuid;
  v_existing_severity text;
  v_existing_message text;
  v_created integer := 0;
  v_updated integer := 0;
  v_obsoleted integer := 0;
  v_existing_hash text;
  v_existing_result uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_issues) <> 'array' THEN
    RAISE EXCEPTION 'issues must be an array' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'reconcile-validation-issues', p_master_entity_id, encode(digest(p_issues::text, 'sha256'), 'hex')), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_result
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_result;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'validation', p_master_entity_id), 0));
  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  UPDATE mdm_data.validation_issue issue
     SET status = 'obsolete', resolved_at = transaction_timestamp(), resolved_by = p_actor_id, resolution_reason = 'no longer detected'
   WHERE issue.tenant_id = p_tenant_id AND issue.master_entity_id = p_master_entity_id AND issue.status IN ('open', 'acknowledged')
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_issues) reported
        WHERE reported->>'ruleId' = issue.rule_id
          AND coalesce(reported->>'attributePath', '') = coalesce(issue.attribute_path, ''));
  GET DIAGNOSTICS v_obsoleted = ROW_COUNT;

  FOR v_entry IN SELECT jsonb_array_elements(p_issues)
  LOOP
    IF v_entry->>'ruleId' IS NULL OR v_entry->>'severity' IS NULL OR v_entry->>'message' IS NULL THEN
      RAISE EXCEPTION 'issue entries require ruleId, severity and message' USING ERRCODE = '22023';
    END IF;
    SELECT id, severity, message INTO v_existing_id, v_existing_severity, v_existing_message
      FROM mdm_data.validation_issue
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
       AND rule_id = v_entry->>'ruleId'
       AND coalesce(attribute_path, '') = coalesce(v_entry->>'attributePath', '')
       AND status IN ('open', 'acknowledged');
    IF NOT FOUND THEN
      INSERT INTO mdm_data.validation_issue(id, tenant_id, master_entity_id, rule_id, attribute_path, severity, message, actual_value, status, created_at)
      VALUES (gen_random_uuid(), p_tenant_id, p_master_entity_id, v_entry->>'ruleId', v_entry->>'attributePath', v_entry->>'severity', v_entry->>'message', v_entry->'actualValue', 'open', transaction_timestamp());
      v_created := v_created + 1;
    ELSIF v_existing_severity <> v_entry->>'severity' OR v_existing_message <> v_entry->>'message' THEN
      UPDATE mdm_data.validation_issue
         SET severity = v_entry->>'severity', message = v_entry->>'message', actual_value = v_entry->'actualValue'
       WHERE tenant_id = p_tenant_id AND id = v_existing_id;
      v_updated := v_updated + 1;
    END IF;
  END LOOP;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'quality.reconciled', 'master-entity', p_master_entity_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('created', v_created, 'updated', v_updated, 'obsoleted', v_obsoleted));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'quality-issue.recorded.v1', 'master-entity', p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('created', v_created, 'updated', v_updated, 'obsoleted', v_obsoleted));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'reconcile-validation-issues', p_master_entity_id, transaction_timestamp());
  RETURN p_master_entity_id;
END
$function$;

CREATE FUNCTION mdm_api.resolve_validation_issue(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_issue_id uuid,
  p_new_status text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_status text;
  v_master uuid;
  v_existing_hash text;
  v_existing_result uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_new_status NOT IN ('acknowledged', 'waived', 'fixed') THEN
    RAISE EXCEPTION 'unsupported issue resolution status' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'resolve-validation-issue', p_issue_id, p_new_status), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_result
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_result;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'validation-issue', p_issue_id), 0));
  SELECT status, master_entity_id INTO v_status, v_master
    FROM mdm_data.validation_issue
   WHERE tenant_id = p_tenant_id AND id = p_issue_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'validation issue does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_status NOT IN ('open', 'acknowledged') THEN
    RAISE EXCEPTION 'validation issue is already resolved' USING ERRCODE = '55000';
  END IF;

  IF p_new_status = 'acknowledged' THEN
    UPDATE mdm_data.validation_issue
       SET status = 'acknowledged', assigned_to = p_actor_id
     WHERE tenant_id = p_tenant_id AND id = p_issue_id;
  ELSE
    UPDATE mdm_data.validation_issue
       SET status = p_new_status, resolved_at = transaction_timestamp(), resolved_by = p_actor_id, resolution_reason = p_reason
     WHERE tenant_id = p_tenant_id AND id = p_issue_id;
  END IF;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'quality-issue.' || p_new_status, 'validation-issue', p_issue_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', v_master, 'from', v_status));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'quality-issue.resolved.v1', 'validation-issue', p_issue_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('masterEntityId', v_master, 'status', p_new_status));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'resolve-validation-issue', p_issue_id, transaction_timestamp());
  RETURN p_issue_id;
END
$function$;

CREATE FUNCTION mdm_api.set_manual_override(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_attribute_path text,
  p_value jsonb,
  p_valid_until timestamptz,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_previous uuid;
  v_existing_hash text;
  v_existing_result uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_attribute_path IS NULL OR p_attribute_path !~ '^/' THEN
    RAISE EXCEPTION 'attributePath must be a JSON pointer' USING ERRCODE = '22023';
  END IF;
  IF p_value IS NULL THEN
    RAISE EXCEPTION 'override value is required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'set-manual-override', p_master_entity_id, p_attribute_path, encode(digest(p_value::text, 'sha256'), 'hex')), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_result
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_result;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'override', p_master_entity_id, p_attribute_path), 0));
  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  v_id := gen_random_uuid();
  SELECT id INTO v_previous
    FROM mdm_data.manual_override
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND attribute_path = p_attribute_path AND superseded_at IS NULL;
  IF FOUND THEN
    UPDATE mdm_data.manual_override
       SET superseded_at = transaction_timestamp(), superseded_by = v_id::text
     WHERE tenant_id = p_tenant_id AND id = v_previous;
  END IF;

  INSERT INTO mdm_data.manual_override(id, tenant_id, master_entity_id, attribute_path, value, locked_by, reason, locked_at, valid_until)
  VALUES (v_id, p_tenant_id, p_master_entity_id, p_attribute_path, p_value, p_actor_id, p_reason, transaction_timestamp(), p_valid_until);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'manual-override.set', 'manual-override', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', p_master_entity_id, 'attributePath', p_attribute_path, 'supersedes', v_previous));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'manual-override.set.v1', 'master-entity', p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('overrideId', v_id, 'attributePath', p_attribute_path));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'set-manual-override', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.release_manual_override(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_override_id uuid,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_master uuid;
  v_path text;
  v_existing_hash text;
  v_existing_result uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'release-manual-override', p_override_id), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_result
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_result;
  END IF;

  SELECT master_entity_id, attribute_path INTO v_master, v_path
    FROM mdm_data.manual_override
   WHERE tenant_id = p_tenant_id AND id = p_override_id AND superseded_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'active manual override does not exist' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'override', v_master, v_path), 0));
  UPDATE mdm_data.manual_override
     SET superseded_at = transaction_timestamp(), superseded_by = 'released:' || p_actor_id
   WHERE tenant_id = p_tenant_id AND id = p_override_id AND superseded_at IS NULL;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'manual-override.released', 'manual-override', p_override_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', v_master, 'attributePath', v_path));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'manual-override.released.v1', 'master-entity', v_master, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('overrideId', p_override_id, 'attributePath', v_path));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'release-manual-override', p_override_id, transaction_timestamp());
  RETURN p_override_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.reconcile_validation_issues(uuid, text, uuid, uuid, uuid, uuid, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.reconcile_validation_issues(uuid, text, uuid, uuid, uuid, uuid, jsonb, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.resolve_validation_issue(uuid, text, uuid, uuid, uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.resolve_validation_issue(uuid, text, uuid, uuid, uuid, uuid, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.set_manual_override(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.set_manual_override(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, timestamptz, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.release_manual_override(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.release_manual_override(uuid, text, uuid, uuid, uuid, uuid, text) TO app_runtime;
