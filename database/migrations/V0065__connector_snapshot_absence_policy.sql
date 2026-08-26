-- V0065 — full-snapshot absence policy (P3-C1 connector wave).
--
-- A connector pull is a full snapshot of the mapped object. When a previously seen external id
-- is missing from the newest snapshot, the system records a policy issue: it NEVER auto-retires
-- master data (invariant: merge/retire are human decisions). The absence journal is append-only;
-- current visibility lives in connector_snapshot_seen (the last run that saw each id).

SET search_path = pg_catalog;

CREATE TABLE mdm_control.connector_snapshot_seen (
  tenant_id uuid NOT NULL,
  source_object_id uuid NOT NULL,
  external_id text NOT NULL,
  last_seen_run_id uuid NOT NULL,
  last_seen_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, source_object_id, external_id),
  FOREIGN KEY (tenant_id, source_object_id) REFERENCES mdm_control.source_object (tenant_id, id),
  FOREIGN KEY (tenant_id, last_seen_run_id) REFERENCES mdm_control.connector_run (tenant_id, id)
);

ALTER TABLE mdm_control.connector_snapshot_seen ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.connector_snapshot_seen FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.connector_snapshot_seen
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE TABLE mdm_control.connector_absence (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_object_id uuid NOT NULL,
  external_id text NOT NULL,
  run_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('issue')),
  message text NOT NULL CHECK (btrim(message) <> ''),
  created_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_object_id, external_id, run_id),
  FOREIGN KEY (tenant_id, source_object_id) REFERENCES mdm_control.source_object (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES mdm_control.connector_run (tenant_id, id)
);

ALTER TABLE mdm_control.connector_absence ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.connector_absence FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.connector_absence
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE TRIGGER immutable_connector_absence
  BEFORE UPDATE OR DELETE ON mdm_control.connector_absence
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

CREATE INDEX idx_connector_absence_object
  ON mdm_control.connector_absence (tenant_id, source_object_id, created_at DESC);

GRANT SELECT ON mdm_control.connector_snapshot_seen TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON mdm_control.connector_snapshot_seen TO app_owner;
GRANT SELECT ON mdm_control.connector_absence TO app_runtime;
GRANT SELECT, INSERT ON mdm_control.connector_absence TO app_owner;

-- ---------------------------------------------------------------------------
-- sync_connector_snapshot_seen: worker-side full-snapshot bookkeeping.
-- Marks every present external id as seen by the current run, then records an
-- 'issue' absence fact for every previously seen id that is not in this run.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.sync_connector_snapshot_seen(
  p_tenant_id uuid, p_actor_id text, p_source_object_id uuid, p_run_id uuid, p_external_ids text[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_missing_count integer;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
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

  INSERT INTO mdm_control.connector_snapshot_seen(
    tenant_id, source_object_id, external_id, last_seen_run_id, last_seen_at)
  SELECT p_tenant_id, p_source_object_id, e.external_id, p_run_id, transaction_timestamp()
    FROM unnest(coalesce(p_external_ids, ARRAY[]::text[])) AS e(external_id)
  ON CONFLICT (tenant_id, source_object_id, external_id)
  DO UPDATE SET last_seen_run_id = EXCLUDED.last_seen_run_id, last_seen_at = EXCLUDED.last_seen_at;

  INSERT INTO mdm_control.connector_absence(
    id, tenant_id, source_object_id, external_id, run_id, status, message, created_at)
  SELECT gen_random_uuid(), s.tenant_id, s.source_object_id, s.external_id, p_run_id, 'issue',
         'record missing from latest full snapshot; retire requires a manual steward decision',
         transaction_timestamp()
    FROM mdm_control.connector_snapshot_seen s
   WHERE s.tenant_id = p_tenant_id
     AND s.source_object_id = p_source_object_id
     AND s.last_seen_run_id IS DISTINCT FROM p_run_id
  ON CONFLICT (tenant_id, source_object_id, external_id, run_id) DO NOTHING;

  GET DIAGNOSTICS v_missing_count = ROW_COUNT;

  IF v_missing_count > 0 THEN
    INSERT INTO mdm_audit.audit_event(
      event_id, tenant_id, actor, actor_type, action, object_type, object_id,
      previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (
      gen_random_uuid(), p_tenant_id, p_actor_id, 'service', 'connector.absence-detected',
      'source-object', p_source_object_id, NULL, 1,
      'connector snapshot absence policy', transaction_timestamp(), p_run_id, p_run_id,
      jsonb_build_object('runId', p_run_id, 'absentCount', v_missing_count));

    INSERT INTO mdm_delivery.outbox_event(
      event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
      occurred_at, correlation_id, causation_id, payload)
    VALUES (
      gen_random_uuid(), p_tenant_id, 'connector.absence.detected.v1', 'source-object',
      p_source_object_id, 1, transaction_timestamp(), p_run_id, p_run_id,
      jsonb_build_object('runId', p_run_id, 'absentCount', v_missing_count));
  END IF;

  RETURN v_missing_count;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.sync_connector_snapshot_seen(uuid, text, uuid, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.sync_connector_snapshot_seen(uuid, text, uuid, uuid, text[]) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_api.sync_connector_snapshot_seen(uuid, text, uuid, uuid, text[]) TO app_owner;

ALTER FUNCTION mdm_api.sync_connector_snapshot_seen(uuid, text, uuid, uuid, text[]) OWNER TO app_owner;
