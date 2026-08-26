-- V0069 — W7 structures: append-only entity redirect map (T4/T31), steward
-- ambiguity queue, deterministic ID resolution, and merge/unmerge wrappers that
-- maintain redirects without touching frozen V0001..V0068 functions.
--
-- Model: a link stores the ID as it was recorded; merge writes loser→winner,
-- unmerge closes that interval and opens loser→restored (the new master created
-- by the frozen unmerge). Resolution uses the golden version's timestamp, so a
-- link keeps the meaning it had when the value was written. Links recorded
-- during a merged period become steward tasks (T31) with the survivor as the
-- default.

SET search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- 1. entity_redirect — append-only redirect intervals.
-- ---------------------------------------------------------------------------
CREATE TABLE mdm_data.entity_redirect (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  old_master_entity_id uuid NOT NULL,
  new_master_entity_id uuid NOT NULL,
  effective_from timestamptz NOT NULL,
  effective_until timestamptz,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  created_by text NOT NULL CHECK (btrim(created_by) <> ''),
  created_at timestamptz NOT NULL,
  CONSTRAINT redirect_interval CHECK (effective_until IS NULL OR effective_until > effective_from),
  CONSTRAINT redirect_distinct CHECK (old_master_entity_id <> new_master_entity_id)
);

ALTER TABLE mdm_data.entity_redirect ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.entity_redirect FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.entity_redirect
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE FUNCTION mdm_data.guard_entity_redirect_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'DELETE'
     OR OLD.effective_until IS NOT NULL
     OR NEW.effective_until IS NULL
     OR NEW.id <> OLD.id
     OR NEW.tenant_id <> OLD.tenant_id
     OR NEW.old_master_entity_id <> OLD.old_master_entity_id
     OR NEW.new_master_entity_id <> OLD.new_master_entity_id
     OR NEW.effective_from <> OLD.effective_from
     OR NEW.reason <> OLD.reason
     OR NEW.created_by <> OLD.created_by
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'entity_redirect is append-only; interval close is the only allowed update' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$function$;

CREATE TRIGGER immutable_entity_redirect
  BEFORE UPDATE OR DELETE ON mdm_data.entity_redirect
  FOR EACH ROW EXECUTE FUNCTION mdm_data.guard_entity_redirect_append_only();

CREATE INDEX idx_entity_redirect_old
  ON mdm_data.entity_redirect (tenant_id, old_master_entity_id, effective_from DESC);
CREATE INDEX idx_entity_redirect_new
  ON mdm_data.entity_redirect (tenant_id, new_master_entity_id, effective_from DESC);

GRANT SELECT ON mdm_data.entity_redirect TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON mdm_data.entity_redirect TO app_owner;

-- ---------------------------------------------------------------------------
-- 2. reference_ambiguity — steward queue for links written during a merged
--    period and split by unmerge (T31). Default resolution stays on survivor.
-- ---------------------------------------------------------------------------
CREATE TABLE mdm_data.reference_ambiguity (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  referencing_entity_type text NOT NULL CHECK (btrim(referencing_entity_type) <> ''),
  referencing_master_entity_id uuid NOT NULL,
  attribute_name text NOT NULL CHECK (btrim(attribute_name) <> ''),
  recorded_master_entity_id uuid NOT NULL,
  survivor_master_entity_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'resolved')),
  explanation text NOT NULL CHECK (btrim(explanation) <> ''),
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL,
  CONSTRAINT ambiguity_unique UNIQUE (tenant_id, referencing_master_entity_id, attribute_name, recorded_master_entity_id)
);

ALTER TABLE mdm_data.reference_ambiguity ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.reference_ambiguity FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.reference_ambiguity
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE INDEX idx_reference_ambiguity_status
  ON mdm_data.reference_ambiguity (tenant_id, status, created_at);

GRANT SELECT ON mdm_data.reference_ambiguity TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON mdm_data.reference_ambiguity TO app_owner;

-- The new SECURITY DEFINER wrappers run as app_owner and read Core tables that
-- the migration runner (postgres) owns; grant exactly the read surface they need.
GRANT SELECT ON mdm_data.match_case TO app_owner;
GRANT SELECT ON mdm_data.entity_membership TO app_owner;
GRANT SELECT ON mdm_data.master_entity TO app_owner;
GRANT SELECT ON mdm_data.golden_record_version TO app_owner;

-- The redirect wrappers (SECURITY DEFINER, owned by app_owner) delegate to the frozen
-- base functions, which are owned by the migration runner; grant EXECUTE to app_owner.
GRANT EXECUTE ON FUNCTION mdm_api.merge_match_case(uuid, text, uuid, uuid, uuid, uuid, uuid, text) TO app_owner;
GRANT EXECUTE ON FUNCTION mdm_api.unmerge_entity(uuid, text, uuid, uuid, uuid, uuid, uuid[], text) TO app_owner;

-- ---------------------------------------------------------------------------
-- 3. resolve_entity_id — deterministic chain resolution at a point in time.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_data.resolve_entity_id(p_tenant_id uuid, p_entity_id uuid, p_at timestamptz)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_data
AS $function$
DECLARE
  v_current uuid := p_entity_id;
  v_next uuid;
  v_hops integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_entity_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  LOOP
    SELECT r.new_master_entity_id
      INTO v_next
      FROM mdm_data.entity_redirect r
     WHERE r.tenant_id = p_tenant_id
       AND r.old_master_entity_id = v_current
       AND r.effective_from <= p_at
       AND (r.effective_until IS NULL OR r.effective_until > p_at)
     ORDER BY r.effective_from DESC
     LIMIT 1;
    IF v_next IS NULL OR v_next = v_current THEN
      EXIT;
    END IF;
    v_current := v_next;
    v_hops := v_hops + 1;
    IF v_hops > 64 THEN
      RAISE EXCEPTION 'redirect chain exceeds 64 hops' USING ERRCODE = '54023';
    END IF;
  END LOOP;
  RETURN v_current;
END
$function$;

REVOKE ALL ON FUNCTION mdm_data.resolve_entity_id(uuid, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_data.resolve_entity_id(uuid, uuid, timestamptz) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_data.resolve_entity_id(uuid, uuid, timestamptz) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_data.resolve_entity_id(uuid, uuid, timestamptz) TO app_admin;
GRANT EXECUTE ON FUNCTION mdm_data.resolve_entity_id(uuid, uuid, timestamptz) TO app_owner;
ALTER FUNCTION mdm_data.resolve_entity_id(uuid, uuid, timestamptz) OWNER TO app_owner;

-- ---------------------------------------------------------------------------
-- 4. merge_match_case_with_redirect — frozen merge + redirect maintenance.
--    Own idempotency domain; the inner call uses a fresh key so the base
--    function runs exactly once per outer receipt.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.merge_match_case_with_redirect(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_match_case_id uuid, p_target_master_entity_id uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_case mdm_data.match_case%ROWTYPE;
  v_hash text;
  v_existing uuid;
  v_inner_key uuid := gen_random_uuid();
  v_winner uuid;
  v_left_master uuid;
  v_right_master uuid;
  v_entity_type text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

  SELECT * INTO v_case
    FROM mdm_data.match_case
   WHERE tenant_id = p_tenant_id AND id = p_match_case_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'match case does not exist' USING ERRCODE = '22023';
  END IF;
  v_entity_type := v_case.entity_type;

  v_hash := mdm_api.idem_hash('merge-match-case-with-redirect', jsonb_build_object(
      'matchCaseId', p_match_case_id, 'targetMasterEntityId', p_target_master_entity_id));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'merge-match-case-with-redirect', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  -- Capture pre-merge masters so redirects can be written for every loser.
  SELECT master_entity_id INTO v_left_master
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND source_record_id = v_case.left_source_record_id AND removed_at IS NULL;
  SELECT master_entity_id INTO v_right_master
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND source_record_id = v_case.right_source_record_id AND removed_at IS NULL;

  v_winner := mdm_api.merge_match_case(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, v_inner_key,
      p_match_case_id, p_target_master_entity_id, p_reason);

  IF v_left_master IS NOT NULL AND v_left_master <> v_winner THEN
    INSERT INTO mdm_data.entity_redirect(
      id, tenant_id, old_master_entity_id, new_master_entity_id,
      effective_from, effective_until, reason, created_by, created_at)
    VALUES (
      gen_random_uuid(), p_tenant_id, v_left_master, v_winner,
      transaction_timestamp(), NULL, p_reason, mdm_security.current_actor(), transaction_timestamp());
    INSERT INTO mdm_audit.audit_event(
      event_id, tenant_id, actor, actor_type, action, object_type, object_id,
      new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (
      gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'entity.redirect-added',
      'entity-redirect', v_left_master, 1, p_reason, transaction_timestamp(),
      p_request_id, p_correlation_id,
      jsonb_build_object('oldMasterEntityId', v_left_master, 'newMasterEntityId', v_winner));
    INSERT INTO mdm_delivery.outbox_event(
      event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
      occurred_at, correlation_id, causation_id, payload)
    VALUES (
      gen_random_uuid(), p_tenant_id, 'entity.redirect-added.v1', v_entity_type, v_winner, 1,
      transaction_timestamp(), p_correlation_id, p_request_id,
      jsonb_build_object('oldMasterEntityId', v_left_master, 'newMasterEntityId', v_winner));
  END IF;

  IF v_right_master IS NOT NULL AND v_right_master <> v_winner THEN
    INSERT INTO mdm_data.entity_redirect(
      id, tenant_id, old_master_entity_id, new_master_entity_id,
      effective_from, effective_until, reason, created_by, created_at)
    VALUES (
      gen_random_uuid(), p_tenant_id, v_right_master, v_winner,
      transaction_timestamp(), NULL, p_reason, mdm_security.current_actor(), transaction_timestamp());
    INSERT INTO mdm_audit.audit_event(
      event_id, tenant_id, actor, actor_type, action, object_type, object_id,
      new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (
      gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'entity.redirect-added',
      'entity-redirect', v_right_master, 1, p_reason, transaction_timestamp(),
      p_request_id, p_correlation_id,
      jsonb_build_object('oldMasterEntityId', v_right_master, 'newMasterEntityId', v_winner));
    INSERT INTO mdm_delivery.outbox_event(
      event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
      occurred_at, correlation_id, causation_id, payload)
    VALUES (
      gen_random_uuid(), p_tenant_id, 'entity.redirect-added.v1', v_entity_type, v_winner, 1,
      transaction_timestamp(), p_correlation_id, p_request_id,
      jsonb_build_object('oldMasterEntityId', v_right_master, 'newMasterEntityId', v_winner));
  END IF;

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'merge-match-case-with-redirect', v_winner);
  RETURN v_winner;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.merge_match_case_with_redirect(uuid, text, uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.merge_match_case_with_redirect(uuid, text, uuid, uuid, uuid, uuid, uuid, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.merge_match_case_with_redirect(uuid, text, uuid, uuid, uuid, uuid, uuid, text) TO app_owner;
ALTER FUNCTION mdm_api.merge_match_case_with_redirect(uuid, text, uuid, uuid, uuid, uuid, uuid, text) OWNER TO app_owner;

-- ---------------------------------------------------------------------------
-- 5. unmerge_entity_with_redirect — frozen unmerge + interval closure + T31
--    ambiguity detection for links written during the merged period.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.unmerge_entity_with_redirect(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_master_entity_id uuid, p_source_record_ids uuid[], p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_inner_key uuid := gen_random_uuid();
  v_new_master uuid;
  v_entity_type text;
  v_source uuid;
  v_old_master uuid;
  v_merge_at timestamptz;
  v_ref uuid;
  v_attribute_name text;
  v_cut timestamptz;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = ''
     OR p_source_record_ids IS NULL OR array_length(p_source_record_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'actor, reason and source records are required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

  SELECT entity_type INTO v_entity_type
    FROM mdm_data.master_entity
   WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF v_entity_type IS NULL THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  v_hash := mdm_api.idem_hash('unmerge-entity-with-redirect', jsonb_build_object(
      'masterEntityId', p_master_entity_id,
      'sourceRecordIds', to_jsonb(p_source_record_ids)));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'unmerge-entity-with-redirect', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  v_cut := transaction_timestamp();
  v_new_master := mdm_api.unmerge_entity(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, v_inner_key,
      p_master_entity_id, p_source_record_ids, p_reason);

  FOREACH v_source IN ARRAY p_source_record_ids
  LOOP
    -- The original pre-merge master is the membership row that was removed by the last merge.
    SELECT m.master_entity_id, m.removed_at
      INTO v_old_master, v_merge_at
      FROM mdm_data.entity_membership m
     WHERE m.tenant_id = p_tenant_id AND m.source_record_id = v_source
       AND m.removed_at IS NOT NULL AND m.removed_at < v_cut
     ORDER BY m.removed_at DESC
     LIMIT 1;

    IF v_old_master IS NOT NULL AND v_old_master <> p_master_entity_id THEN
      -- Close the merge-time redirect loser→merged and open loser→restored.
      UPDATE mdm_data.entity_redirect
         SET effective_until = transaction_timestamp()
       WHERE tenant_id = p_tenant_id
         AND old_master_entity_id = v_old_master
         AND new_master_entity_id = p_master_entity_id
         AND effective_until IS NULL;

      INSERT INTO mdm_data.entity_redirect(
        id, tenant_id, old_master_entity_id, new_master_entity_id,
        effective_from, effective_until, reason, created_by, created_at)
      VALUES (
        gen_random_uuid(), p_tenant_id, v_old_master, v_new_master,
        transaction_timestamp(), NULL, p_reason, mdm_security.current_actor(), transaction_timestamp());

      INSERT INTO mdm_audit.audit_event(
        event_id, tenant_id, actor, actor_type, action, object_type, object_id,
        new_version, reason, occurred_at, request_id, correlation_id, details)
      VALUES (
        gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'entity.redirect-unmerged',
        'entity-redirect', v_old_master, 1, p_reason, transaction_timestamp(),
        p_request_id, p_correlation_id,
        jsonb_build_object('mergedMasterEntityId', p_master_entity_id,
                           'restoredMasterEntityId', v_new_master,
                           'mergedUntil', transaction_timestamp()));

      -- T31: any link value recorded during the merged interval that pointed at the
      -- merged master (directly or via the loser chain) becomes a steward task.
      FOR v_ref, v_attribute_name IN
        SELECT gv.master_entity_id, kv.key
          FROM mdm_data.golden_record_version gv,
               LATERAL jsonb_each(gv.payload) kv
         WHERE gv.tenant_id = p_tenant_id
           AND gv.version = (SELECT max(g2.version)
                               FROM mdm_data.golden_record_version g2
                              WHERE g2.tenant_id = gv.tenant_id
                                AND g2.master_entity_id = gv.master_entity_id)
           AND coalesce(gv.published_at, gv.calculated_at) >= v_merge_at
           AND (kv.value #>> '{}') IN (v_old_master::text, p_master_entity_id::text)
      LOOP
        IF NOT EXISTS (
          SELECT 1 FROM mdm_data.reference_ambiguity a
           WHERE a.tenant_id = p_tenant_id
             AND a.referencing_master_entity_id = v_ref
             AND a.attribute_name = v_attribute_name
             AND a.recorded_master_entity_id = v_old_master
             AND a.status = 'open') THEN
          INSERT INTO mdm_data.reference_ambiguity(
            id, tenant_id, referencing_entity_type, referencing_master_entity_id,
            attribute_name, recorded_master_entity_id, survivor_master_entity_id,
            status, explanation, created_at)
          VALUES (
            gen_random_uuid(), p_tenant_id, v_entity_type, v_ref, v_attribute_name,
            v_old_master, p_master_entity_id, 'open',
            'Ссылка записана в период слияния и после разделения неоднозначна; дефолт — выжившая запись.',
            transaction_timestamp());
          INSERT INTO mdm_delivery.outbox_event(
            event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
            occurred_at, correlation_id, causation_id, payload)
          VALUES (
            gen_random_uuid(), p_tenant_id, 'reference-ambiguity.opened.v1', 'entity-redirect', v_ref, 1,
            transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('referencingMasterEntityId', v_ref,
                               'attributeName', v_attribute_name,
                               'survivorMasterEntityId', p_master_entity_id));
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'unmerge-entity-with-redirect', v_new_master);
  RETURN v_new_master;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.unmerge_entity_with_redirect(uuid, text, uuid, uuid, uuid, uuid, uuid[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.unmerge_entity_with_redirect(uuid, text, uuid, uuid, uuid, uuid, uuid[], text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.unmerge_entity_with_redirect(uuid, text, uuid, uuid, uuid, uuid, uuid[], text) TO app_owner;
ALTER FUNCTION mdm_api.unmerge_entity_with_redirect(uuid, text, uuid, uuid, uuid, uuid, uuid[], text) OWNER TO app_owner;
