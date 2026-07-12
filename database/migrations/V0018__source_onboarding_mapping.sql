-- V0018: source onboarding & mapping configuration (Control Plane).
--
-- Adds the minimal versioned configuration needed for the model-designer / integration-specialist
-- onboarding path (P3-I2): a source system, its discovered objects (columns), and a versioned mapping
-- from source columns to a published model's attributes. These are Control Plane configuration tables
-- (mdm_control), tenant-isolated by RLS exactly like model_version. Append-only versioning for mappings
-- (a change is a new mapping_version; only status/active pointer are updated, never mapping content).
--
-- No connection secret is stored in cleartext: only an optional secret_ref (a reference to a secret held
-- elsewhere). CSV payloads and temporary files are NOT stored here — the real load reuses the existing
-- source-record / ingestion-batch pipeline. Mutations run through mdm_api SECURITY DEFINER functions with
-- the canonical actor+reason+idempotency+audit+outbox contract; app_runtime gets SELECT + EXECUTE only.

CREATE TABLE mdm_control.source_system (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9-]{1,62}$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  description text NOT NULL DEFAULT '',
  connection_type text NOT NULL CHECK (connection_type IN ('csv-file', 'rest-api')),
  secret_ref text CHECK (secret_ref IS NULL OR btrim(secret_ref) <> ''),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE mdm_control.source_object (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_system_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9-]{1,62}$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  -- [{ "name": <col>, "type": <detected type>, "samples": [<string>, ...] }]
  columns jsonb NOT NULL CHECK (jsonb_typeof(columns) = 'array'),
  created_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_system_id, code),
  FOREIGN KEY (tenant_id, source_system_id) REFERENCES mdm_control.source_system (tenant_id, id)
);

CREATE TABLE mdm_control.mapping_definition (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_object_id uuid NOT NULL,
  target_entity_type text NOT NULL CHECK (target_entity_type ~ '^[a-z][a-z0-9-]{1,62}$'),
  active_version bigint CHECK (active_version IS NULL OR active_version > 0),
  created_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_object_id, target_entity_type),
  FOREIGN KEY (tenant_id, source_object_id) REFERENCES mdm_control.source_object (tenant_id, id)
);

CREATE TABLE mdm_control.mapping_version (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  mapping_definition_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version > 0),
  -- [{ "sourceColumn": <col>, "targetAttribute": <attr>, "transform": <id>, "params": {..}, "ignore": <bool> }]
  mappings jsonb NOT NULL CHECK (jsonb_typeof(mappings) = 'array'),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'superseded')),
  created_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, mapping_definition_id, version),
  FOREIGN KEY (tenant_id, mapping_definition_id) REFERENCES mdm_control.mapping_definition (tenant_id, id)
);

CREATE INDEX idx_source_object_system ON mdm_control.source_object (tenant_id, source_system_id);
CREATE INDEX idx_mapping_version_definition ON mdm_control.mapping_version (tenant_id, mapping_definition_id, version DESC);

ALTER TABLE mdm_control.source_system ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.source_system FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.source_system USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_control.source_object ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.source_object FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.source_object USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_control.mapping_definition ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.mapping_definition FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.mapping_definition USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_control.mapping_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.mapping_version FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.mapping_version USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

GRANT SELECT ON mdm_control.source_system, mdm_control.source_object, mdm_control.mapping_definition, mdm_control.mapping_version TO app_runtime;

-- ---- create_source_system -----------------------------------------------------------------------
CREATE FUNCTION mdm_api.create_source_system(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_name text,
  p_description text,
  p_connection_type text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_code text;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' OR p_connection_type NOT IN ('csv-file', 'rest-api') THEN
    RAISE EXCEPTION 'invalid source system' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'create-source-system', p_name, p_connection_type), 'sha256'), 'hex');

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
  -- Technical code is auto-generated (never hand-typed); shown only in technical details.
  v_code := 'sys-' || substr(replace(v_id::text, '-', ''), 1, 12);

  INSERT INTO mdm_control.source_system(id, tenant_id, code, name, description, connection_type, secret_ref, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, v_code, p_name, coalesce(p_description, ''), p_connection_type, NULL, 'active', transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'source-system.created', 'source-system', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('code', v_code, 'connectionType', p_connection_type));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-system.created.v1', 'source-system', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('code', v_code));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'create-source-system', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

-- ---- create_source_object -----------------------------------------------------------------------
CREATE FUNCTION mdm_api.create_source_object(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_source_system_id uuid,
  p_name text,
  p_columns jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_code text;
  v_system uuid;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' OR jsonb_typeof(p_columns) <> 'array' THEN
    RAISE EXCEPTION 'invalid source object' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'create-source-object', p_source_system_id::text, p_name), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  SELECT id INTO v_system FROM mdm_control.source_system
   WHERE tenant_id = p_tenant_id AND id = p_source_system_id;
  IF v_system IS NULL THEN
    RAISE EXCEPTION 'source system % does not exist', p_source_system_id USING ERRCODE = '22023';
  END IF;

  v_id := gen_random_uuid();
  v_code := 'obj-' || substr(replace(v_id::text, '-', ''), 1, 12);

  INSERT INTO mdm_control.source_object(id, tenant_id, source_system_id, code, name, columns, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_source_system_id, v_code, p_name, p_columns, transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'source-object.added', 'source-object', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('code', v_code, 'sourceSystemId', p_source_system_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-object.added.v1', 'source-object', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('code', v_code));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'create-source-object', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

-- ---- save_mapping_version -----------------------------------------------------------------------
CREATE FUNCTION mdm_api.save_mapping_version(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_source_object_id uuid,
  p_target_entity_type text,
  p_mappings jsonb,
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
  v_definition_id uuid;
  v_version bigint;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_target_entity_type !~ '^[a-z][a-z0-9-]{1,62}$' OR p_checksum !~ '^[a-f0-9]{64}$' OR jsonb_typeof(p_mappings) <> 'array' THEN
    RAISE EXCEPTION 'invalid mapping' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'save-mapping-version', p_source_object_id::text, p_target_entity_type, p_checksum), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM mdm_control.source_object WHERE tenant_id = p_tenant_id AND id = p_source_object_id) THEN
    RAISE EXCEPTION 'source object % does not exist', p_source_object_id USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'mapping', p_source_object_id, p_target_entity_type), 0));

  SELECT id INTO v_definition_id FROM mdm_control.mapping_definition
   WHERE tenant_id = p_tenant_id AND source_object_id = p_source_object_id AND target_entity_type = p_target_entity_type;
  IF v_definition_id IS NULL THEN
    v_definition_id := gen_random_uuid();
    INSERT INTO mdm_control.mapping_definition(id, tenant_id, source_object_id, target_entity_type, active_version, created_at, created_by)
    VALUES (v_definition_id, p_tenant_id, p_source_object_id, p_target_entity_type, NULL, transaction_timestamp(), p_actor_id);
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version FROM mdm_control.mapping_version
   WHERE tenant_id = p_tenant_id AND mapping_definition_id = v_definition_id;

  v_id := gen_random_uuid();
  INSERT INTO mdm_control.mapping_version(id, tenant_id, mapping_definition_id, version, mappings, checksum, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, v_definition_id, v_version, p_mappings, p_checksum, 'draft', transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'mapping.saved', 'mapping', v_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('mappingDefinitionId', v_definition_id, 'targetEntityType', p_target_entity_type));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'mapping.saved.v1', 'mapping', v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('mappingDefinitionId', v_definition_id, 'version', v_version));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'save-mapping-version', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

-- ---- activate_mapping_version -------------------------------------------------------------------
CREATE FUNCTION mdm_api.activate_mapping_version(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_mapping_version_id uuid,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_definition_id uuid;
  v_version bigint;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'activate-mapping-version', p_mapping_version_id::text), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  SELECT mapping_definition_id, version INTO v_definition_id, v_version
    FROM mdm_control.mapping_version
   WHERE tenant_id = p_tenant_id AND id = p_mapping_version_id;
  IF v_definition_id IS NULL THEN
    RAISE EXCEPTION 'mapping version % does not exist', p_mapping_version_id USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'mapping-def', v_definition_id), 0));

  UPDATE mdm_control.mapping_version
     SET status = 'superseded'
   WHERE tenant_id = p_tenant_id AND mapping_definition_id = v_definition_id AND status = 'active' AND id <> p_mapping_version_id;

  UPDATE mdm_control.mapping_version
     SET status = 'active'
   WHERE tenant_id = p_tenant_id AND id = p_mapping_version_id;

  UPDATE mdm_control.mapping_definition
     SET active_version = v_version
   WHERE tenant_id = p_tenant_id AND id = v_definition_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'mapping.activated', 'mapping', p_mapping_version_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('mappingDefinitionId', v_definition_id, 'version', v_version));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'mapping.activated.v1', 'mapping', p_mapping_version_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('mappingDefinitionId', v_definition_id, 'version', v_version));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'activate-mapping-version', p_mapping_version_id, transaction_timestamp());
  RETURN p_mapping_version_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.create_source_system(uuid, text, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.create_source_system(uuid, text, uuid, uuid, uuid, text, text, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.create_source_object(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.create_source_object(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.save_mapping_version(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.save_mapping_version(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.activate_mapping_version(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.activate_mapping_version(uuid, text, uuid, uuid, uuid, uuid, text) TO app_runtime;
