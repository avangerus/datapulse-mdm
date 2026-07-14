-- =====================================================================
-- V0024 — Consumer Delivery V1 (iteration P3-I3, slice S1)
-- =====================================================================
-- Publishes an immutable, tenant-scoped consumer snapshot of explicitly
-- published golden records. Two separated responsibilities:
--
--   * PUBLICATION TRUTH (schema mdm_audit): an append-only publication
--     decision ledger. It is an authoritative provenance ledger about golden
--     versions — the same category and schema as golden_version_origin and
--     golden_version_author (authoritative append-only records that business
--     logic reads), and deliberately NOT the delivery schema, keeping truth
--     separate from the delivery snapshot. A PUBLISH decision is created
--     ATOMICALLY by every live path that writes a status='published' golden
--     version, via an AFTER INSERT trigger on golden_record_version — so
--     present and future publish paths are covered without editing the frozen
--     publish functions. WITHDRAW is a separate explicit, audited command.
--     The LATEST decision per master determines the public state. Merge/unmerge
--     and live membership never drive the public set.
--
--   * DELIVERY (schema mdm_delivery): consumers (verified JWT iss+sub),
--     their subscriptions and projection revisions, and immutable published
--     snapshots materialised as a consistent cut and framed into exact-byte
--     NDJSON parts with per-part and whole-stream SHA-256.
--
-- Invariants (fail-loud, not markers):
--   * append-only ledger and snapshot content (reject_mutation / finalize guard);
--   * one MVCC statement materialises the cut; parts are built only from the
--     materialised items, never re-reading live tables;
--   * exact stored bytes are served verbatim (retry byte-identical);
--   * RLS ENABLE + FORCE + tenant_isolation on every new table;
--   * new commands are postgres-owned SECURITY DEFINER with the canonical
--     assert_caller_identity + idempotency + advisory-lock idiom.
-- V0001..V0023 are not edited.
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. Publication decision ledger (publication truth — append only)
-- =====================================================================
CREATE SEQUENCE mdm_audit.publication_decision_seq;

CREATE TABLE mdm_audit.publication_decision (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('PUBLISH', 'WITHDRAW')),
  golden_record_version_id uuid,
  golden_version bigint,
  decision_seq bigint NOT NULL DEFAULT nextval('mdm_audit.publication_decision_seq'),
  decided_by text NOT NULL CHECK (btrim(decided_by) <> ''),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  decided_at timestamptz NOT NULL,
  request_id uuid,
  correlation_id uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, decision_seq),
  FOREIGN KEY (tenant_id, master_entity_id) REFERENCES mdm_data.master_entity (tenant_id, id),
  FOREIGN KEY (tenant_id, golden_record_version_id) REFERENCES mdm_data.golden_record_version (tenant_id, id),
  CHECK (
    (decision = 'PUBLISH'  AND golden_record_version_id IS NOT NULL AND golden_version IS NOT NULL) OR
    (decision = 'WITHDRAW' AND golden_record_version_id IS NULL     AND golden_version IS NULL)
  )
);

CREATE INDEX idx_publication_decision_latest
  ON mdm_audit.publication_decision (tenant_id, master_entity_id, decision_seq DESC);

ALTER TABLE mdm_audit.publication_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_audit.publication_decision FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_audit.publication_decision
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE TRIGGER immutable_publication_decision
  BEFORE UPDATE OR DELETE ON mdm_audit.publication_decision
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

-- Atomic PUBLISH: every insert of a published golden version records a
-- PUBLISH decision in the same transaction. Fires inside the (postgres-owned,
-- SECURITY DEFINER) publish paths, which already hold the per-master advisory
-- lock, so decision_seq order matches version order for a given master.
CREATE FUNCTION mdm_audit.record_publication_decision()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
  INSERT INTO mdm_audit.publication_decision(
    id, tenant_id, master_entity_id, decision, golden_record_version_id, golden_version,
    decided_by, reason, decided_at)
  VALUES (
    gen_random_uuid(), NEW.tenant_id, NEW.master_entity_id, 'PUBLISH', NEW.id, NEW.version,
    mdm_security.current_actor(),
    'auto: golden version ' || NEW.version || ' published',
    NEW.published_at);
  RETURN NULL;
END
$function$;

CREATE TRIGGER record_publication_on_publish
  AFTER INSERT ON mdm_data.golden_record_version
  FOR EACH ROW WHEN (NEW.status = 'published')
  EXECUTE FUNCTION mdm_audit.record_publication_decision();

-- Backfill: each master with an existing published version becomes an initial
-- PUBLISH decision at its highest published version. Historically there was no
-- explicit unpublish, so a master that was ever published is treated as
-- publicly published at its latest published version. From here on, only an
-- explicit WITHDRAW removes it and only a new publish advances it.
-- DEVIATION (documented for owner/review): a later transition to a
-- non-published lifecycle state does NOT retro-withdraw; if the owner wants the
-- public set gated on the max-version status, that is a one-predicate change.
INSERT INTO mdm_audit.publication_decision(
  id, tenant_id, master_entity_id, decision, golden_record_version_id, golden_version,
  decided_by, reason, decided_at)
SELECT gen_random_uuid(), g.tenant_id, g.master_entity_id, 'PUBLISH', g.id, g.version,
       'system:backfill-v0024', 'backfill: existing published golden version', g.published_at
  FROM mdm_data.golden_record_version g
 WHERE g.status = 'published'
   AND g.version = (
     SELECT max(g2.version)
       FROM mdm_data.golden_record_version g2
      WHERE g2.tenant_id = g.tenant_id
        AND g2.master_entity_id = g.master_entity_id
        AND g2.status = 'published')
 ORDER BY g.tenant_id, g.master_entity_id, g.version;

-- =====================================================================
-- 2. WITHDRAW command (explicit, audited, idempotent)
-- =====================================================================
-- Same authenticated-identity and advisory-lock discipline as the publish
-- paths. Authority to withdraw is the publish contour (enforced by scope at
-- the web layer, which mdm:delivery-admin does NOT satisfy); the DB enforces
-- tenant+actor identity. Full approval-quorum parity with lifecycle
-- transitions is intentionally NOT replicated in S1 (withdraw is a reversible
-- visibility decision over already-published data) — escalate if quorum parity
-- is later required.
CREATE FUNCTION mdm_api.withdraw_master(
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
  v_latest_decision text;
  v_id uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('withdraw-master', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'withdraw-master', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  SELECT decision INTO v_latest_decision
    FROM mdm_audit.publication_decision
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
   ORDER BY decision_seq DESC LIMIT 1;
  IF v_latest_decision IS NULL THEN
    RAISE EXCEPTION 'master % was never published', p_master_entity_id USING ERRCODE = '22023';
  END IF;

  IF v_latest_decision = 'WITHDRAW' THEN
    -- Already withdrawn: idempotent on state. Return the latest decision id.
    SELECT id INTO v_id
      FROM mdm_audit.publication_decision
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
     ORDER BY decision_seq DESC LIMIT 1;
    PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'withdraw-master', v_id);
    RETURN v_id;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_audit.publication_decision(
    id, tenant_id, master_entity_id, decision, golden_record_version_id, golden_version,
    decided_by, reason, decided_at, request_id, correlation_id)
  VALUES (v_id, p_tenant_id, p_master_entity_id, 'WITHDRAW', NULL, NULL,
    mdm_security.current_actor(), p_reason, transaction_timestamp(), p_request_id, p_correlation_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'master.withdrawn', 'master-entity', p_master_entity_id, NULL, NULL, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('publicationDecisionId', v_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'master.withdrawn.v1', 'master-entity', p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('publicationDecisionId', v_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'withdraw-master', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- 3. Projection helper (deterministic, IMMUTABLE)
-- =====================================================================
-- NULL allowlist  -> full payload. Non-null allowlist -> object of only the
-- listed top-level attribute keys that exist. V1 supports a top-level key
-- allowlist; nested JSON-pointer projection is a documented future revision.
CREATE FUNCTION mdm_api.project_payload(p_payload jsonb, p_allowlist jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $function$
  SELECT CASE
    WHEN p_allowlist IS NULL THEN p_payload
    ELSE coalesce(
      (SELECT jsonb_object_agg(k, p_payload -> k)
         FROM jsonb_array_elements_text(p_allowlist) AS k
        WHERE p_payload ? k),
      '{}'::jsonb)
  END
$function$;

-- =====================================================================
-- 4. Consumer / subscription / projection registry (delivery)
-- =====================================================================
CREATE TABLE mdm_delivery.delivery_consumer (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  iss text NOT NULL CHECK (btrim(iss) <> ''),
  sub text NOT NULL CHECK (btrim(sub) <> ''),
  azp text,
  display_name text NOT NULL CHECK (btrim(display_name) <> ''),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, iss, sub)
);

CREATE TABLE mdm_delivery.delivery_subscription (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  consumer_id uuid NOT NULL,
  entity_type text NOT NULL CHECK (entity_type ~ '^[a-z][a-z0-9-]{1,62}$'),
  active boolean NOT NULL DEFAULT true,
  target_freshness_seconds integer NOT NULL DEFAULT 900 CHECK (target_freshness_seconds > 0),
  created_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, consumer_id, entity_type),
  FOREIGN KEY (tenant_id, consumer_id) REFERENCES mdm_delivery.delivery_consumer (tenant_id, id)
);

CREATE INDEX idx_delivery_subscription_consumer
  ON mdm_delivery.delivery_subscription (tenant_id, consumer_id);

CREATE TABLE mdm_delivery.delivery_projection (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  contract_revision integer NOT NULL CHECK (contract_revision > 0),
  field_allowlist jsonb CHECK (field_allowlist IS NULL OR jsonb_typeof(field_allowlist) = 'array'),
  created_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, subscription_id, revision),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES mdm_delivery.delivery_subscription (tenant_id, id)
);

-- =====================================================================
-- 5. Snapshot / item / part (immutable published artifact)
-- =====================================================================
CREATE SEQUENCE mdm_delivery.delivery_snapshot_generation_seq;

CREATE TABLE mdm_delivery.delivery_snapshot (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  projection_id uuid NOT NULL,
  projection_revision integer NOT NULL,
  contract_revision integer NOT NULL,
  entity_type text NOT NULL,
  state text NOT NULL CHECK (state IN ('BUILDING', 'READY', 'FAILED')),
  generation bigint NOT NULL DEFAULT nextval('mdm_delivery.delivery_snapshot_generation_seq'),
  cut_at timestamptz NOT NULL,
  item_count bigint NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  part_count integer NOT NULL DEFAULT 0 CHECK (part_count >= 0),
  byte_count bigint NOT NULL DEFAULT 0 CHECK (byte_count >= 0),
  stream_sha256 text CHECK (stream_sha256 IS NULL OR stream_sha256 ~ '^[a-f0-9]{64}$'),
  media_type text NOT NULL DEFAULT 'application/x-ndjson',
  failure_reason text,
  created_at timestamptz NOT NULL,
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  finalized_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, generation),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES mdm_delivery.delivery_subscription (tenant_id, id),
  FOREIGN KEY (tenant_id, projection_id) REFERENCES mdm_delivery.delivery_projection (tenant_id, id),
  CHECK ((state = 'READY' AND stream_sha256 IS NOT NULL AND finalized_at IS NOT NULL) OR state <> 'READY')
);

CREATE INDEX idx_delivery_snapshot_current
  ON mdm_delivery.delivery_snapshot (tenant_id, subscription_id, generation DESC);

CREATE TABLE mdm_delivery.delivery_snapshot_item (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  golden_record_version_id uuid NOT NULL,
  golden_version bigint NOT NULL,
  schema_version bigint NOT NULL,
  published_at timestamptz NOT NULL,
  projected_data jsonb NOT NULL CHECK (jsonb_typeof(projected_data) = 'object'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, snapshot_id, master_entity_id),
  FOREIGN KEY (tenant_id, snapshot_id) REFERENCES mdm_delivery.delivery_snapshot (tenant_id, id)
);

CREATE TABLE mdm_delivery.delivery_snapshot_part (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  part_number integer NOT NULL CHECK (part_number > 0),
  item_count integer NOT NULL CHECK (item_count >= 0),
  byte_count bigint NOT NULL CHECK (byte_count >= 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  content bytea NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, snapshot_id, part_number),
  FOREIGN KEY (tenant_id, snapshot_id) REFERENCES mdm_delivery.delivery_snapshot (tenant_id, id)
);

-- =====================================================================
-- 6. RLS on all new delivery tables
-- =====================================================================
ALTER TABLE mdm_delivery.delivery_consumer ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_consumer FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.delivery_consumer
  USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

ALTER TABLE mdm_delivery.delivery_subscription ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_subscription FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.delivery_subscription
  USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

ALTER TABLE mdm_delivery.delivery_projection ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_projection FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.delivery_projection
  USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

ALTER TABLE mdm_delivery.delivery_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_snapshot FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.delivery_snapshot
  USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

ALTER TABLE mdm_delivery.delivery_snapshot_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_snapshot_item FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.delivery_snapshot_item
  USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

ALTER TABLE mdm_delivery.delivery_snapshot_part ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_snapshot_part FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.delivery_snapshot_part
  USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());

-- =====================================================================
-- 7. Immutability guards
-- =====================================================================
-- Projection revisions, items and parts are append-only.
CREATE TRIGGER immutable_delivery_projection
  BEFORE UPDATE OR DELETE ON mdm_delivery.delivery_projection
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_delivery_snapshot_item
  BEFORE UPDATE OR DELETE ON mdm_delivery.delivery_snapshot_item
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
CREATE TRIGGER immutable_delivery_snapshot_part
  BEFORE UPDATE OR DELETE ON mdm_delivery.delivery_snapshot_part
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

-- A snapshot may only change while BUILDING (BUILDING -> READY|FAILED). Once
-- finalized it is immutable, and it can never be deleted.
CREATE FUNCTION mdm_delivery.guard_snapshot_finalized()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'mdm_delivery.delivery_snapshot is append-only' USING ERRCODE = '55000';
  END IF;
  IF OLD.state <> 'BUILDING' THEN
    RAISE EXCEPTION 'snapshot % is finalized (%) and immutable', OLD.id, OLD.state USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$function$;
CREATE TRIGGER guard_snapshot_finalized
  BEFORE UPDATE OR DELETE ON mdm_delivery.delivery_snapshot
  FOR EACH ROW EXECUTE FUNCTION mdm_delivery.guard_snapshot_finalized();

-- Content (items, parts) may be added only while the parent snapshot is
-- BUILDING; after finalization inserts are rejected.
CREATE FUNCTION mdm_delivery.guard_snapshot_child_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, mdm_delivery
AS $function$
DECLARE
  v_state text;
BEGIN
  SELECT state INTO v_state
    FROM mdm_delivery.delivery_snapshot
   WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id;
  IF v_state IS DISTINCT FROM 'BUILDING' THEN
    RAISE EXCEPTION 'cannot add content to snapshot % in state %', NEW.snapshot_id, coalesce(v_state, '(missing)')
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$function$;
CREATE TRIGGER guard_item_insert
  BEFORE INSERT ON mdm_delivery.delivery_snapshot_item
  FOR EACH ROW EXECUTE FUNCTION mdm_delivery.guard_snapshot_child_insert();
CREATE TRIGGER guard_part_insert
  BEFORE INSERT ON mdm_delivery.delivery_snapshot_part
  FOR EACH ROW EXECUTE FUNCTION mdm_delivery.guard_snapshot_child_insert();

-- =====================================================================
-- 8. Registry commands (delivery-admin contour at the web layer)
-- =====================================================================
-- Register a consumer identity (verified JWT iss+sub). Idempotent on the
-- business identity: an existing (iss, sub) returns the existing consumer.
CREATE FUNCTION mdm_api.register_consumer(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_iss text, p_sub text, p_azp text, p_display_name text)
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
  IF p_iss IS NULL OR btrim(p_iss) = '' OR p_sub IS NULL OR btrim(p_sub) = '' OR p_display_name IS NULL OR btrim(p_display_name) = '' THEN
    RAISE EXCEPTION 'iss, sub and displayName are required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('register-consumer', jsonb_build_object(
      'iss', p_iss, 'sub', p_sub, 'azp', p_azp, 'displayName', p_display_name));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'register-consumer', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT id INTO v_id FROM mdm_delivery.delivery_consumer
   WHERE tenant_id = p_tenant_id AND iss = p_iss AND sub = p_sub;
  IF v_id IS NULL THEN
    v_id := gen_random_uuid();
    INSERT INTO mdm_delivery.delivery_consumer(id, tenant_id, iss, sub, azp, display_name, active, created_at, created_by)
    VALUES (v_id, p_tenant_id, p_iss, p_sub, p_azp, p_display_name, true, transaction_timestamp(), mdm_security.current_actor());

    INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-consumer.registered', 'delivery-consumer', v_id, NULL, NULL, 'register consumer', transaction_timestamp(), p_request_id, p_correlation_id,
            jsonb_build_object('iss', p_iss, 'sub', p_sub));
  END IF;

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'register-consumer', v_id);
  RETURN v_id;
END
$function$;

-- Rebind a consumer's verified identity (audited admin command).
CREATE FUNCTION mdm_api.rebind_consumer(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_consumer_id uuid, p_iss text, p_sub text, p_azp text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_existing uuid;
  v_hash text;
  v_old mdm_delivery.delivery_consumer%ROWTYPE;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  IF p_iss IS NULL OR btrim(p_iss) = '' OR p_sub IS NULL OR btrim(p_sub) = '' THEN
    RAISE EXCEPTION 'iss and sub are required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('rebind-consumer', jsonb_build_object(
      'consumerId', p_consumer_id, 'iss', p_iss, 'sub', p_sub, 'azp', p_azp));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'rebind-consumer', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT * INTO v_old FROM mdm_delivery.delivery_consumer WHERE tenant_id = p_tenant_id AND id = p_consumer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'consumer does not exist' USING ERRCODE = '22023';
  END IF;

  UPDATE mdm_delivery.delivery_consumer
     SET iss = p_iss, sub = p_sub, azp = p_azp
   WHERE tenant_id = p_tenant_id AND id = p_consumer_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'delivery-consumer.rebound', 'delivery-consumer', p_consumer_id, NULL, NULL, 'rebind consumer identity', transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('oldIss', v_old.iss, 'oldSub', v_old.sub, 'newIss', p_iss, 'newSub', p_sub));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'rebind-consumer', p_consumer_id);
  RETURN p_consumer_id;
END
$function$;

-- Register a subscription and its initial projection revision (revision 1,
-- contract revision 1). Idempotent on (consumer, entity type).
CREATE FUNCTION mdm_api.register_subscription(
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
  IF p_field_allowlist IS NOT NULL AND jsonb_typeof(p_field_allowlist) <> 'array' THEN
    RAISE EXCEPTION 'field allowlist must be a JSON array' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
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

-- Add a new projection revision (changing the allowlist creates a new revision;
-- it never silently mutates the existing contract). Returns the subscription id.
CREATE FUNCTION mdm_api.set_projection(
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
  v_revision integer;
  v_contract integer;
  v_proj uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  IF p_field_allowlist IS NOT NULL AND jsonb_typeof(p_field_allowlist) <> 'array' THEN
    RAISE EXCEPTION 'field allowlist must be a JSON array' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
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
-- 9. Snapshot build (consume contour) — consistent cut + exact bytes
-- =====================================================================
-- Builds an immutable snapshot of the current public set for a subscription's
-- entity type at the latest projection revision. The cut is materialised in
-- ONE statement (one MVCC snapshot); parts are framed only from the
-- materialised items. Same idempotency key returns the same snapshot; a fresh
-- key over the same cut yields byte-identical parts (deterministic framing).
CREATE FUNCTION mdm_api.build_delivery_snapshot(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_consumer_id uuid, p_subscription_id uuid, p_page_size integer)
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
  v_snapshot uuid;
  v_page_size integer;
  v_item_total bigint;
  v_byte_total bigint;
  v_part_total integer;
  v_stream_sha text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_page_size := coalesce(p_page_size, 1000);
  IF v_page_size < 1 OR v_page_size > 100000 THEN
    RAISE EXCEPTION 'page size out of range' USING ERRCODE = '22023';
  END IF;

  v_hash := mdm_api.idem_hash('build-delivery-snapshot', jsonb_build_object(
      'consumerId', p_consumer_id, 'subscriptionId', p_subscription_id, 'pageSize', v_page_size));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'build-delivery-snapshot', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  -- Serialize concurrent builds of the SAME subscription: same-key races collapse
  -- to one snapshot; different-key builds get a monotonic generation order.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-snapshot', p_subscription_id), 0));

  SELECT * INTO v_sub FROM mdm_delivery.delivery_subscription WHERE tenant_id = p_tenant_id AND id = p_subscription_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription does not exist' USING ERRCODE = '22023';
  END IF;
  IF NOT v_sub.active THEN
    RAISE EXCEPTION 'subscription is inactive' USING ERRCODE = '55000';
  END IF;

  -- Defense in depth: the DB binds the build to the authenticated consumer
  -- subject; the subscription must belong to that consumer.
  IF v_sub.consumer_id <> p_consumer_id THEN
    RAISE EXCEPTION 'subscription does not belong to consumer' USING ERRCODE = '42501';
  END IF;
  SELECT sub INTO v_consumer_sub FROM mdm_delivery.delivery_consumer WHERE tenant_id = p_tenant_id AND id = p_consumer_id;
  IF v_consumer_sub IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION 'actor is not the subscription consumer' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_proj FROM mdm_delivery.delivery_projection
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id
   ORDER BY revision DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription has no projection revision' USING ERRCODE = '22023';
  END IF;

  v_snapshot := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_snapshot(
    id, tenant_id, subscription_id, projection_id, projection_revision, contract_revision, entity_type,
    state, cut_at, media_type, created_at, created_by)
  VALUES (v_snapshot, p_tenant_id, p_subscription_id, v_proj.id, v_proj.revision, v_proj.contract_revision, v_sub.entity_type,
    'BUILDING', transaction_timestamp(), 'application/x-ndjson', transaction_timestamp(), mdm_security.current_actor());

  -- === CONSISTENT CUT: one statement, one MVCC snapshot. ===
  -- Public set = per master the LATEST publication decision is PUBLISH; take the
  -- referenced published golden version; project the allowlist; entity type of
  -- this subscription only. Never reads membership or live golden latest.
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

  -- === Frame NDJSON parts ONLY from the materialised items. ===
  WITH ordered AS (
    SELECT master_entity_id, golden_version, schema_version, published_at, projected_data,
           (row_number() OVER (ORDER BY master_entity_id) - 1) AS rn
      FROM mdm_delivery.delivery_snapshot_item
     WHERE tenant_id = p_tenant_id AND snapshot_id = v_snapshot
  ),
  framed AS (
    SELECT ((rn / v_page_size)::integer + 1) AS part_number, rn,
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
          jsonb_build_object('snapshotId', v_snapshot, 'itemCount', v_item_total, 'partCount', v_part_total, 'streamSha256', v_stream_sha));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'build-delivery-snapshot', v_snapshot);
  RETURN v_snapshot;
END
$function$;

-- =====================================================================
-- 10. Grants (least privilege — mirror the publish-path pattern)
-- =====================================================================
-- Reads: app_runtime SELECTs the delivery tables under RLS (tenant GUC),
-- with consumer scoping enforced by the read queries.
GRANT SELECT ON mdm_audit.publication_decision TO app_runtime;
GRANT SELECT ON mdm_delivery.delivery_consumer TO app_runtime;
GRANT SELECT ON mdm_delivery.delivery_subscription TO app_runtime;
GRANT SELECT ON mdm_delivery.delivery_projection TO app_runtime;
GRANT SELECT ON mdm_delivery.delivery_snapshot TO app_runtime;
GRANT SELECT ON mdm_delivery.delivery_snapshot_item TO app_runtime;
GRANT SELECT ON mdm_delivery.delivery_snapshot_part TO app_runtime;

-- Writes: only the postgres-owned SECURITY DEFINER commands. Executable by the
-- single application principal; the web layer gates capability by scope.
REVOKE ALL ON FUNCTION mdm_api.withdraw_master(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.register_consumer(uuid, text, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.rebind_consumer(uuid, text, uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.register_subscription(uuid, text, uuid, uuid, uuid, uuid, text, integer, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.set_projection(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.build_delivery_snapshot(uuid, text, uuid, uuid, uuid, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.project_payload(jsonb, jsonb) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION mdm_api.withdraw_master(uuid, text, uuid, uuid, uuid, uuid, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.register_consumer(uuid, text, uuid, uuid, uuid, text, text, text, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.rebind_consumer(uuid, text, uuid, uuid, uuid, uuid, text, text, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.register_subscription(uuid, text, uuid, uuid, uuid, uuid, text, integer, jsonb) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.set_projection(uuid, text, uuid, uuid, uuid, uuid, jsonb, integer) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.build_delivery_snapshot(uuid, text, uuid, uuid, uuid, uuid, uuid, integer) TO app_runtime;
