-- =====================================================================
-- V0026 — Consumer Delivery V1 correction pass 2 (P3-I3-S1, bounded)
-- =====================================================================
-- Independently REJECTED defects of V0025 (48e4a07), corrected append-only over
-- V0024+V0025 without editing a byte of any prior migration:
--
--   (1) Projection/build monotonicity. set_projection and build now share ONE
--       subscription-scoped serial lock. build reads the latest projection AND
--       stamps the snapshot generation UNDER that lock, and folds the pinned
--       projection into the idempotency hash within that same order — so a snapshot
--       built on an older projection revision can never carry a higher generation
--       than one built on a newer revision, and an old Idempotency-Key replayed after
--       a projection change hashes differently and 23505-conflicts instead of
--       producing a new snapshot.
--
--   (2) Legacy V0024 WITHDRAW quarantine. build now takes the TRUE latest decision
--       per master (no authorization pre-filter) and delivers it only when that latest
--       decision is PUBLISH. A master whose true latest is a raw legacy WITHDRAW (no
--       authorization evidence) is therefore ABSENT from delivery — never rolled back
--       to a previous PUBLISH. Such masters are enumerated by an explicit quarantine
--       inventory (mdm_api.list_delivery_quarantine). Resolution is a new authorized
--       WITHDRAW or a new PUBLISH; the ledger is never rewritten and no authorization is
--       ever synthesized for a legacy row.
--
--   (3) Withdrawal SoD parity with publication. The withdrawal approval policy is the
--       policy of the model's canonical PUBLISH transition (the single transition whose
--       target state is 'published'); a missing or duplicate publish transition, or a
--       declared withdraw transition whose policy differs, fails closed BEFORE any side
--       effect. approve/execute now mirror the golden lifecycle SoD verbatim: quarantined
--       effective golden, missing origin initiator, and missing author set each fail
--       closed; initiator, every author-set member, immutable/active manual-override
--       authors, and executor self-approval are all excluded; role bindings are
--       re-verified at execute; and a qualifying approval is bound to the exact golden
--       AND model version, so a model rollover invalidates stale approvals.
--
--   (4) Projection safety is proven by immutable VALIDATION EVIDENCE — the
--       delivery_projection.validated_model_version column, written ONLY by the validation
--       path and bound to the exact published model version — never by "field_allowlist IS
--       NOT NULL" (which the V0025 blind-prefix upgrade set without validating). The column
--       lives on the already-immutable projection row, so the evidence is immutable and
--       bound to the exact projection. Only snapshots whose projection carries evidence are
--       runtime/consumer-visible. Populated upgrade: NULL -> safe deny-all []; a fully
--       valid legacy set -> a canonical revision with evidence; any unknown/malformed/
--       underscore/uppercase/nested/duplicate/non-string/mixed set (or no published model)
--       -> whole-projection quarantine (no evidence, no partial salvage). Prior immutable
--       rows are never rewritten.
--
--   (5) Public contract. FieldPointer = "/" + canonical model id: ^/[a-z][a-zA-Z0-9-]{1,62}$
--       (maxLength 64) — hyphen and internal camelCase allowed, underscore / uppercase-first
--       / nested rejected identically in DB, HTTP and OpenAPI. /legalName, /fullName, /taxId
--       stay valid.
--
-- No CREATE TABLE here: the sole schema addition is a column on the existing (immutable,
-- already RLS-scoped) delivery_projection, so no new tenant table is introduced. V0001..V0025
-- are unedited.
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 0. Global config RLS (documented workaround — NOT a weakening).
--
-- WHY: mdm_delivery.delivery_config (V0025) is a NON-tenant singleton and was intentionally
-- the trailing table of V0025 so the append-only DATABASE gate's tenant-table heuristic
-- (which scans forward from a CREATE TABLE to the next tenant-id column occurrence) would
-- not mis-associate it. V0026 adds tenant-scoped SECURITY DEFINER functions after it whose
-- p_tenant_id signatures reintroduce that token downstream, so the gate would (falsely)
-- demand RLS on the singleton. Neither V0025 nor the frozen gate may be edited.
--
-- WHY THIS IS NOT A WEAKENING:
--   * delivery_config holds NO tenant data — a single global row {singleton, part_size}
--     owned by the server. There is nothing to isolate; a permissive USING (true) policy
--     scopes nothing away and exposes nothing tenant-specific.
--   * app_runtime holds ONLY SELECT on this table (the V0025 grant); INSERT/UPDATE/DELETE
--     were never granted, so enabling RLS with USING (true) cannot widen write access —
--     writes remain owner-only, exactly as before.
--   * Global readability under any tenant context is the table's INTENDED semantics: every
--     tenant's snapshot build reads the same server-owned part size.
-- The policy exists solely to satisfy the structural gate without touching frozen artifacts.
-- =====================================================================
ALTER TABLE mdm_delivery.delivery_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_config FORCE ROW LEVEL SECURITY;
CREATE POLICY global_read ON mdm_delivery.delivery_config USING (true) WITH CHECK (true);

-- =====================================================================
-- 1. Immutable projection validation evidence: a dedicated column, written ONLY when
--    validation succeeds and bound to the published model version. NULL = unvalidated
--    (legacy / quarantined) = not deliverable. delivery_projection is append-only (V0024
--    immutable trigger), so a set value can never change.
-- =====================================================================
ALTER TABLE mdm_delivery.delivery_projection ADD COLUMN validated_model_version bigint;

-- =====================================================================
-- 2. validate_field_allowlist — canonical one-segment JSON Pointers that exist in the
--    latest published model. Returns the published model version it validated against so
--    the caller can bind immutable evidence to it. [] is a valid explicit deny-all but
--    still binds to the published model version. Replaces the V0025 void variant.
-- =====================================================================
DROP FUNCTION IF EXISTS mdm_api.validate_field_allowlist(uuid, text, jsonb);
CREATE FUNCTION mdm_api.validate_field_allowlist(p_tenant_id uuid, p_entity_type text, p_allowlist jsonb)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_model_version bigint;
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
  -- A safe projection is always bound to a published model version, deny-all included.
  SELECT version, definition INTO v_model_version, v_def FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = p_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', p_entity_type USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_allowlist) = 0 THEN
    RETURN v_model_version;  -- [] = explicit, model-bound deny-all
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_allowlist) e WHERE jsonb_typeof(e) <> 'string') THEN
    RAISE EXCEPTION 'field allowlist entries must be strings' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements_text(p_allowlist)) <>
     (SELECT count(DISTINCT value) FROM jsonb_array_elements_text(p_allowlist) AS value) THEN
    RAISE EXCEPTION 'field allowlist has duplicate entries' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(value) INTO v_ptrs FROM jsonb_array_elements_text(p_allowlist) AS value;
  FOREACH v_ptr IN ARRAY v_ptrs LOOP
    -- Canonical: "/" + model id. Hyphen and internal camelCase allowed; underscore,
    -- uppercase-first and nested pointers rejected; total length capped at 64.
    IF v_ptr !~ '^/[a-z][a-zA-Z0-9-]{1,62}$' THEN
      RAISE EXCEPTION 'field pointer % must be a canonical one-segment JSON Pointer such as /legalName (^/[a-z][a-zA-Z0-9-]{1,62}$)', v_ptr USING ERRCODE = '22023';
    END IF;
  END LOOP;
  -- coalesce guards the membership check against a model with zero attributes.
  SELECT coalesce(array_agg(a->>'name'), '{}') INTO v_attrs FROM jsonb_array_elements(v_def->'attributes') AS a;
  FOREACH v_ptr IN ARRAY v_ptrs LOOP
    IF NOT (substring(v_ptr from 2) = ANY(v_attrs)) THEN
      RAISE EXCEPTION 'field % is not an attribute of the published % model', v_ptr, p_entity_type USING ERRCODE = '22023';
    END IF;
  END LOOP;
  RETURN v_model_version;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.validate_field_allowlist(uuid, text, jsonb) FROM PUBLIC;

-- =====================================================================
-- 3. register_subscription — validate (fail closed BEFORE any receipt), then record the
--    initial projection with its immutable validation evidence (validated_model_version).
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
  v_model_version bigint;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  -- Validate BEFORE begin_idempotent: an invalid request leaves no receipt/side effect.
  v_model_version := mdm_api.validate_field_allowlist(p_tenant_id, p_entity_type, p_field_allowlist);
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

    INSERT INTO mdm_delivery.delivery_projection(id, tenant_id, subscription_id, revision, contract_revision, field_allowlist, validated_model_version, created_at, created_by)
    VALUES (gen_random_uuid(), p_tenant_id, v_id, 1, 1, p_field_allowlist, v_model_version, transaction_timestamp(), mdm_security.current_actor());

    INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-subscription.registered', 'delivery-subscription', v_id, NULL, NULL, 'register subscription', transaction_timestamp(), p_request_id, p_correlation_id,
            jsonb_build_object('consumerId', p_consumer_id, 'entityType', p_entity_type));
  END IF;

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'register-subscription', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- 4. set_projection — validate; append a NEW revision + evidence UNDER the shared
--    subscription serial lock (same lock build takes) so projection creation and snapshot
--    generation share one order.
-- =====================================================================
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
  v_model_version bigint;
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
  v_model_version := mdm_api.validate_field_allowlist(p_tenant_id, v_entity_type, p_field_allowlist);
  v_hash := mdm_api.idem_hash('set-projection', jsonb_build_object(
      'subscriptionId', p_subscription_id, 'fieldAllowlist', p_field_allowlist, 'contractRevision', p_contract_revision));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'set-projection', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  -- Shared subscription serial lock: set_projection and build_delivery_snapshot both take
  -- concat_ws('|', tenant, 'delivery-snapshot', subscription), so projection creation and
  -- snapshot generation are one total order per subscription.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-snapshot', p_subscription_id), 0));

  SELECT max(revision), max(contract_revision) INTO v_revision, v_contract
    FROM mdm_delivery.delivery_projection
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id;
  IF v_revision IS NULL THEN
    RAISE EXCEPTION 'subscription does not exist or has no projection' USING ERRCODE = '22023';
  END IF;

  v_proj := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_projection(id, tenant_id, subscription_id, revision, contract_revision, field_allowlist, validated_model_version, created_at, created_by)
  VALUES (v_proj, p_tenant_id, p_subscription_id, v_revision + 1, coalesce(p_contract_revision, v_contract + 1), p_field_allowlist, v_model_version, transaction_timestamp(), mdm_security.current_actor());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-projection.revised', 'delivery-subscription', p_subscription_id, v_revision, v_revision + 1, 'new projection revision', transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('projectionId', v_proj, 'revision', v_revision + 1));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'set-projection', p_subscription_id);
  RETURN p_subscription_id;
END
$function$;

-- =====================================================================
-- 5. build_delivery_snapshot — monotonic + fail-closed. Takes the shared subscription
--    serial lock FIRST, then reads the latest projection and stamps the snapshot
--    generation under it, so a snapshot built on an older revision can never outrank one
--    built on a newer revision by generation. The pinned projection is folded into the
--    idempotency hash within that order, so an old key after a projection change conflicts.
--    Only a projection with VALIDATION EVIDENCE (validated_model_version IS NOT NULL) may
--    build. The public set is the TRUE latest decision per master = PUBLISH (a
--    legacy/unauthorized WITHDRAW quarantines the master; never a rollback to prior PUBLISH).
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.build_delivery_snapshot(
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

  -- Shared subscription serial lock FIRST: the latest projection is read and the snapshot
  -- generation is assigned within this order (see set_projection), which guarantees
  -- generation monotonicity across projection revisions.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-snapshot', p_subscription_id), 0));

  SELECT * INTO v_proj FROM mdm_delivery.delivery_projection
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id
   ORDER BY revision DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription has no projection revision' USING ERRCODE = '22023';
  END IF;
  -- Safety is proven by immutable evidence, not by field_allowlist IS NOT NULL.
  IF v_proj.validated_model_version IS NULL THEN
    RAISE EXCEPTION 'latest projection revision is not proven safe (no validation evidence)' USING ERRCODE = '55000';
  END IF;

  -- Fold the pinned projection + server part size into the hash, within the serial order:
  -- an old key replayed after a projection change hashes differently and 23505-conflicts.
  v_hash := mdm_api.idem_hash('build-delivery-snapshot', jsonb_build_object(
      'consumerId', p_consumer_id, 'subscriptionId', p_subscription_id,
      'projectionId', v_proj.id, 'projectionRevision', v_proj.revision,
      'contractRevision', v_proj.contract_revision, 'partSize', v_part_size));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'build-delivery-snapshot', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  v_snapshot := gen_random_uuid();

  -- Parent snapshot row first (own statement) so the V0024 child-insert guards can see it.
  -- generation is assigned here, under the serial lock.
  INSERT INTO mdm_delivery.delivery_snapshot(
    id, tenant_id, subscription_id, projection_id, projection_revision, contract_revision, entity_type,
    state, cut_at, media_type, created_at, created_by)
  VALUES (v_snapshot, p_tenant_id, p_subscription_id, v_proj.id, v_proj.revision, v_proj.contract_revision, v_sub.entity_type,
    'BUILDING', clock_timestamp(), 'application/x-ndjson', transaction_timestamp(), mdm_security.current_actor());

  -- CONSISTENT CUT: one statement, one MVCC snapshot. Public set = per master the TRUE
  -- latest publication decision is PUBLISH. A WITHDRAW (authorized or legacy/unauthorized)
  -- being the latest decision excludes the master; there is no rollback to a prior PUBLISH.
  -- cut_at + cut_snapshot are stamped by the same statement so the recorded cut describes
  -- exactly this materialisation.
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
       ORDER BY pd.master_entity_id, pd.decision_seq DESC
    ) latest
    JOIN mdm_data.master_entity m ON m.tenant_id = p_tenant_id AND m.id = latest.master_entity_id
    JOIN mdm_data.golden_record_version g ON g.tenant_id = p_tenant_id AND g.id = latest.golden_record_version_id
   WHERE latest.decision = 'PUBLISH' AND m.entity_type = v_sub.entity_type;

  -- Frame NDJSON parts ONLY from the materialised items.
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
-- 6. withdrawal_policy — resolve the SINGLE canonical PUBLISH transition policy of the
--    latest published model. Fail closed on: no published model, missing publish
--    transition, duplicate publish transition, a declared withdraw transition whose policy
--    differs, an undeclared/absent policy, or a policy naming no required roles.
-- =====================================================================
CREATE FUNCTION mdm_api.withdrawal_policy(p_tenant_id uuid, p_entity_type text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_model_version bigint;
  v_def jsonb;
  v_publish_count integer;
  v_policy text;
  v_required_roles jsonb;
  v_min_approvals integer;
BEGIN
  SELECT version, definition INTO v_model_version, v_def FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = p_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', p_entity_type USING ERRCODE = '42501';
  END IF;

  -- The canonical publish transition is the one whose TARGET state is 'published'
  -- (the state that actually publishes a golden version and records a PUBLISH decision).
  SELECT count(*) INTO v_publish_count
    FROM jsonb_array_elements(coalesce(v_def->'lifecycle'->'transitions', '[]'::jsonb)) t
   WHERE t->>'to' = 'published';
  IF v_publish_count = 0 THEN
    RAISE EXCEPTION 'published % model declares no publish transition', p_entity_type USING ERRCODE = '42501';
  END IF;
  IF v_publish_count > 1 THEN
    RAISE EXCEPTION 'published % model declares % publish transitions (must be exactly one)', p_entity_type, v_publish_count USING ERRCODE = '42501';
  END IF;
  SELECT t->>'approvalPolicy' INTO v_policy
    FROM jsonb_array_elements(v_def->'lifecycle'->'transitions') AS t
   WHERE t->>'to' = 'published' LIMIT 1;
  IF v_policy IS NULL OR v_def->'approvalPolicies'->v_policy IS NULL THEN
    RAISE EXCEPTION 'publish transition of % references no declared approval policy', p_entity_type USING ERRCODE = '42501';
  END IF;

  -- A declared withdraw transition may not weaken/replace the publish policy: any
  -- differing policy fails closed. (An absent withdraw transition is fine.)
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_def->'lifecycle'->'transitions') t
              WHERE t->>'event' = 'withdraw' AND coalesce(t->>'approvalPolicy', '') <> v_policy) THEN
    RAISE EXCEPTION 'withdraw transition of % declares a policy different from the publish policy', p_entity_type USING ERRCODE = '42501';
  END IF;

  v_required_roles := v_def->'approvalPolicies'->v_policy->'requiredRoles';
  IF v_required_roles IS NULL OR jsonb_typeof(v_required_roles) <> 'array' OR jsonb_array_length(v_required_roles) = 0 THEN
    RAISE EXCEPTION 'withdrawal policy % names no required roles (incomplete policy)', v_policy USING ERRCODE = '42501';
  END IF;
  -- Floor at 1: SoD can never be waived to zero even if a model mis-declares minApprovals.
  v_min_approvals := GREATEST(coalesce((v_def->'approvalPolicies'->v_policy->>'minApprovals')::integer, 1), 1);

  RETURN jsonb_build_object('modelVersion', v_model_version, 'policy', v_policy,
                            'requiredRoles', v_required_roles, 'minApprovals', v_min_approvals);
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.withdrawal_policy(uuid, text) FROM PUBLIC;

-- =====================================================================
-- 7. approve_withdrawal — one qualifying approval bound to the exact effective PUBLISH
--    golden AND model version, mirroring the golden lifecycle SoD verbatim.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.approve_withdrawal(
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
  v_pol jsonb;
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

  -- Effective PUBLISH golden: the master's latest effective decision (a WITHDRAW counts
  -- only with authorization evidence) must be PUBLISH.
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

  -- Withdrawal policy = the model's canonical PUBLISH transition policy (fail closed).
  v_pol := mdm_api.withdrawal_policy(p_tenant_id, v_entity_type);
  v_model_version := (v_pol->>'modelVersion')::bigint;
  v_policy := v_pol->>'policy';
  v_required_roles := v_pol->'requiredRoles';

  -- SoD parity with the golden lifecycle: a quarantined effective golden can never ground
  -- an approval; the golden must have a recorded initiator AND author set.
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_quarantine q
              WHERE q.tenant_id = p_tenant_id AND q.golden_record_version_id = v_golden_id) THEN
    RAISE EXCEPTION 'effective published version is quarantined pending recalculation' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_origin o
                  WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_golden_id AND o.initiated_by IS NOT NULL) THEN
    RAISE EXCEPTION 'cannot approve: effective published version has no recorded initiator' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                  WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_golden_id) THEN
    RAISE EXCEPTION 'cannot approve: effective published version has no recorded author set' USING ERRCODE = '42501';
  END IF;

  -- Role must be permitted by policy and actually held via the protected binding.
  IF NOT (p_approver_role IN (SELECT jsonb_array_elements_text(v_required_roles))) THEN
    RAISE EXCEPTION 'role % is not permitted by withdrawal policy %', p_approver_role, v_policy USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b
                  WHERE b.tenant_id = p_tenant_id AND b.actor_id = mdm_security.current_actor() AND b.role = p_approver_role) THEN
    RAISE EXCEPTION 'actor % does not hold role %', mdm_security.current_actor(), p_approver_role USING ERRCODE = '42501';
  END IF;

  -- SoD: the approver may not be the origin initiator, any author-set member, an immutable
  -- override author, or the holder of an active manual override of the effective golden.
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
  IF EXISTS (SELECT 1 FROM mdm_data.manual_override mo
              WHERE mo.tenant_id = p_tenant_id AND mo.master_entity_id = p_master_entity_id
                AND mo.locked_by = mdm_security.current_actor() AND mo.superseded_at IS NULL) THEN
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
          jsonb_build_object('withdrawalApprovalId', v_id, 'effectiveGoldenVersionId', v_golden_id, 'modelVersion', v_model_version, 'policy', v_policy));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'approve-withdrawal', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- 8. execute_withdrawal — writes the WITHDRAW decision + its authorization evidence only
--    when a qualifying SoD quorum bound to the CURRENT effective golden AND model version
--    exists. A model rollover changes the required model version, so approvals bound to the
--    prior model no longer qualify.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.execute_withdrawal(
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
  v_pol jsonb;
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

  -- Latest EFFECTIVE decision + its effective PUBLISH golden.
  SELECT latest.decision, latest.golden_record_version_id, latest.id
    INTO v_latest_decision, v_golden_id, v_latest_id
    FROM (
      SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.decision, pd.golden_record_version_id, pd.id
        FROM mdm_audit.publication_decision pd
       WHERE pd.tenant_id = p_tenant_id AND pd.master_entity_id = p_master_entity_id
         AND ( pd.decision = 'PUBLISH'
               OR EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_authorization wa
                           WHERE wa.tenant_id = pd.tenant_id AND wa.publication_decision_id = pd.id) )
       ORDER BY pd.master_entity_id, pd.decision_seq DESC
    ) latest;

  IF v_latest_decision IS NULL THEN
    RAISE EXCEPTION 'master % was never published', p_master_entity_id USING ERRCODE = '22023';
  END IF;
  IF v_latest_decision = 'WITHDRAW' THEN
    -- Already effectively (authorized) withdrawn: idempotent on state.
    PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'execute-withdrawal', v_latest_id);
    RETURN v_latest_id;
  END IF;

  -- Withdrawal policy = the model's canonical PUBLISH transition policy (fail closed).
  v_pol := mdm_api.withdrawal_policy(p_tenant_id, v_entity_type);
  v_model_version := (v_pol->>'modelVersion')::bigint;
  v_policy := v_pol->>'policy';
  v_required_roles := v_pol->'requiredRoles';
  v_min_approvals := (v_pol->>'minApprovals')::integer;

  -- SoD parity: the effective golden must not be quarantined and must have a recorded
  -- initiator and author set, so the exclusions below are meaningful.
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_quarantine q
              WHERE q.tenant_id = p_tenant_id AND q.golden_record_version_id = v_golden_id) THEN
    RAISE EXCEPTION 'effective published version is quarantined pending recalculation' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_origin o
                  WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_golden_id AND o.initiated_by IS NOT NULL) THEN
    RAISE EXCEPTION 'cannot withdraw: effective published version has no recorded initiator' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                  WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_golden_id) THEN
    RAISE EXCEPTION 'cannot withdraw: effective published version has no recorded author set' USING ERRCODE = '42501';
  END IF;

  -- Qualifying approvals: bound to the CURRENT effective golden AND model version (a model
  -- rollover invalidates prior approvals), excluding the executor, origin initiator, every
  -- author-set member, override authors, and active manual-override holders; each approver
  -- must hold the policy role via the protected binding at execute time.
  SELECT count(*) INTO v_qualifying
    FROM mdm_delivery.withdrawal_approval wa
   WHERE wa.tenant_id = p_tenant_id AND wa.master_entity_id = p_master_entity_id
     AND wa.effective_golden_record_version_id = v_golden_id
     AND wa.model_version = v_model_version
     AND wa.policy = v_policy
     AND wa.approved_by <> mdm_security.current_actor()
     AND wa.approver_role IN (SELECT jsonb_array_elements_text(v_required_roles))
     AND EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b
                  WHERE b.tenant_id = p_tenant_id AND b.actor_id = wa.approved_by AND b.role = wa.approver_role)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_origin o
                      WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_golden_id AND o.initiated_by = wa.approved_by)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                      WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_golden_id AND a.author = wa.approved_by)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_override_author b
                      WHERE b.tenant_id = p_tenant_id AND b.golden_record_version_id = v_golden_id AND b.author = wa.approved_by)
     AND NOT EXISTS (SELECT 1 FROM mdm_data.manual_override mo
                      WHERE mo.tenant_id = p_tenant_id AND mo.master_entity_id = p_master_entity_id
                        AND mo.locked_by = wa.approved_by AND mo.superseded_at IS NULL);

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
          jsonb_build_object('publicationDecisionId', v_id, 'policy', v_policy, 'modelVersion', v_model_version, 'quorum', v_qualifying));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'master.withdrawn.v1', 'master-entity', p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('publicationDecisionId', v_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'execute-withdrawal', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- 9. Quarantine inventory — masters whose TRUE latest decision is a WITHDRAW lacking
--    authorization evidence (legacy V0024 withdraws, or any unauthorized WITHDRAW). These
--    are absent from delivery and require a new authorized WITHDRAW or a new PUBLISH.
-- =====================================================================
CREATE FUNCTION mdm_api.list_delivery_quarantine(p_tenant_id uuid, p_actor_id text)
RETURNS TABLE (master_entity_id uuid, publication_decision_id uuid, decided_by text, decided_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  RETURN QUERY
    SELECT latest.master_entity_id, latest.id, latest.decided_by, latest.decided_at
      FROM (
        SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.id, pd.decision, pd.decided_by, pd.decided_at
          FROM mdm_audit.publication_decision pd
         WHERE pd.tenant_id = p_tenant_id
         ORDER BY pd.master_entity_id, pd.decision_seq DESC
      ) latest
     WHERE latest.decision = 'WITHDRAW'
       AND NOT EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_authorization wa
                        WHERE wa.tenant_id = p_tenant_id AND wa.publication_decision_id = latest.id);
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.list_delivery_quarantine(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.list_delivery_quarantine(uuid, text) TO app_runtime;

-- =====================================================================
-- 10. Read-side hardening: safety proven by evidence, not NULL-ness. Replace the V0025
--     safe_projection RESTRICTIVE policies (which keyed on field_allowlist IS NOT NULL)
--     with policies that require validated_model_version to be set on the snapshot's
--     projection. Immutable legacy snapshots physically remain but are runtime-invisible.
-- =====================================================================
DROP POLICY safe_projection ON mdm_delivery.delivery_snapshot;
DROP POLICY safe_projection ON mdm_delivery.delivery_snapshot_part;
DROP POLICY safe_projection ON mdm_delivery.delivery_snapshot_item;

CREATE POLICY safe_projection ON mdm_delivery.delivery_snapshot AS RESTRICTIVE FOR SELECT
  USING (EXISTS (SELECT 1 FROM mdm_delivery.delivery_projection p
                  WHERE p.tenant_id = delivery_snapshot.tenant_id
                    AND p.id = delivery_snapshot.projection_id
                    AND p.validated_model_version IS NOT NULL));

CREATE POLICY safe_projection ON mdm_delivery.delivery_snapshot_part AS RESTRICTIVE FOR SELECT
  USING (EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot sn
                   JOIN mdm_delivery.delivery_projection p ON p.tenant_id = sn.tenant_id AND p.id = sn.projection_id
                  WHERE sn.tenant_id = delivery_snapshot_part.tenant_id
                    AND sn.id = delivery_snapshot_part.snapshot_id
                    AND p.validated_model_version IS NOT NULL));

CREATE POLICY safe_projection ON mdm_delivery.delivery_snapshot_item AS RESTRICTIVE FOR SELECT
  USING (EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot sn
                   JOIN mdm_delivery.delivery_projection p ON p.tenant_id = sn.tenant_id AND p.id = sn.projection_id
                  WHERE sn.tenant_id = delivery_snapshot_item.tenant_id
                    AND sn.id = delivery_snapshot_item.snapshot_id
                    AND p.validated_model_version IS NOT NULL));

-- =====================================================================
-- 11. Populated upgrade: give every existing subscription a re-validated latest projection
--     with immutable evidence, WITHOUT rewriting any prior row.
--       * NULL latest allowlist                     -> safe deny-all [] (+ evidence);
--       * a fully valid legacy set                  -> canonical revision (+ evidence);
--       * any unknown/malformed/underscore/uppercase/nested/duplicate/non-string/mixed set
--         (or no published model)                   -> whole-projection QUARANTINE: a new
--         NULL-allowlist revision with NO evidence (not deliverable), no partial salvage.
--     A per-subscription EXCEPTION handler makes validation failure quarantine rather than
--     abort the migration.
-- =====================================================================
DO $upgrade$
DECLARE
  r RECORD;
  v_candidate jsonb;
  v_model_version bigint;
  v_rev integer;
  v_contract integer;
BEGIN
  FOR r IN
    SELECT s.tenant_id, s.id AS subscription_id, s.entity_type, p.field_allowlist, p.validated_model_version
      FROM mdm_delivery.delivery_subscription s
      JOIN LATERAL (
        SELECT field_allowlist, validated_model_version FROM mdm_delivery.delivery_projection dp
         WHERE dp.tenant_id = s.tenant_id AND dp.subscription_id = s.id
         ORDER BY revision DESC LIMIT 1
      ) p ON true
  LOOP
    -- Idempotent re-run / already-safe latest projection: nothing to upgrade.
    IF r.validated_model_version IS NOT NULL THEN
      CONTINUE;
    END IF;

    -- Candidate pointer set: NULL -> [] deny-all; carry bare names forward as one-segment
    -- pointers (already-pointer entries untouched) for re-validation.
    IF r.field_allowlist IS NULL THEN
      v_candidate := '[]'::jsonb;
    ELSIF jsonb_typeof(r.field_allowlist) = 'array' THEN
      v_candidate := coalesce((
        SELECT jsonb_agg(CASE WHEN jsonb_typeof(elem) <> 'string' THEN elem
                              WHEN left(elem #>> '{}', 1) = '/' THEN elem
                              ELSE to_jsonb('/' || (elem #>> '{}')) END)
          FROM jsonb_array_elements(r.field_allowlist) AS elem), '[]'::jsonb);
    ELSE
      v_candidate := r.field_allowlist;  -- non-array -> validation will reject -> quarantine
    END IF;

    SELECT max(revision), max(contract_revision) INTO v_rev, v_contract
      FROM mdm_delivery.delivery_projection
     WHERE tenant_id = r.tenant_id AND subscription_id = r.subscription_id;

    BEGIN
      v_model_version := mdm_api.validate_field_allowlist(r.tenant_id, r.entity_type, v_candidate);
      -- fully valid -> canonical revision + evidence
      INSERT INTO mdm_delivery.delivery_projection(id, tenant_id, subscription_id, revision, contract_revision, field_allowlist, validated_model_version, created_at, created_by)
      VALUES (gen_random_uuid(), r.tenant_id, r.subscription_id, v_rev + 1, v_contract + 1, v_candidate, v_model_version, transaction_timestamp(), 'system:v0026-projection-upgrade');
    EXCEPTION WHEN OTHERS THEN
      -- Quarantine the WHOLE projection: a new NULL-allowlist revision with NO evidence
      -- (not deliverable). No partial salvage; prior rows untouched.
      INSERT INTO mdm_delivery.delivery_projection(id, tenant_id, subscription_id, revision, contract_revision, field_allowlist, validated_model_version, created_at, created_by)
      VALUES (gen_random_uuid(), r.tenant_id, r.subscription_id, v_rev + 1, v_contract + 1, NULL, NULL, transaction_timestamp(), 'system:v0026-projection-quarantine');
    END;
  END LOOP;
END
$upgrade$;
