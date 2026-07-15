-- =====================================================================
-- V0025 — Consumer Delivery V1 correction (P3-I3-S1 single correction pass)
-- =====================================================================
-- Corrects the independently-REJECTED S1 defects without editing V0024:
--   1. fail-open NULL projection -> fail-closed; projection = required one-segment
--      JSON Pointers validated against the latest published model; [] = deny-all.
--   2. server-owned part size (config table); caller pageSize removed from the
--      runtime build path.
--   3. WITHDRAW gains model-versioned approval policy + DB-authoritative SoD quorum
--      mirroring the golden lifecycle transition; the legacy one-step withdraw_master
--      is revoked from app_runtime; a WITHDRAW is EFFECTIVE only with append-only
--      authorization evidence; the ledger is never rewritten.
--   5/6/7. build pins the projection under the lock, hashes it + the server part
--      size, records the real cut time + MVCC snapshot token, and reads only READY
--      safe-projection snapshots.
-- V0001..V0024 are not edited; this migration only adds V0025.
--
-- ORDERING NOTE: the non-tenant singleton mdm_delivery.delivery_config (part size)
-- is created LAST (section 12), after every tenant-scoped table and function, so the
-- append-only checksum gate's tenant-table scan cannot mis-associate this non-tenant
-- table with a later `tenant_id uuid` occurrence. The build function references
-- delivery_config by name only, which PostgreSQL resolves at call time, so creating
-- the table after the function is safe.
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 2. Withdrawal approval (SoD) + append-only authorization evidence.
-- =====================================================================
-- An approval is bound to the CURRENT effective PUBLISH golden of the master; a
-- later PUBLISH changes that golden id and silently invalidates prior approvals.
CREATE TABLE mdm_delivery.withdrawal_approval (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  effective_golden_record_version_id uuid NOT NULL,
  effective_version bigint NOT NULL,
  model_version bigint NOT NULL,
  policy text NOT NULL CHECK (btrim(policy) <> ''),
  approved_by text NOT NULL CHECK (btrim(approved_by) <> ''),
  approver_role text NOT NULL CHECK (btrim(approver_role) <> ''),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  approved_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, master_entity_id, effective_golden_record_version_id, approved_by),
  FOREIGN KEY (tenant_id, master_entity_id) REFERENCES mdm_data.master_entity (tenant_id, id),
  FOREIGN KEY (tenant_id, effective_golden_record_version_id) REFERENCES mdm_data.golden_record_version (tenant_id, id)
);

ALTER TABLE mdm_delivery.withdrawal_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.withdrawal_approval FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.withdrawal_approval
  USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
CREATE TRIGGER immutable_withdrawal_approval
  BEFORE UPDATE OR DELETE ON mdm_delivery.withdrawal_approval
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

-- Proof that a WITHDRAW publication_decision was authorized by a qualifying quorum.
-- A WITHDRAW decision WITHOUT such evidence (e.g. legacy V0024 withdraw_master) is
-- NOT effective for new snapshots. The ledger itself is never rewritten.
CREATE TABLE mdm_delivery.withdrawal_authorization (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  publication_decision_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  effective_golden_record_version_id uuid NOT NULL,
  policy text NOT NULL CHECK (btrim(policy) <> ''),
  model_version bigint NOT NULL,
  quorum_count integer NOT NULL CHECK (quorum_count > 0),
  executed_by text NOT NULL CHECK (btrim(executed_by) <> ''),
  recorded_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, publication_decision_id),
  FOREIGN KEY (tenant_id, publication_decision_id) REFERENCES mdm_audit.publication_decision (tenant_id, id),
  FOREIGN KEY (tenant_id, master_entity_id) REFERENCES mdm_data.master_entity (tenant_id, id),
  FOREIGN KEY (tenant_id, effective_golden_record_version_id) REFERENCES mdm_data.golden_record_version (tenant_id, id)
);

ALTER TABLE mdm_delivery.withdrawal_authorization ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.withdrawal_authorization FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.withdrawal_authorization
  USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
CREATE TRIGGER immutable_withdrawal_authorization
  BEFORE UPDATE OR DELETE ON mdm_delivery.withdrawal_authorization
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

-- =====================================================================
-- 3. Real cut evidence: record the MVCC snapshot token of the materialisation.
-- =====================================================================
ALTER TABLE mdm_delivery.delivery_snapshot ADD COLUMN cut_snapshot text;

-- =====================================================================
-- 4. Field-allowlist validation (fail closed) — one-segment JSON Pointers that
--    exist in the latest published model of the entity type.
-- =====================================================================
CREATE FUNCTION mdm_api.validate_field_allowlist(p_tenant_id uuid, p_entity_type text, p_allowlist jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_def jsonb;
  v_attrs text[];
  v_ptrs text[];
  v_ptr text;
BEGIN
  IF p_allowlist IS NULL THEN
    RAISE EXCEPTION 'field allowlist is required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_allowlist) <> 'array' THEN
    RAISE EXCEPTION 'field allowlist must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_allowlist) = 0 THEN
    RETURN;  -- [] = explicit deny-all
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_allowlist) e WHERE jsonb_typeof(e) <> 'string') THEN
    RAISE EXCEPTION 'field allowlist entries must be strings' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(value) INTO v_ptrs FROM jsonb_array_elements_text(p_allowlist) AS value;
  IF (SELECT count(*) FROM jsonb_array_elements_text(p_allowlist)) <>
     (SELECT count(DISTINCT value) FROM jsonb_array_elements_text(p_allowlist) AS value) THEN
    RAISE EXCEPTION 'field allowlist has duplicate entries' USING ERRCODE = '22023';
  END IF;
  FOREACH v_ptr IN ARRAY v_ptrs LOOP
    IF v_ptr !~ '^/[A-Za-z][A-Za-z0-9_]*$' THEN
      RAISE EXCEPTION 'field pointer % must be a one-segment JSON Pointer such as /legalName (nested pointers are not allowed in V1)', v_ptr USING ERRCODE = '22023';
    END IF;
  END LOOP;
  SELECT definition INTO v_def FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = p_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', p_entity_type USING ERRCODE = '22023';
  END IF;
  -- coalesce guards the "must exist in the model" check against fail-open when a model
  -- has no attributes (array_agg over zero rows returns NULL, and x = ANY(NULL) is NULL).
  SELECT coalesce(array_agg(a->>'name'), '{}') INTO v_attrs FROM jsonb_array_elements(v_def->'attributes') AS a;
  FOREACH v_ptr IN ARRAY v_ptrs LOOP
    IF NOT (substring(v_ptr from 2) = ANY(v_attrs)) THEN
      RAISE EXCEPTION 'field % is not an attribute of the published % model', v_ptr, p_entity_type USING ERRCODE = '22023';
    END IF;
  END LOOP;
END
$function$;

-- =====================================================================
-- 5. project_payload: NULL -> {} (never full payload); allowlist entries are
--    one-segment JSON Pointers.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.project_payload(p_payload jsonb, p_allowlist jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $function$
  SELECT CASE
    WHEN p_allowlist IS NULL THEN '{}'::jsonb
    ELSE coalesce(
      (SELECT jsonb_object_agg(attr, p_payload -> attr)
         FROM (SELECT substring(ptr from 2) AS attr
                 FROM jsonb_array_elements_text(p_allowlist) AS ptr) s
        WHERE p_payload ? attr),
      '{}'::jsonb)
  END
$function$;

-- =====================================================================
-- 6. register_subscription / set_projection: fieldAllowlist required + validated
--    BEFORE any idempotency side effect.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.register_subscription(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_consumer_id uuid, p_entity_type text, p_target_freshness_seconds integer, p_field_allowlist jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_id uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  -- Validate BEFORE begin_idempotent: an invalid request leaves no receipt/side effect.
  PERFORM mdm_api.validate_field_allowlist(p_tenant_id, p_entity_type, p_field_allowlist);
  v_hash := mdm_api.idem_hash('register-subscription', jsonb_build_object(
      'consumerId', p_consumer_id, 'entityType', p_entity_type,
      'targetFreshnessSeconds', p_target_freshness_seconds, 'fieldAllowlist', p_field_allowlist));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'register-subscription', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM mdm_delivery.delivery_consumer WHERE tenant_id = p_tenant_id AND id = p_consumer_id) THEN
    RAISE EXCEPTION 'consumer does not exist' USING ERRCODE = '22023';
  END IF;

  SELECT id INTO v_id FROM mdm_delivery.delivery_subscription
   WHERE tenant_id = p_tenant_id AND consumer_id = p_consumer_id AND entity_type = p_entity_type;
  IF v_id IS NULL THEN
    v_id := gen_random_uuid();
    INSERT INTO mdm_delivery.delivery_subscription(id, tenant_id, consumer_id, entity_type, active, target_freshness_seconds, created_at, created_by)
    VALUES (v_id, p_tenant_id, p_consumer_id, p_entity_type, true, coalesce(p_target_freshness_seconds, 900), transaction_timestamp(), mdm_security.current_actor());

    INSERT INTO mdm_delivery.delivery_projection(id, tenant_id, subscription_id, revision, contract_revision, field_allowlist, created_at, created_by)
    VALUES (gen_random_uuid(), p_tenant_id, v_id, 1, 1, p_field_allowlist, transaction_timestamp(), mdm_security.current_actor());

    INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-subscription.registered', 'delivery-subscription', v_id, NULL, NULL, 'register subscription', transaction_timestamp(), p_request_id, p_correlation_id,
            jsonb_build_object('consumerId', p_consumer_id, 'entityType', p_entity_type));
  END IF;

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'register-subscription', v_id);
  RETURN v_id;
END
$function$;

CREATE OR REPLACE FUNCTION mdm_api.set_projection(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_subscription_id uuid, p_field_allowlist jsonb, p_contract_revision integer)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_entity_type text;
  v_revision integer;
  v_contract integer;
  v_proj uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  SELECT entity_type INTO v_entity_type FROM mdm_delivery.delivery_subscription
   WHERE tenant_id = p_tenant_id AND id = p_subscription_id;
  IF v_entity_type IS NULL THEN
    RAISE EXCEPTION 'subscription does not exist' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.validate_field_allowlist(p_tenant_id, v_entity_type, p_field_allowlist);
  v_hash := mdm_api.idem_hash('set-projection', jsonb_build_object(
      'subscriptionId', p_subscription_id, 'fieldAllowlist', p_field_allowlist, 'contractRevision', p_contract_revision));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'set-projection', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-projection', p_subscription_id), 0));

  SELECT max(revision), max(contract_revision) INTO v_revision, v_contract
    FROM mdm_delivery.delivery_projection
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id;
  IF v_revision IS NULL THEN
    RAISE EXCEPTION 'subscription does not exist or has no projection' USING ERRCODE = '22023';
  END IF;

  v_proj := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_projection(id, tenant_id, subscription_id, revision, contract_revision, field_allowlist, created_at, created_by)
  VALUES (v_proj, p_tenant_id, p_subscription_id, v_revision + 1, coalesce(p_contract_revision, v_contract + 1), p_field_allowlist, transaction_timestamp(), mdm_security.current_actor());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-projection.revised', 'delivery-subscription', p_subscription_id, v_revision, v_revision + 1, 'new projection revision', transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('projectionId', v_proj, 'revision', v_revision + 1));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'set-projection', p_subscription_id);
  RETURN p_subscription_id;
END
$function$;

-- =====================================================================
-- 7. build_delivery_snapshot (server-owned framing, pinned safe projection,
--    latest EFFECTIVE decision, real cut time + MVCC token). 7-arg overload:
--    the caller no longer supplies a page size.
-- =====================================================================
CREATE FUNCTION mdm_api.build_delivery_snapshot(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_consumer_id uuid, p_subscription_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_sub mdm_delivery.delivery_subscription%ROWTYPE;
  v_proj mdm_delivery.delivery_projection%ROWTYPE;
  v_consumer_sub text;
  v_part_size integer;
  v_snapshot uuid;
  v_item_total bigint;
  v_byte_total bigint;
  v_part_total integer;
  v_stream_sha text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);

  SELECT * INTO v_sub FROM mdm_delivery.delivery_subscription WHERE tenant_id = p_tenant_id AND id = p_subscription_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_sub.consumer_id <> p_consumer_id THEN
    RAISE EXCEPTION 'subscription does not belong to consumer' USING ERRCODE = '42501';
  END IF;
  SELECT sub INTO v_consumer_sub FROM mdm_delivery.delivery_consumer WHERE tenant_id = p_tenant_id AND id = p_consumer_id;
  IF v_consumer_sub IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION 'actor is not the subscription consumer' USING ERRCODE = '42501';
  END IF;
  IF NOT v_sub.active THEN
    RAISE EXCEPTION 'subscription is inactive' USING ERRCODE = '55000';
  END IF;

  -- Server owns the part size; the caller cannot influence framing.
  SELECT part_size INTO v_part_size FROM mdm_delivery.delivery_config LIMIT 1;
  v_part_size := coalesce(v_part_size, 1000);

  -- Pin the exact (immutable) latest projection; hash binds it + the server part size
  -- so the same key over a re-published cut returns the same snapshot, but the same key
  -- after a projection/contract change fails closed.
  SELECT * INTO v_proj FROM mdm_delivery.delivery_projection
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id
   ORDER BY revision DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription has no projection revision' USING ERRCODE = '22023';
  END IF;
  IF v_proj.field_allowlist IS NULL THEN
    RAISE EXCEPTION 'projection revision is not safe (null allowlist)' USING ERRCODE = '55000';
  END IF;

  v_hash := mdm_api.idem_hash('build-delivery-snapshot', jsonb_build_object(
      'consumerId', p_consumer_id, 'subscriptionId', p_subscription_id,
      'projectionId', v_proj.id, 'projectionRevision', v_proj.revision,
      'contractRevision', v_proj.contract_revision, 'partSize', v_part_size));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'build-delivery-snapshot', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  -- Serialize concurrent builds of the SAME subscription; the pinned projection is
  -- immutable so it remains valid across the wait.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-snapshot', p_subscription_id), 0));

  v_snapshot := gen_random_uuid();

  -- === CONSISTENT CUT ===
  -- The parent snapshot row is inserted BUILDING in its OWN statement first, so the
  -- V0024 BEFORE INSERT guards on delivery_snapshot_item/_part (which read the parent's
  -- state) can see it. cut_at here is provisional and is overwritten below.
  INSERT INTO mdm_delivery.delivery_snapshot(
    id, tenant_id, subscription_id, projection_id, projection_revision, contract_revision, entity_type,
    state, cut_at, media_type, created_at, created_by)
  VALUES (v_snapshot, p_tenant_id, p_subscription_id, v_proj.id, v_proj.revision, v_proj.contract_revision, v_sub.entity_type,
    'BUILDING', clock_timestamp(), 'application/x-ndjson', transaction_timestamp(), mdm_security.current_actor());

  -- The item materialisation is ONE statement, so a single MVCC snapshot bounds every
  -- master read. The same statement stamps cut_at + cut_snapshot onto the snapshot row
  -- (via the `upd` CTE), so those columns DESCRIBE exactly that snapshot: a publication
  -- that commits after it is atomically excluded, one that committed before is atomically
  -- included — the cut can never tear. Public set = per master the latest EFFECTIVE
  -- decision is PUBLISH; a WITHDRAW counts only with append-only authorization evidence,
  -- so a legacy unauthorized WITHDRAW is skipped and the master's PUBLISH stays effective.
  WITH cut AS (
    SELECT clock_timestamp() AS cut_at, pg_current_snapshot()::text AS cut_snapshot
  ),
  upd AS (
    UPDATE mdm_delivery.delivery_snapshot s
       SET cut_at = c.cut_at, cut_snapshot = c.cut_snapshot
      FROM cut c
     WHERE s.tenant_id = p_tenant_id AND s.id = v_snapshot
     RETURNING 1
  )
  INSERT INTO mdm_delivery.delivery_snapshot_item(
    id, tenant_id, snapshot_id, master_entity_id, golden_record_version_id, golden_version, schema_version, published_at, projected_data)
  SELECT gen_random_uuid(), p_tenant_id, v_snapshot, latest.master_entity_id, g.id, g.version, g.schema_version, g.published_at,
         mdm_api.project_payload(g.payload, v_proj.field_allowlist)
    FROM (
      SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.decision, pd.golden_record_version_id
        FROM mdm_audit.publication_decision pd
       WHERE pd.tenant_id = p_tenant_id
         AND ( pd.decision = 'PUBLISH'
               OR EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_authorization wa
                           WHERE wa.tenant_id = pd.tenant_id AND wa.publication_decision_id = pd.id) )
       ORDER BY pd.master_entity_id, pd.decision_seq DESC
    ) latest
    JOIN mdm_data.master_entity m ON m.tenant_id = p_tenant_id AND m.id = latest.master_entity_id
    JOIN mdm_data.golden_record_version g ON g.tenant_id = p_tenant_id AND g.id = latest.golden_record_version_id
   WHERE latest.decision = 'PUBLISH' AND m.entity_type = v_sub.entity_type;

  -- === Frame NDJSON parts ONLY from the materialised items. ===
  WITH ordered AS (
    SELECT master_entity_id, golden_version, schema_version, published_at, projected_data,
           (row_number() OVER (ORDER BY master_entity_id) - 1) AS rn
      FROM mdm_delivery.delivery_snapshot_item
     WHERE tenant_id = p_tenant_id AND snapshot_id = v_snapshot
  ),
  framed AS (
    SELECT ((rn / v_part_size)::integer + 1) AS part_number, rn,
           convert_to(
             (jsonb_build_object(
                'entityId', master_entity_id,
                'goldenVersion', golden_version,
                'schemaVersion', schema_version,
                'publishedAt', to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                'projectionRevision', v_proj.revision,
                'contractRevision', v_proj.contract_revision,
                'data', projected_data
             ))::text || E'\n', 'UTF8') AS line_bytes
      FROM ordered
  ),
  parts AS (
    SELECT part_number,
           count(*)::integer AS item_count,
           string_agg(line_bytes, ''::bytea ORDER BY rn) AS content
      FROM framed
     GROUP BY part_number
  )
  INSERT INTO mdm_delivery.delivery_snapshot_part(id, tenant_id, snapshot_id, part_number, item_count, byte_count, sha256, content, created_at)
  SELECT gen_random_uuid(), p_tenant_id, v_snapshot, part_number, item_count,
         octet_length(content), encode(sha256(content), 'hex'), content, transaction_timestamp()
    FROM parts;

  SELECT coalesce(sum(item_count), 0), coalesce(sum(byte_count), 0), count(*)::integer,
         encode(sha256(coalesce(string_agg(content, ''::bytea ORDER BY part_number), ''::bytea)), 'hex')
    INTO v_item_total, v_byte_total, v_part_total, v_stream_sha
    FROM mdm_delivery.delivery_snapshot_part
   WHERE tenant_id = p_tenant_id AND snapshot_id = v_snapshot;

  UPDATE mdm_delivery.delivery_snapshot
     SET state = 'READY', item_count = v_item_total, part_count = v_part_total, byte_count = v_byte_total,
         stream_sha256 = v_stream_sha, finalized_at = transaction_timestamp()
   WHERE tenant_id = p_tenant_id AND id = v_snapshot;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'delivery-snapshot.built', 'delivery-subscription', p_subscription_id, NULL, NULL, 'consumer snapshot build', transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('snapshotId', v_snapshot, 'projectionRevision', v_proj.revision, 'itemCount', v_item_total, 'partSize', v_part_size));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'delivery-snapshot.built.v1', 'delivery-subscription', p_subscription_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('snapshotId', v_snapshot));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'build-delivery-snapshot', v_snapshot);
  RETURN v_snapshot;
END
$function$;

-- =====================================================================
-- 8. Withdrawal approval + execution (DB-authoritative SoD quorum, mirroring the
--    golden lifecycle transition). The model must declare a 'withdraw' transition
--    whose approvalPolicy names an existing approvalPolicies entry; missing = fail closed.
-- =====================================================================

-- Approve a pending withdrawal for a master, bound to its current effective PUBLISH golden.
CREATE FUNCTION mdm_api.approve_withdrawal(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_master_entity_id uuid, p_approver_role text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_id uuid;
  v_entity_type text;
  v_def jsonb;
  v_model_version bigint;
  v_policy text;
  v_required_roles jsonb;
  v_golden_id uuid;
  v_golden_version bigint;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = ''
     OR p_approver_role IS NULL OR btrim(p_approver_role) = '' THEN
    RAISE EXCEPTION 'actor, approver role and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('approve-withdrawal', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'approverRole', p_approver_role, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'approve-withdrawal', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  SELECT entity_type INTO v_entity_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF v_entity_type IS NULL THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  -- Resolve the effective PUBLISH golden (latest effective decision must be PUBLISH).
  SELECT latest.golden_record_version_id, gv.version
    INTO v_golden_id, v_golden_version
    FROM (
      SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.decision, pd.golden_record_version_id
        FROM mdm_audit.publication_decision pd
       WHERE pd.tenant_id = p_tenant_id AND pd.master_entity_id = p_master_entity_id
         AND ( pd.decision = 'PUBLISH'
               OR EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_authorization wa
                           WHERE wa.tenant_id = pd.tenant_id AND wa.publication_decision_id = pd.id) )
       ORDER BY pd.master_entity_id, pd.decision_seq DESC
    ) latest
    JOIN mdm_data.golden_record_version gv ON gv.tenant_id = p_tenant_id AND gv.id = latest.golden_record_version_id
   WHERE latest.decision = 'PUBLISH';
  IF v_golden_id IS NULL THEN
    RAISE EXCEPTION 'master % is not currently published; nothing to withdraw', p_master_entity_id USING ERRCODE = '22023';
  END IF;

  -- Model-versioned withdrawal policy (fail closed if absent).
  SELECT version, definition INTO v_model_version, v_def FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = v_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', v_entity_type USING ERRCODE = '42501';
  END IF;
  SELECT t->>'approvalPolicy' INTO v_policy
    FROM jsonb_array_elements(v_def->'lifecycle'->'transitions') AS t
   WHERE t->>'event' = 'withdraw' LIMIT 1;
  IF v_policy IS NULL OR v_def->'approvalPolicies'->v_policy IS NULL THEN
    RAISE EXCEPTION 'published % model declares no withdrawal approval policy', v_entity_type USING ERRCODE = '42501';
  END IF;
  v_required_roles := v_def->'approvalPolicies'->v_policy->'requiredRoles';
  -- Fail closed: an incomplete policy that names NO permitted roles cannot authorize a
  -- withdrawal. The entity-model schema mandates requiredRoles; a model persisted through
  -- any path that bypassed schema validation must NOT degrade SoD to "any held role".
  IF v_required_roles IS NULL OR jsonb_typeof(v_required_roles) <> 'array' OR jsonb_array_length(v_required_roles) = 0 THEN
    RAISE EXCEPTION 'withdrawal policy % names no required roles (incomplete policy)', v_policy USING ERRCODE = '42501';
  END IF;

  -- Role must be permitted by policy and actually held via the protected binding.
  IF NOT (p_approver_role IN (SELECT jsonb_array_elements_text(v_required_roles))) THEN
    RAISE EXCEPTION 'role % is not permitted by withdrawal policy %', p_approver_role, v_policy USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b
                  WHERE b.tenant_id = p_tenant_id AND b.actor_id = mdm_security.current_actor() AND b.role = p_approver_role) THEN
    RAISE EXCEPTION 'actor % does not hold role %', mdm_security.current_actor(), p_approver_role USING ERRCODE = '42501';
  END IF;

  -- SoD: the approver may not be the origin initiator, any author-set member, or an
  -- override author of the effective PUBLISH golden.
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_origin o
              WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_golden_id AND o.initiated_by = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'the initiator of the published version cannot approve its withdrawal' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
              WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_golden_id AND a.author = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'a contributing author of the published version cannot approve its withdrawal' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_override_author b
              WHERE b.tenant_id = p_tenant_id AND b.golden_record_version_id = v_golden_id AND b.author = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'a manual-override author cannot approve the withdrawal' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_approval
              WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
                AND effective_golden_record_version_id = v_golden_id AND approved_by = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'actor already approved this withdrawal' USING ERRCODE = '23505';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_delivery.withdrawal_approval(
    id, tenant_id, master_entity_id, effective_golden_record_version_id, effective_version, model_version, policy, approved_by, approver_role, reason, approved_at)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_golden_id, v_golden_version, v_model_version, v_policy, mdm_security.current_actor(), p_approver_role, p_reason, transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-withdrawal.approved', 'master-entity', p_master_entity_id, NULL, NULL, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('withdrawalApprovalId', v_id, 'effectiveGoldenVersionId', v_golden_id, 'policy', v_policy));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'approve-withdrawal', v_id);
  RETURN v_id;
END
$function$;

-- Execute a withdrawal once a qualifying quorum exists. Atomically writes the
-- WITHDRAW ledger decision + its authorization evidence + audit + outbox.
CREATE FUNCTION mdm_api.execute_withdrawal(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_master_entity_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_id uuid;
  v_entity_type text;
  v_def jsonb;
  v_model_version bigint;
  v_policy text;
  v_required_roles jsonb;
  v_min_approvals integer;
  v_golden_id uuid;
  v_latest_decision text;
  v_latest_id uuid;
  v_qualifying integer;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('execute-withdrawal', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'execute-withdrawal', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  SELECT entity_type INTO v_entity_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF v_entity_type IS NULL THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  -- Latest effective decision + its effective PUBLISH golden.
  SELECT latest.decision, latest.golden_record_version_id, pd_eff.id
    INTO v_latest_decision, v_golden_id, v_latest_id
    FROM (
      SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.decision, pd.golden_record_version_id, pd.id
        FROM mdm_audit.publication_decision pd
       WHERE pd.tenant_id = p_tenant_id AND pd.master_entity_id = p_master_entity_id
         AND ( pd.decision = 'PUBLISH'
               OR EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_authorization wa
                           WHERE wa.tenant_id = pd.tenant_id AND wa.publication_decision_id = pd.id) )
       ORDER BY pd.master_entity_id, pd.decision_seq DESC
    ) latest
    JOIN mdm_audit.publication_decision pd_eff ON pd_eff.tenant_id = p_tenant_id AND pd_eff.id = latest.id;

  IF v_latest_decision IS NULL THEN
    RAISE EXCEPTION 'master % was never published', p_master_entity_id USING ERRCODE = '22023';
  END IF;
  IF v_latest_decision = 'WITHDRAW' THEN
    -- Already effectively withdrawn: idempotent on state.
    PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'execute-withdrawal', v_latest_id);
    RETURN v_latest_id;
  END IF;

  -- Model-versioned withdrawal policy (fail closed if absent).
  SELECT version, definition INTO v_model_version, v_def FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = v_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', v_entity_type USING ERRCODE = '42501';
  END IF;
  SELECT t->>'approvalPolicy' INTO v_policy
    FROM jsonb_array_elements(v_def->'lifecycle'->'transitions') AS t
   WHERE t->>'event' = 'withdraw' LIMIT 1;
  IF v_policy IS NULL OR v_def->'approvalPolicies'->v_policy IS NULL THEN
    RAISE EXCEPTION 'published % model declares no withdrawal approval policy', v_entity_type USING ERRCODE = '42501';
  END IF;
  v_required_roles := v_def->'approvalPolicies'->v_policy->'requiredRoles';
  -- Fail closed: an incomplete policy (no required roles) cannot authorize a withdrawal;
  -- a qualifying approval must be counted only against an explicit policy role set, never
  -- against "any held role".
  IF v_required_roles IS NULL OR jsonb_typeof(v_required_roles) <> 'array' OR jsonb_array_length(v_required_roles) = 0 THEN
    RAISE EXCEPTION 'withdrawal policy % names no required roles (incomplete policy)', v_policy USING ERRCODE = '42501';
  END IF;
  -- Floor at 1: a withdrawal ALWAYS needs at least one qualifying non-executor approval,
  -- even if a model mis-declares minApprovals as 0. SoD can never be waived to zero.
  v_min_approvals := GREATEST(coalesce((v_def->'approvalPolicies'->v_policy->>'minApprovals')::integer, 1), 1);

  -- Count qualifying approvals bound to the CURRENT effective golden. Excludes the
  -- executor, the origin initiator, override authors and any author-set member; the
  -- approver must hold the policy role via the protected binding. Approvals bound to a
  -- stale golden (a newer PUBLISH happened) do not match and are silently non-qualifying.
  SELECT count(*) INTO v_qualifying
    FROM mdm_delivery.withdrawal_approval wa
   WHERE wa.tenant_id = p_tenant_id AND wa.master_entity_id = p_master_entity_id
     AND wa.effective_golden_record_version_id = v_golden_id
     AND wa.approved_by <> mdm_security.current_actor()
     AND wa.approver_role IN (SELECT jsonb_array_elements_text(v_required_roles))
     AND EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b
                  WHERE b.tenant_id = p_tenant_id AND b.actor_id = wa.approved_by AND b.role = wa.approver_role)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_origin o
                      WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_golden_id AND o.initiated_by = wa.approved_by)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                      WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_golden_id AND a.author = wa.approved_by)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_override_author b
                      WHERE b.tenant_id = p_tenant_id AND b.golden_record_version_id = v_golden_id AND b.author = wa.approved_by);

  IF v_qualifying < v_min_approvals THEN
    RAISE EXCEPTION 'withdrawal blocked: policy % requires % qualifying approval(s), found %', v_policy, v_min_approvals, v_qualifying USING ERRCODE = '42501';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_audit.publication_decision(
    id, tenant_id, master_entity_id, decision, golden_record_version_id, golden_version,
    decided_by, reason, decided_at, request_id, correlation_id)
  VALUES (v_id, p_tenant_id, p_master_entity_id, 'WITHDRAW', NULL, NULL,
    mdm_security.current_actor(), p_reason, transaction_timestamp(), p_request_id, p_correlation_id);

  INSERT INTO mdm_delivery.withdrawal_authorization(
    id, tenant_id, publication_decision_id, master_entity_id, effective_golden_record_version_id, policy, model_version, quorum_count, executed_by, recorded_at)
  VALUES (gen_random_uuid(), p_tenant_id, v_id, p_master_entity_id, v_golden_id, v_policy, v_model_version, v_qualifying, mdm_security.current_actor(), transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'master.withdrawn', 'master-entity', p_master_entity_id, NULL, NULL, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('publicationDecisionId', v_id, 'policy', v_policy, 'quorum', v_qualifying));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'master.withdrawn.v1', 'master-entity', p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('publicationDecisionId', v_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'execute-withdrawal', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- 9. Read-side hardening: only READY snapshots built from a SAFE projection are
--    consumer/runtime-visible. Legacy null-projection snapshots stay physically
--    immutable for the DB owner but disappear from every runtime read.
-- =====================================================================
CREATE POLICY safe_projection ON mdm_delivery.delivery_snapshot AS RESTRICTIVE FOR SELECT
  USING (EXISTS (SELECT 1 FROM mdm_delivery.delivery_projection p
                  WHERE p.tenant_id = delivery_snapshot.tenant_id
                    AND p.id = delivery_snapshot.projection_id
                    AND p.field_allowlist IS NOT NULL));

CREATE POLICY safe_projection ON mdm_delivery.delivery_snapshot_part AS RESTRICTIVE FOR SELECT
  USING (EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot sn
                   JOIN mdm_delivery.delivery_projection p ON p.tenant_id = sn.tenant_id AND p.id = sn.projection_id
                  WHERE sn.tenant_id = delivery_snapshot_part.tenant_id
                    AND sn.id = delivery_snapshot_part.snapshot_id
                    AND p.field_allowlist IS NOT NULL));

CREATE POLICY safe_projection ON mdm_delivery.delivery_snapshot_item AS RESTRICTIVE FOR SELECT
  USING (EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot sn
                   JOIN mdm_delivery.delivery_projection p ON p.tenant_id = sn.tenant_id AND p.id = sn.projection_id
                  WHERE sn.tenant_id = delivery_snapshot_item.tenant_id
                    AND sn.id = delivery_snapshot_item.snapshot_id
                    AND p.field_allowlist IS NOT NULL));

-- The application never reads snapshot items directly; drop that read privilege.
REVOKE SELECT ON mdm_delivery.delivery_snapshot_item FROM app_runtime;

-- =====================================================================
-- 10. Privilege corrections.
-- =====================================================================
-- The legacy one-step withdraw and the caller-page-size build are removed from the
-- runtime path; the new server-owned build + withdrawal pair replace them.
REVOKE EXECUTE ON FUNCTION mdm_api.withdraw_master(uuid, text, uuid, uuid, uuid, uuid, text) FROM app_runtime;
REVOKE EXECUTE ON FUNCTION mdm_api.build_delivery_snapshot(uuid, text, uuid, uuid, uuid, uuid, uuid, integer) FROM app_runtime;

REVOKE ALL ON FUNCTION mdm_api.validate_field_allowlist(uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.build_delivery_snapshot(uuid, text, uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.approve_withdrawal(uuid, text, uuid, uuid, uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.execute_withdrawal(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION mdm_api.build_delivery_snapshot(uuid, text, uuid, uuid, uuid, uuid, uuid) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.approve_withdrawal(uuid, text, uuid, uuid, uuid, uuid, text, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.execute_withdrawal(uuid, text, uuid, uuid, uuid, uuid, text) TO app_runtime;

-- =====================================================================
-- 11. Populated upgrade: give every existing subscription a SAFE latest projection
--     without rewriting any immutable V0024 row. Bare-name allowlists become
--     one-segment pointers; NULL becomes an explicit deny-all []; contract bumps.
-- =====================================================================
DO $upgrade$
DECLARE
  r RECORD;
  v_new jsonb;
BEGIN
  FOR r IN
    SELECT s.tenant_id, s.id AS subscription_id, p.field_allowlist
      FROM mdm_delivery.delivery_subscription s
      JOIN LATERAL (
        SELECT field_allowlist FROM mdm_delivery.delivery_projection dp
         WHERE dp.tenant_id = s.tenant_id AND dp.subscription_id = s.id
         ORDER BY revision DESC LIMIT 1
      ) p ON true
  LOOP
    IF r.field_allowlist IS NULL THEN
      v_new := '[]'::jsonb;  -- fail-closed deny-all
    ELSE
      -- carry bare names forward as one-segment pointers (already-pointer entries are left as-is)
      v_new := coalesce((
        SELECT jsonb_agg(CASE WHEN left(value, 1) = '/' THEN value ELSE '/' || value END)
          FROM jsonb_array_elements_text(r.field_allowlist) AS value), '[]'::jsonb);
    END IF;
    INSERT INTO mdm_delivery.delivery_projection(id, tenant_id, subscription_id, revision, contract_revision, field_allowlist, created_at, created_by)
    SELECT gen_random_uuid(), r.tenant_id, r.subscription_id, max(revision) + 1, max(contract_revision) + 1, v_new, transaction_timestamp(), 'system:v0025-projection-upgrade'
      FROM mdm_delivery.delivery_projection
     WHERE tenant_id = r.tenant_id AND subscription_id = r.subscription_id;
  END LOOP;
END
$upgrade$;

-- =====================================================================
-- 12. Server-owned delivery configuration (part size). NOT tenant-scoped: a single
--     global singleton row. Created LAST (see the ordering note at the top of this
--     migration) so the append-only checksum gate's tenant-table scan never mis-
--     associates this non-tenant table with a later `tenant_id uuid`. app_runtime may
--     read it but never write it; staging sets a different server-owned part size as
--     the DB owner.
-- =====================================================================
CREATE TABLE mdm_delivery.delivery_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  part_size integer NOT NULL DEFAULT 1000 CHECK (part_size > 0)
);
INSERT INTO mdm_delivery.delivery_config(singleton, part_size) VALUES (true, 1000);
GRANT SELECT ON mdm_delivery.delivery_config TO app_runtime;
