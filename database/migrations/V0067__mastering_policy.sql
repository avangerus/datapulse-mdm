-- V0067 — Mastering Policy: versioned composition (R1.0/W3′).
--
-- A policy version is a monotonic number on (domain, entity_type) fixing a VECTOR of component
-- versions (model, sources, mappings, thresholds, publication rules). Drafts and published
-- versions are tenant-isolated; publishing requires an independent data_steward (author cannot
-- publish their own draft — SoD) and every mutation is audited and outboxed.

SET search_path = pg_catalog;

CREATE TABLE mdm_control.mastering_policy (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  domain text NOT NULL CHECK (btrim(domain) <> ''),
  entity_type text NOT NULL CHECK (btrim(entity_type) <> ''),
  version bigint NOT NULL CHECK (version >= 1),
  status text NOT NULL CHECK (status IN ('draft', 'published')),
  component_versions jsonb NOT NULL CHECK (jsonb_typeof(component_versions) = 'object'),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  approved_by text CHECK (approved_by IS NULL OR btrim(approved_by) <> ''),
  created_at timestamptz NOT NULL,
  published_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, domain, entity_type, version)
);

ALTER TABLE mdm_control.mastering_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.mastering_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.mastering_policy
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE TRIGGER immutable_mastering_policy_delete
  BEFORE DELETE ON mdm_control.mastering_policy
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

CREATE INDEX idx_mastering_policy_domain
  ON mdm_control.mastering_policy (tenant_id, domain, entity_type, version DESC);

GRANT SELECT ON mdm_control.mastering_policy TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON mdm_control.mastering_policy TO app_owner;
-- publish_mastering_policy_version verifies the data_steward binding; the function owner needs
-- read access to the protected role binding (runtime roles never get it directly).
GRANT SELECT ON mdm_security.actor_role_binding TO app_owner;

-- ---------------------------------------------------------------------------
-- create_mastering_policy_draft
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.create_mastering_policy_draft(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_domain text, p_entity_type text, p_component_versions jsonb, p_reason text)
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
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = ''
     OR btrim(p_domain) = '' OR btrim(p_entity_type) = '' THEN
    RAISE EXCEPTION 'actor, domain, entity type and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_component_versions) <> 'object' THEN
    RAISE EXCEPTION 'component versions must be an object' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('create-mastering-policy-draft', jsonb_build_object(
      'domain', p_domain, 'entityType', p_entity_type,
      'componentVersions', p_component_versions, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'create-mastering-policy-draft', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version
    FROM mdm_control.mastering_policy
   WHERE tenant_id = p_tenant_id AND domain = p_domain AND entity_type = p_entity_type;
  v_id := gen_random_uuid();
  INSERT INTO mdm_control.mastering_policy(
    id, tenant_id, domain, entity_type, version, status, component_versions, reason,
    created_by, created_at)
  VALUES (
    v_id, p_tenant_id, p_domain, p_entity_type, v_version, 'draft', p_component_versions, p_reason,
    mdm_security.current_actor(), transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(
    event_id, tenant_id, actor, actor_type, action, object_type, object_id,
    previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (
    gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'mastering-policy.drafted',
    'mastering-policy', v_id, NULL, v_version, p_reason, transaction_timestamp(),
    p_request_id, p_correlation_id,
    jsonb_build_object('domain', p_domain, 'entityType', p_entity_type, 'version', v_version));

  INSERT INTO mdm_delivery.outbox_event(
    event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
    occurred_at, correlation_id, causation_id, payload)
  VALUES (
    gen_random_uuid(), p_tenant_id, 'mastering-policy.drafted.v1', 'mastering-policy',
    v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
    jsonb_build_object('domain', p_domain, 'entityType', p_entity_type, 'version', v_version));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'create-mastering-policy-draft', v_id);
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.create_mastering_policy_draft(uuid, text, uuid, uuid, uuid, text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.create_mastering_policy_draft(uuid, text, uuid, uuid, uuid, text, text, jsonb, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.create_mastering_policy_draft(uuid, text, uuid, uuid, uuid, text, text, jsonb, text) TO app_owner;
ALTER FUNCTION mdm_api.create_mastering_policy_draft(uuid, text, uuid, uuid, uuid, text, text, jsonb, text) OWNER TO app_owner;

-- ---------------------------------------------------------------------------
-- publish_mastering_policy_version: independent data_steward approval (SoD).
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.publish_mastering_policy_version(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_policy_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_author text;
  v_version bigint;
  v_domain text;
  v_entity_type text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  SELECT created_by, version, domain, entity_type INTO v_author, v_version, v_domain, v_entity_type
    FROM mdm_control.mastering_policy
   WHERE tenant_id = p_tenant_id AND id = p_policy_id;
  IF v_author IS NULL THEN
    RAISE EXCEPTION 'policy does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_author = mdm_security.current_actor() THEN
    RAISE EXCEPTION 'SoD: the author cannot publish their own policy draft' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM mdm_security.actor_role_binding
     WHERE tenant_id = p_tenant_id AND actor_id = mdm_security.current_actor() AND role = 'data_steward'
  ) THEN
    RAISE EXCEPTION 'publishing requires the data_steward role' USING ERRCODE = '42501';
  END IF;

  UPDATE mdm_control.mastering_policy
     SET status = 'published',
         approved_by = mdm_security.current_actor(),
         published_at = transaction_timestamp()
   WHERE tenant_id = p_tenant_id AND id = p_policy_id AND status = 'draft';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'policy is not a draft or was already published' USING ERRCODE = '22023';
  END IF;

  INSERT INTO mdm_audit.audit_event(
    event_id, tenant_id, actor, actor_type, action, object_type, object_id,
    previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (
    gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'mastering-policy.published',
    'mastering-policy', p_policy_id, NULL, v_version, p_reason, transaction_timestamp(),
    p_request_id, p_correlation_id,
    jsonb_build_object('domain', v_domain, 'entityType', v_entity_type, 'version', v_version));

  INSERT INTO mdm_delivery.outbox_event(
    event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
    occurred_at, correlation_id, causation_id, payload)
  VALUES (
    gen_random_uuid(), p_tenant_id, 'mastering-policy.published.v1', 'mastering-policy',
    p_policy_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
    jsonb_build_object('domain', v_domain, 'entityType', v_entity_type, 'version', v_version));

  RETURN p_policy_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.publish_mastering_policy_version(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.publish_mastering_policy_version(uuid, text, uuid, uuid, uuid, uuid, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.publish_mastering_policy_version(uuid, text, uuid, uuid, uuid, uuid, text) TO app_owner;
ALTER FUNCTION mdm_api.publish_mastering_policy_version(uuid, text, uuid, uuid, uuid, uuid, text) OWNER TO app_owner;
