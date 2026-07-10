CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_owner') THEN
    CREATE ROLE app_owner NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    CREATE ROLE app_runtime LOGIN NOINHERIT;
  END IF;
END
$roles$;

CREATE SCHEMA mdm_security;
CREATE SCHEMA mdm_control;
CREATE SCHEMA mdm_data;
CREATE SCHEMA mdm_audit;
CREATE SCHEMA mdm_delivery;
CREATE SCHEMA mdm_api;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery, mdm_api FROM PUBLIC;

CREATE FUNCTION mdm_security.current_tenant()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
  value text;
BEGIN
  value := current_setting('datapulse.tenant_id', true);
  IF value IS NULL OR value = '' THEN
    RAISE EXCEPTION 'tenant context is required' USING ERRCODE = '42501';
  END IF;
  RETURN value::uuid;
END
$function$;

CREATE FUNCTION mdm_security.current_actor()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
  value text;
BEGIN
  value := current_setting('datapulse.actor_id', true);
  IF value IS NULL OR btrim(value) = '' THEN
    RAISE EXCEPTION 'actor context is required' USING ERRCODE = '42501';
  END IF;
  RETURN value;
END
$function$;

CREATE FUNCTION mdm_security.reject_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
  RAISE EXCEPTION '% is append-only; create a new version', TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME
    USING ERRCODE = '55000';
END
$function$;

CREATE TABLE mdm_control.model_version (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  model_id text NOT NULL CHECK (model_id ~ '^[a-z][a-z0-9-]{1,62}$'),
  version bigint NOT NULL CHECK (version > 0),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('draft', 'published', 'deprecated')),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, model_id, version)
);

CREATE TABLE mdm_data.source_record (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_system text NOT NULL CHECK (source_system ~ '^[a-z][a-z0-9-]{1,62}$'),
  source_entity_type text NOT NULL CHECK (source_entity_type ~ '^[a-z][a-z0-9-]{1,62}$'),
  external_id text NOT NULL CHECK (btrim(external_id) <> ''),
  canonical_entity_type text NOT NULL CHECK (canonical_entity_type ~ '^[a-z][a-z0-9-]{1,62}$'),
  first_seen_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_system, source_entity_type, external_id)
);

CREATE TABLE mdm_data.source_record_version (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_record_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version > 0),
  schema_version bigint NOT NULL CHECK (schema_version > 0),
  original_payload jsonb NOT NULL CHECK (jsonb_typeof(original_payload) = 'object'),
  normalized_payload jsonb NOT NULL CHECK (jsonb_typeof(normalized_payload) = 'object'),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  received_at timestamptz NOT NULL,
  batch_id uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_record_id, version),
  FOREIGN KEY (tenant_id, source_record_id) REFERENCES mdm_data.source_record (tenant_id, id)
);

CREATE TABLE mdm_data.master_entity (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  entity_type text NOT NULL CHECK (entity_type ~ '^[a-z][a-z0-9-]{1,62}$'),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE mdm_data.entity_membership (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  source_record_id uuid NOT NULL,
  membership_type text NOT NULL CHECK (membership_type IN ('automatic', 'manual', 'trusted-link', 'imported-link')),
  match_decision_id uuid NOT NULL,
  added_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  added_by text NOT NULL CHECK (btrim(added_by) <> ''),
  removed_at timestamptz,
  removed_by text,
  removal_reason text,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, master_entity_id) REFERENCES mdm_data.master_entity (tenant_id, id),
  FOREIGN KEY (tenant_id, source_record_id) REFERENCES mdm_data.source_record (tenant_id, id),
  CHECK ((removed_at IS NULL AND removed_by IS NULL AND removal_reason IS NULL) OR
         (removed_at IS NOT NULL AND removed_by IS NOT NULL AND btrim(removal_reason) <> '')),
  CHECK (removed_at IS NULL OR removed_at >= added_at)
);

CREATE UNIQUE INDEX uq_membership_active_source
  ON mdm_data.entity_membership (tenant_id, source_record_id)
  WHERE removed_at IS NULL;

CREATE TABLE mdm_data.cannot_link (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  left_source_record_id uuid NOT NULL,
  right_source_record_id uuid NOT NULL,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, left_source_record_id) REFERENCES mdm_data.source_record (tenant_id, id),
  FOREIGN KEY (tenant_id, right_source_record_id) REFERENCES mdm_data.source_record (tenant_id, id),
  CHECK (left_source_record_id < right_source_record_id),
  UNIQUE (tenant_id, left_source_record_id, right_source_record_id)
);

CREATE TABLE mdm_data.golden_record_version (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version > 0),
  schema_version bigint NOT NULL CHECK (schema_version > 0),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  quality_score numeric(5,4) NOT NULL CHECK (quality_score BETWEEN 0 AND 1),
  status text NOT NULL CHECK (status IN ('calculated', 'approved', 'published', 'superseded')),
  calculated_at timestamptz NOT NULL,
  published_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, master_entity_id, version),
  FOREIGN KEY (tenant_id, master_entity_id) REFERENCES mdm_data.master_entity (tenant_id, id),
  CHECK ((status = 'published' AND published_at IS NOT NULL) OR status <> 'published')
);

CREATE TABLE mdm_data.attribute_provenance (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  golden_record_version_id uuid NOT NULL,
  attribute_path text NOT NULL CHECK (attribute_path ~ '^/'),
  selected_value jsonb NOT NULL,
  source_record_version_id uuid NOT NULL,
  selection_rule_id text NOT NULL CHECK (btrim(selection_rule_id) <> ''),
  function_version text,
  confidence numeric(5,4) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  manual_override boolean NOT NULL DEFAULT false,
  selected_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, golden_record_version_id, attribute_path),
  FOREIGN KEY (tenant_id, golden_record_version_id) REFERENCES mdm_data.golden_record_version (tenant_id, id),
  FOREIGN KEY (tenant_id, source_record_version_id) REFERENCES mdm_data.source_record_version (tenant_id, id)
);

CREATE TABLE mdm_audit.audit_event (
  event_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  actor text NOT NULL CHECK (btrim(actor) <> ''),
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'service', 'system')),
  action text NOT NULL CHECK (btrim(action) <> ''),
  object_type text NOT NULL CHECK (btrim(object_type) <> ''),
  object_id uuid NOT NULL,
  previous_version bigint,
  new_version bigint,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  occurred_at timestamptz NOT NULL,
  request_id uuid NOT NULL,
  correlation_id uuid NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  UNIQUE (tenant_id, event_id),
  UNIQUE (tenant_id, request_id, action, object_id)
);

CREATE TABLE mdm_delivery.outbox_event (
  event_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+\.v[1-9][0-9]*$'),
  aggregate_type text NOT NULL CHECK (btrim(aggregate_type) <> ''),
  aggregate_id uuid NOT NULL,
  aggregate_version bigint NOT NULL CHECK (aggregate_version > 0),
  occurred_at timestamptz NOT NULL,
  correlation_id uuid NOT NULL,
  causation_id uuid NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  UNIQUE (tenant_id, event_id)
);

CREATE TABLE mdm_delivery.delivery_attempt (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  consumer text NOT NULL CHECK (btrim(consumer) <> ''),
  attempt integer NOT NULL CHECK (attempt > 0),
  status text NOT NULL CHECK (status IN ('delivered', 'retryable-failure', 'dead-lettered')),
  attempted_at timestamptz NOT NULL,
  error_code text,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, event_id, consumer, attempt),
  FOREIGN KEY (tenant_id, event_id) REFERENCES mdm_delivery.outbox_event (tenant_id, event_id)
);

CREATE TABLE mdm_delivery.command_receipt (
  idempotency_key uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  command_type text NOT NULL CHECK (btrim(command_type) <> ''),
  result_id uuid NOT NULL,
  received_at timestamptz NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);

ALTER TABLE mdm_control.model_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.model_version FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.model_version USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

ALTER TABLE mdm_data.source_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.source_record FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.source_record USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_data.source_record_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.source_record_version FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.source_record_version USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_data.master_entity ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.master_entity FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.master_entity USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_data.entity_membership ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.entity_membership FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.entity_membership USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_data.cannot_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.cannot_link FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.cannot_link USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_data.golden_record_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.golden_record_version FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.golden_record_version USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_data.attribute_provenance ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.attribute_provenance FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.attribute_provenance USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_audit.audit_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_audit.audit_event FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_audit.audit_event USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_delivery.outbox_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.outbox_event FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.outbox_event USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_delivery.delivery_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_attempt FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.delivery_attempt USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
ALTER TABLE mdm_delivery.command_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.command_receipt FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.command_receipt USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE TRIGGER immutable_model_version BEFORE UPDATE OR DELETE ON mdm_control.model_version FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_source_record_version BEFORE UPDATE OR DELETE ON mdm_data.source_record_version FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_master_entity BEFORE UPDATE OR DELETE ON mdm_data.master_entity FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_golden_record_version BEFORE UPDATE OR DELETE ON mdm_data.golden_record_version FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_attribute_provenance BEFORE UPDATE OR DELETE ON mdm_data.attribute_provenance FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_cannot_link BEFORE UPDATE OR DELETE ON mdm_data.cannot_link FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_audit_event BEFORE UPDATE OR DELETE ON mdm_audit.audit_event FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_outbox_event BEFORE UPDATE OR DELETE ON mdm_delivery.outbox_event FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_delivery_attempt BEFORE UPDATE OR DELETE ON mdm_delivery.delivery_attempt FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_command_receipt BEFORE UPDATE OR DELETE ON mdm_delivery.command_receipt FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

REVOKE ALL ON ALL TABLES IN SCHEMA mdm_control, mdm_data, mdm_audit, mdm_delivery FROM PUBLIC, app_runtime;
GRANT USAGE ON SCHEMA mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery, mdm_api TO app_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA mdm_control, mdm_data, mdm_audit, mdm_delivery TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_security.current_tenant(), mdm_security.current_actor() TO app_runtime;

