-- V0020 (P3-I2-R2): move the onboarding mapping validation to the DATABASE trust boundary, validate
-- structural JSON, and bring the onboarding mutation functions to the least-privilege ownership model.
-- Append-only; V0001–V0019 are NOT edited (CREATE OR REPLACE keeps every signature).
--
-- Blockers fixed (independent re-audit of 0e6f000):
--  * A direct app_runtime SQL call to save_mapping_version still accepted a ghost target type, unknown
--    source columns / target attributes, and an arbitrary transform — controller validation did not close
--    the DB boundary. save_mapping_version now calls mdm_api.validate_source_mapping, which fails closed
--    against the published model, the source object's columns, and the closed transform registry.
--  * The functions accepted structurally-invalid JSON (rows/columns that are not objects, missing keys).
--    create_source_object and validate_source_mapping now reject malformed element structure.
--  * The new SECURITY DEFINER functions were owned by postgres (they executed as superuser, bypassing
--    RLS). They are re-owned by app_owner (a NOLOGIN, non-superuser least-privilege role) and granted only
--    the privileges they use, so RLS is now ENFORCED inside them.

-- ============================================================================
-- DB-authoritative mapping validation (fail-closed)
-- ============================================================================
CREATE FUNCTION mdm_api.validate_source_mapping(p_tenant_id uuid, p_source_object_id uuid, p_target_entity_type text, p_mappings jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_definition jsonb;
  v_columns jsonb;
  v_attr_names text[];
  v_required text[];
  v_row jsonb;
  v_col text;
  v_target text;
  v_transform text;
  v_seen text[] := ARRAY[]::text[];
  v_has_ext boolean := false;
  v_a text;
BEGIN
  IF jsonb_typeof(p_mappings) <> 'array' OR jsonb_array_length(p_mappings) = 0 THEN
    RAISE EXCEPTION 'mappings must be a non-empty array' USING ERRCODE = '22023';
  END IF;

  SELECT definition INTO v_definition
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = p_target_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_definition IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', p_target_entity_type USING ERRCODE = '22023';
  END IF;

  SELECT columns INTO v_columns FROM mdm_control.source_object WHERE tenant_id = p_tenant_id AND id = p_source_object_id;
  IF v_columns IS NULL THEN
    RAISE EXCEPTION 'source object % does not exist', p_source_object_id USING ERRCODE = '22023';
  END IF;

  SELECT array_agg(a->>'name'),
         array_remove(array_agg(CASE WHEN (a->>'required')::boolean THEN a->>'name' END), NULL)
    INTO v_attr_names, v_required
    FROM jsonb_array_elements(coalesce(v_definition->'attributes', '[]'::jsonb)) a;

  FOR v_row IN SELECT jsonb_array_elements(p_mappings) LOOP
    IF jsonb_typeof(v_row) <> 'object' THEN
      RAISE EXCEPTION 'each mapping row must be an object' USING ERRCODE = '22023';
    END IF;
    v_col := v_row->>'sourceColumn';
    IF v_col IS NULL OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_columns) c WHERE c->>'name' = v_col) THEN
      RAISE EXCEPTION 'unknown source column: %', coalesce(v_col, '(null)') USING ERRCODE = '22023';
    END IF;
    IF coalesce((v_row->>'ignore')::boolean, false) THEN
      CONTINUE;
    END IF;
    v_target := v_row->>'targetAttribute';
    IF v_target IS NULL OR v_target = '' THEN
      CONTINUE;
    END IF;
    v_transform := coalesce(v_row->>'transform', 'none');
    IF v_transform NOT IN ('none', 'trim', 'lower', 'upper', 'number', 'date', 'phone', 'email', 'default') THEN
      RAISE EXCEPTION 'unknown transform: %', v_transform USING ERRCODE = '22023';
    END IF;
    IF v_target = '__externalId__' THEN
      v_has_ext := true;
    ELSIF NOT (v_target = ANY(v_attr_names)) THEN
      RAISE EXCEPTION 'unknown target attribute: %', v_target USING ERRCODE = '22023';
    END IF;
    IF v_target = ANY(v_seen) THEN
      RAISE EXCEPTION 'target attribute mapped twice: %', v_target USING ERRCODE = '22023';
    END IF;
    v_seen := array_append(v_seen, v_target);
  END LOOP;

  IF NOT v_has_ext THEN
    RAISE EXCEPTION 'no source column is mapped to the external id' USING ERRCODE = '22023';
  END IF;
  IF v_required IS NOT NULL THEN
    FOREACH v_a IN ARRAY v_required LOOP
      IF NOT (v_a = ANY(v_seen)) THEN
        RAISE EXCEPTION 'required attribute not mapped: %', v_a USING ERRCODE = '22023';
      END IF;
    END LOOP;
  END IF;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.validate_source_mapping(uuid, uuid, text, jsonb) FROM PUBLIC;

-- ============================================================================
-- save_mapping_version: enforce the DB-authoritative validation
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
  -- Fail-closed at the DB boundary: even a direct app_runtime call cannot persist a ghost model, an
  -- unknown source column / target attribute, a bad transform, a doubled target, or an unmapped required
  -- attribute.
  PERFORM mdm_api.validate_source_mapping(p_tenant_id, p_source_object_id, p_target_entity_type, p_mappings);

  v_hash := mdm_api.idem_hash('save-mapping-version', jsonb_build_object(
      'sourceObjectId', p_source_object_id, 'targetEntityType', p_target_entity_type, 'mappings', p_mappings, 'reason', p_reason));

  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'save-mapping-version', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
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
-- create_source_object: reject structurally-invalid column JSON (in addition to sample stripping)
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
  IF p_name IS NULL OR btrim(p_name) = '' OR jsonb_typeof(p_columns) <> 'array' OR jsonb_array_length(p_columns) = 0 THEN
    RAISE EXCEPTION 'invalid source object' USING ERRCODE = '22023';
  END IF;
  -- Structural check: every column must be an object with a non-empty name and a type.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_columns) e
     WHERE jsonb_typeof(e) <> 'object' OR e->>'name' IS NULL OR btrim(e->>'name') = '' OR e->>'type' IS NULL OR btrim(e->>'type') = ''
  ) THEN
    RAISE EXCEPTION 'invalid column structure' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);

  -- Privacy: keep only structural metadata (name/type); never persist sample CSV values.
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
-- Least-privilege ownership: run the onboarding functions as app_owner (non-superuser), with only the
-- privileges they use, so RLS is enforced inside them instead of bypassed as superuser.
-- ============================================================================
GRANT USAGE ON SCHEMA mdm_api, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery TO app_owner;
GRANT SELECT, INSERT, UPDATE ON mdm_control.source_system, mdm_control.source_object, mdm_control.mapping_definition, mdm_control.mapping_version TO app_owner;
GRANT SELECT ON mdm_control.model_version TO app_owner;
GRANT INSERT ON mdm_audit.audit_event TO app_owner;
GRANT INSERT ON mdm_delivery.outbox_event TO app_owner;
GRANT EXECUTE ON FUNCTION mdm_security.current_actor(), mdm_security.current_tenant() TO app_owner;
GRANT EXECUTE ON FUNCTION mdm_api.assert_caller_identity(uuid, text) TO app_owner;
GRANT EXECUTE ON FUNCTION mdm_api.idem_hash(text, jsonb) TO app_owner;
GRANT EXECUTE ON FUNCTION mdm_api.begin_idempotent(uuid, uuid, text, text) TO app_owner;
GRANT EXECUTE ON FUNCTION mdm_api.finish_idempotent(uuid, uuid, text, text, uuid) TO app_owner;
GRANT EXECUTE ON FUNCTION mdm_api.validate_source_mapping(uuid, uuid, text, jsonb) TO app_owner;

ALTER FUNCTION mdm_api.validate_source_mapping(uuid, uuid, text, jsonb) OWNER TO app_owner;
ALTER FUNCTION mdm_api.create_source_system(uuid, text, uuid, uuid, uuid, text, text, text, text) OWNER TO app_owner;
ALTER FUNCTION mdm_api.create_source_object(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, text) OWNER TO app_owner;
ALTER FUNCTION mdm_api.save_mapping_version(uuid, text, uuid, uuid, uuid, uuid, text, jsonb, text, text) OWNER TO app_owner;
ALTER FUNCTION mdm_api.activate_mapping_version(uuid, text, uuid, uuid, uuid, uuid, text) OWNER TO app_owner;
