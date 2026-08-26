-- V0066 — connector profiling, full-snapshot manifest and drift (R1.0/W2′).
--
-- Adds versioned, append-only column profiles per source object (aggregates only: raw sample
-- values are never stored unless the operator explicitly opts in) and a compact full-snapshot
-- presence manifest per successful connector run. Both are tenant-isolated facts with the same
-- SECURITY DEFINER / RLS / immutable discipline as the rest of the product.

SET search_path = pg_catalog;

CREATE TABLE mdm_control.connector_profile (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_object_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  profile jsonb NOT NULL CHECK (jsonb_typeof(profile) = 'object'),
  drift jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(drift) = 'array'),
  created_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_object_id, version),
  FOREIGN KEY (tenant_id, source_object_id) REFERENCES mdm_control.source_object (tenant_id, id)
);

ALTER TABLE mdm_control.connector_profile ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.connector_profile FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.connector_profile
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());
CREATE TRIGGER immutable_connector_profile
  BEFORE UPDATE OR DELETE ON mdm_control.connector_profile
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

CREATE INDEX idx_connector_profile_object
  ON mdm_control.connector_profile (tenant_id, source_object_id, version DESC);

CREATE TABLE mdm_control.connector_slice_manifest (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_object_id uuid NOT NULL,
  run_id uuid NOT NULL,
  external_ids jsonb NOT NULL CHECK (jsonb_typeof(external_ids) = 'array'),
  created_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_object_id, run_id),
  FOREIGN KEY (tenant_id, source_object_id) REFERENCES mdm_control.source_object (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES mdm_control.connector_run (tenant_id, id)
);

ALTER TABLE mdm_control.connector_slice_manifest ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.connector_slice_manifest FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.connector_slice_manifest
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());
CREATE TRIGGER immutable_connector_slice_manifest
  BEFORE UPDATE OR DELETE ON mdm_control.connector_slice_manifest
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

GRANT SELECT ON mdm_control.connector_profile TO app_runtime;
GRANT SELECT, INSERT ON mdm_control.connector_profile TO app_owner;
GRANT SELECT ON mdm_control.connector_slice_manifest TO app_runtime;
GRANT SELECT, INSERT ON mdm_control.connector_slice_manifest TO app_owner;

-- ---------------------------------------------------------------------------
-- save_connector_profile: idempotent, audited profile version creation (API).
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.save_connector_profile(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_source_object_id uuid, p_profile jsonb, p_drift jsonb, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_id uuid;
  v_version bigint;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_profile) <> 'object' OR jsonb_typeof(p_drift) <> 'array' THEN
    RAISE EXCEPTION 'profile must be an object and drift an array' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM mdm_control.source_object
     WHERE tenant_id = p_tenant_id AND id = p_source_object_id
  ) THEN
    RAISE EXCEPTION 'source object does not exist' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('save-connector-profile', jsonb_build_object(
      'sourceObjectId', p_source_object_id, 'profile', p_profile, 'drift', p_drift, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'save-connector-profile', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version
    FROM mdm_control.connector_profile
   WHERE tenant_id = p_tenant_id AND source_object_id = p_source_object_id;
  v_id := gen_random_uuid();
  INSERT INTO mdm_control.connector_profile(
    id, tenant_id, source_object_id, version, profile, drift, created_at, created_by)
  VALUES (
    v_id, p_tenant_id, p_source_object_id, v_version, p_profile, p_drift,
    transaction_timestamp(), mdm_security.current_actor());

  INSERT INTO mdm_audit.audit_event(
    event_id, tenant_id, actor, actor_type, action, object_type, object_id,
    previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (
    gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'connector.profile-saved',
    'source-object', p_source_object_id, NULL, v_version, p_reason, transaction_timestamp(),
    p_request_id, p_correlation_id,
    jsonb_build_object('profileId', v_id, 'version', v_version, 'driftCount', jsonb_array_length(p_drift)));

  INSERT INTO mdm_delivery.outbox_event(
    event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
    occurred_at, correlation_id, causation_id, payload)
  VALUES (
    gen_random_uuid(), p_tenant_id, 'connector.profile.saved.v1', 'source-object',
    p_source_object_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
    jsonb_build_object('profileId', v_id, 'version', v_version, 'driftCount', jsonb_array_length(p_drift)));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'save-connector-profile', v_id);
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.save_connector_profile(uuid, text, uuid, uuid, uuid, uuid, jsonb, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.save_connector_profile(uuid, text, uuid, uuid, uuid, uuid, jsonb, jsonb, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.save_connector_profile(uuid, text, uuid, uuid, uuid, uuid, jsonb, jsonb, text) TO app_owner;
ALTER FUNCTION mdm_api.save_connector_profile(uuid, text, uuid, uuid, uuid, uuid, jsonb, jsonb, text) OWNER TO app_owner;

-- ---------------------------------------------------------------------------
-- record_connector_slice_manifest: worker-side presence manifest (app_worker).
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.record_connector_slice_manifest(
  p_tenant_id uuid, p_actor_id text, p_source_object_id uuid, p_run_id uuid, p_external_ids jsonb, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_external_ids) <> 'array' THEN
    RAISE EXCEPTION 'external ids must be an array' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

  IF NOT EXISTS (
    SELECT 1 FROM mdm_control.connector_run
     WHERE tenant_id = p_tenant_id AND id = p_run_id AND source_object_id = p_source_object_id
       AND event_type = 'run.started'
  ) THEN
    RAISE EXCEPTION 'run % is not a started run of source object %', p_run_id, p_source_object_id USING ERRCODE = '22023';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_control.connector_slice_manifest(
    id, tenant_id, source_object_id, run_id, external_ids, created_at)
  VALUES (v_id, p_tenant_id, p_source_object_id, p_run_id, p_external_ids, transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(
    event_id, tenant_id, actor, actor_type, action, object_type, object_id,
    previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (
    gen_random_uuid(), p_tenant_id, p_actor_id, 'service', 'connector.slice-manifest-recorded',
    'source-object', p_source_object_id, NULL, 1, p_reason, transaction_timestamp(), p_run_id, p_run_id,
    jsonb_build_object('manifestId', v_id, 'runId', p_run_id, 'externalIdCount', jsonb_array_length(p_external_ids)));

  INSERT INTO mdm_delivery.outbox_event(
    event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
    occurred_at, correlation_id, causation_id, payload)
  VALUES (
    gen_random_uuid(), p_tenant_id, 'connector.slice-manifest.recorded.v1', 'source-object',
    p_source_object_id, 1, transaction_timestamp(), p_run_id, p_run_id,
    jsonb_build_object('manifestId', v_id, 'runId', p_run_id, 'externalIdCount', jsonb_array_length(p_external_ids)));

  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.record_connector_slice_manifest(uuid, text, uuid, uuid, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_connector_slice_manifest(uuid, text, uuid, uuid, jsonb, text) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_api.record_connector_slice_manifest(uuid, text, uuid, uuid, jsonb, text) TO app_owner;
ALTER FUNCTION mdm_api.record_connector_slice_manifest(uuid, text, uuid, uuid, jsonb, text) OWNER TO app_owner;
