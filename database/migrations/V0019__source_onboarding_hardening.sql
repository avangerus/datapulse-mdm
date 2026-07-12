-- V0019 (P3-I2-R1): harden the source-onboarding Control Plane mutations (V0018) to the established
-- V0014/V0015 invariants. Append-only; V0001–V0018 are NOT edited. Every function is CREATE OR REPLACE
-- with the identical signature, so no signature is dropped.
--
-- Defects fixed (audit REJECT of 0997c90):
--  * Identity boundary: V0018 self-set datapulse.actor_id from p_actor_id, letting a caller forge the
--    author. Now every mutation calls mdm_api.assert_caller_identity (passed actor/tenant must equal the
--    authenticated session GUCs set once per transaction by the app_runtime connection).
--  * Idempotency: V0018 hand-rolled a request_hash + receipt check WITHOUT the per-(tenant,key) lock, so
--    concurrent identical retries raced to a 23505 and create_source_system had no lock at all. Now every
--    mutation routes through the lock-first mdm_api.idem_hash + begin_idempotent/finish_idempotent helpers
--    (canonical named-JSON hash over actor + business args; request/correlation ids excluded).
--  * Privacy: source_object.columns must NOT retain sample CSV cell values. create_source_object now
--    strips the "samples" key from every column before storing/hashing, so no CSV content lands in the
--    Control Plane, audit or outbox.
--  * Mapping versioning: a historical mapping_version is immutable (only its status may transition) and
--    neither mapping_version nor mapping_definition may be deleted, so the active pointer can never dangle.

-- ============================================================================
-- create_source_system
-- ============================================================================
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
  IF p_name IS NULL OR btrim(p_name) = '' OR p_connection_type NOT IN ('csv-file', 'rest-api') THEN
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

-- ============================================================================
-- create_source_object  (strips CSV "samples" before storing/hashing)
-- ============================================================================
CREATE OR REPLACE FUNCTION mdm_api.create_source_object(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_source_system_id uuid, p_name text, p_columns jsonb, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_code text;
  v_columns jsonb;
  v_hash text;
  v_existing uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' OR jsonb_typeof(p_columns) <> 'array' THEN
    RAISE EXCEPTION 'invalid source object' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);

  -- Privacy: keep only the structural column metadata (name/type); never persist sample CSV values.
  v_columns := (SELECT coalesce(jsonb_agg(jsonb_build_object('name', elem->>'name', 'type', elem->>'type')), '[]'::jsonb)
                  FROM jsonb_array_elements(p_columns) elem);

  v_hash := mdm_api.idem_hash('create-source-object', jsonb_build_object(
      'sourceSystemId', p_source_system_id, 'name', p_name, 'columns', v_columns, 'reason', p_reason));

  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'create-source-object', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM mdm_control.source_system WHERE tenant_id = p_tenant_id AND id = p_source_system_id) THEN
    RAISE EXCEPTION 'source system % does not exist', p_source_system_id USING ERRCODE = '22023';
  END IF;

  v_id := gen_random_uuid();
  v_code := 'obj-' || substr(replace(v_id::text, '-', ''), 1, 12);

  INSERT INTO mdm_control.source_object(id, tenant_id, source_system_id, code, name, columns, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_source_system_id, v_code, p_name, v_columns, transaction_timestamp(), mdm_security.current_actor());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'source-object.added', 'source-object', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('code', v_code, 'sourceSystemId', p_source_system_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-object.added.v1', 'source-object', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('code', v_code));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'create-source-object', v_id);
  RETURN v_id;
END
$function$;

-- ============================================================================
-- save_mapping_version
-- ============================================================================
CREATE OR REPLACE FUNCTION mdm_api.save_mapping_version(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_source_object_id uuid, p_target_entity_type text, p_mappings jsonb, p_checksum text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_definition_id uuid;
  v_version bigint;
  v_hash text;
  v_existing uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_target_entity_type !~ '^[a-z][a-z0-9-]{1,62}$' OR p_checksum !~ '^[a-f0-9]{64}$' OR jsonb_typeof(p_mappings) <> 'array' THEN
    RAISE EXCEPTION 'invalid mapping' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('save-mapping-version', jsonb_build_object(
      'sourceObjectId', p_source_object_id, 'targetEntityType', p_target_entity_type, 'mappings', p_mappings, 'reason', p_reason));

  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'save-mapping-version', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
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
    VALUES (v_definition_id, p_tenant_id, p_source_object_id, p_target_entity_type, NULL, transaction_timestamp(), mdm_security.current_actor());
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version FROM mdm_control.mapping_version
   WHERE tenant_id = p_tenant_id AND mapping_definition_id = v_definition_id;

  v_id := gen_random_uuid();
  INSERT INTO mdm_control.mapping_version(id, tenant_id, mapping_definition_id, version, mappings, checksum, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, v_definition_id, v_version, p_mappings, p_checksum, 'draft', transaction_timestamp(), mdm_security.current_actor());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'mapping.saved', 'mapping', v_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('mappingDefinitionId', v_definition_id, 'targetEntityType', p_target_entity_type));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'mapping.saved.v1', 'mapping', v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('mappingDefinitionId', v_definition_id, 'version', v_version));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'save-mapping-version', v_id);
  RETURN v_id;
END
$function$;

-- ============================================================================
-- activate_mapping_version
-- ============================================================================
CREATE OR REPLACE FUNCTION mdm_api.activate_mapping_version(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_mapping_version_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_definition_id uuid;
  v_version bigint;
  v_hash text;
  v_existing uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('activate-mapping-version', jsonb_build_object(
      'mappingVersionId', p_mapping_version_id, 'reason', p_reason));

  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'activate-mapping-version', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'activate-mapping-version', p_mapping_version_id);
  RETURN p_mapping_version_id;
END
$function$;

-- ============================================================================
-- Mapping-version immutability: historical content is frozen (only the status may
-- transition draft -> active -> superseded), and neither config row may be deleted,
-- so mapping_definition.active_version can never point at a vanished version.
-- ============================================================================
CREATE FUNCTION mdm_security.reject_mapping_version_content_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'mapping versions are append-only and cannot be deleted' USING ERRCODE = '0A000';
  END IF;
  IF NEW.mapping_definition_id IS DISTINCT FROM OLD.mapping_definition_id
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.mappings IS DISTINCT FROM OLD.mappings
     OR NEW.checksum IS DISTINCT FROM OLD.checksum
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'a historical mapping version is immutable; only its status may change' USING ERRCODE = '0A000';
  END IF;
  RETURN NEW;
END
$function$;

CREATE TRIGGER immutable_mapping_version_content
  BEFORE UPDATE OR DELETE ON mdm_control.mapping_version
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mapping_version_content_change();

CREATE TRIGGER immutable_mapping_definition
  BEFORE DELETE ON mdm_control.mapping_definition
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
