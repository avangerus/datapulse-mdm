-- V0070 — W7 structures: hierarchy cycle guard (T5/T22), reverse-link index for
-- archive integrity (T35), and the guarded lifecycle transition (restrict/flag).
--
-- Lock order (documented in 09-TENSION-REGISTER T22): SNAP < IDEM < GOLD < HIER.
-- The hierarchy guard acquires HIER advisory locks on (master, parent) in
-- deterministic order AFTER the caller already holds the GOLD lock; no function
-- acquires HIER before GOLD.

SET search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- 1. published_model_definition — latest published model per entity type.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_data.published_model_definition(p_tenant_id uuid, p_entity_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_control
AS $function$
DECLARE
  v_definition jsonb;
BEGIN
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  SELECT definition INTO v_definition
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id
     AND status = 'published'
     AND definition ->> 'entityType' = p_entity_type
   ORDER BY version DESC
   LIMIT 1;
  RETURN v_definition;
END
$function$;

REVOKE ALL ON FUNCTION mdm_data.published_model_definition(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_data.published_model_definition(uuid, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_data.published_model_definition(uuid, text) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_data.published_model_definition(uuid, text) TO app_admin;
GRANT EXECUTE ON FUNCTION mdm_data.published_model_definition(uuid, text) TO app_owner;
ALTER FUNCTION mdm_data.published_model_definition(uuid, text) OWNER TO app_owner;

-- ---------------------------------------------------------------------------
-- 2. entity_link_reference — reverse-link index (recorded target at version time;
--    current target = resolve_entity_id(recorded, now)).
-- ---------------------------------------------------------------------------
CREATE TABLE mdm_data.entity_link_reference (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  referencing_master_entity_id uuid NOT NULL,
  referencing_entity_type text NOT NULL CHECK (btrim(referencing_entity_type) <> ''),
  attribute_name text NOT NULL CHECK (btrim(attribute_name) <> ''),
  target_master_entity_id uuid NOT NULL,
  golden_record_version_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL,
  CONSTRAINT link_reference_unique
    UNIQUE (tenant_id, referencing_master_entity_id, attribute_name, golden_record_version_id)
);

ALTER TABLE mdm_data.entity_link_reference ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.entity_link_reference FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.entity_link_reference
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE INDEX idx_link_reference_target
  ON mdm_data.entity_link_reference (tenant_id, referencing_entity_type, attribute_name, target_master_entity_id);
CREATE INDEX idx_link_reference_referencer
  ON mdm_data.entity_link_reference (tenant_id, referencing_master_entity_id);

GRANT SELECT ON mdm_data.entity_link_reference TO app_runtime;
GRANT SELECT, INSERT ON mdm_data.entity_link_reference TO app_owner;
GRANT SELECT ON mdm_control.model_version TO app_owner;
GRANT SELECT, INSERT ON mdm_data.validation_issue TO app_owner;
-- The guarded lifecycle entrypoint (SECURITY DEFINER, owned by app_owner) delegates to
-- the frozen transition_lifecycle; grant EXECUTE to app_owner.
GRANT EXECUTE ON FUNCTION mdm_api.transition_lifecycle(uuid, text, uuid, uuid, uuid, uuid, text, bigint, text) TO app_owner;

-- ---------------------------------------------------------------------------
-- 3. sync_link_references — maintain the reverse index on golden version writes.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_data.sync_link_references() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data
AS $function$
DECLARE
  v_entity_type text;
  v_definition jsonb;
  v_attr jsonb;
  v_attr_name text;
  v_value text;
  v_target uuid;
BEGIN
  IF NEW.tenant_id IS NULL OR NEW.payload IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM set_config('datapulse.tenant_id', NEW.tenant_id::text, true);

  SELECT entity_type INTO v_entity_type
    FROM mdm_data.master_entity
   WHERE tenant_id = NEW.tenant_id AND id = NEW.master_entity_id;
  IF v_entity_type IS NULL THEN
    RETURN NEW;
  END IF;
  v_definition := mdm_data.published_model_definition(NEW.tenant_id, v_entity_type);
  IF v_definition IS NULL THEN
    RETURN NEW;
  END IF;

  FOR v_attr IN SELECT jsonb_array_elements(v_definition -> 'attributes')
  LOOP
    IF v_attr ->> 'type' <> 'link' THEN
      CONTINUE;
    END IF;
    v_attr_name := v_attr ->> 'name';
    IF v_attr_name IS NULL OR NOT NEW.payload ? v_attr_name THEN
      CONTINUE;
    END IF;
    v_value := (NEW.payload -> v_attr_name) #>> '{}';
    IF v_value IS NULL THEN
      CONTINUE;
    END IF;
    BEGIN
      v_target := mdm_data.resolve_entity_id(
          NEW.tenant_id, v_value::uuid, coalesce(NEW.published_at, NEW.calculated_at, transaction_timestamp()));
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'link attribute % has a non-uuid value', v_attr_name USING ERRCODE = '22023';
    END;
    INSERT INTO mdm_data.entity_link_reference(
      id, tenant_id, referencing_master_entity_id, referencing_entity_type,
      attribute_name, target_master_entity_id, golden_record_version_id, recorded_at)
    VALUES (
      gen_random_uuid(), NEW.tenant_id, NEW.master_entity_id, v_entity_type, v_attr_name,
      v_target, NEW.id, coalesce(NEW.published_at, NEW.calculated_at, transaction_timestamp()));
    INSERT INTO mdm_audit.audit_event(
      event_id, tenant_id, actor, actor_type, action, object_type, object_id,
      new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (
      gen_random_uuid(), NEW.tenant_id, mdm_security.current_actor(), 'service', 'link-reference.synced',
      'golden-record-version', NEW.id, NEW.version, 'reverse link index sync', transaction_timestamp(),
      NEW.id, NEW.id,
      jsonb_build_object('attributeName', v_attr_name, 'targetMasterEntityId', v_target));
    INSERT INTO mdm_delivery.outbox_event(
      event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
      occurred_at, correlation_id, causation_id, payload)
    VALUES (
      gen_random_uuid(), NEW.tenant_id, 'link-reference.synced.v1', v_entity_type, NEW.master_entity_id, NEW.version,
      transaction_timestamp(), NEW.id, NEW.id,
      jsonb_build_object('attributeName', v_attr_name, 'targetMasterEntityId', v_target));
  END LOOP;
  RETURN NEW;
END
$function$;

REVOKE ALL ON FUNCTION mdm_data.sync_link_references() FROM PUBLIC;
ALTER FUNCTION mdm_data.sync_link_references() OWNER TO app_owner;

-- ---------------------------------------------------------------------------
-- 4. guard_hierarchy_cycle — parent chain walk under HIER locks (T5/T22).
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_data.guard_hierarchy_cycle() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data
AS $function$
DECLARE
  v_entity_type text;
  v_definition jsonb;
  v_parent_attr text;
  v_parent_value text;
  v_parent_id uuid;
  v_current uuid;
  v_next text;
  v_payload jsonb;
  v_lock_a bigint;
  v_lock_b bigint;
  v_depth integer := 0;
BEGIN
  IF NEW.tenant_id IS NULL OR NEW.payload IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM set_config('datapulse.tenant_id', NEW.tenant_id::text, true);

  SELECT entity_type INTO v_entity_type
    FROM mdm_data.master_entity
   WHERE tenant_id = NEW.tenant_id AND id = NEW.master_entity_id;
  IF v_entity_type IS NULL THEN
    RETURN NEW;
  END IF;
  v_definition := mdm_data.published_model_definition(NEW.tenant_id, v_entity_type);
  IF v_definition IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT attr ->> 'name' INTO v_parent_attr
    FROM jsonb_array_elements(v_definition -> 'attributes') attr
   WHERE attr ->> 'type' = 'link' AND attr ->> 'linkRole' = 'parent'
   LIMIT 1;
  IF v_parent_attr IS NULL THEN
    RETURN NEW;
  END IF;
  v_parent_value := (NEW.payload -> v_parent_attr) #>> '{}';
  IF v_parent_value IS NULL THEN
    RETURN NEW;
  END IF;
  BEGIN
    v_parent_id := v_parent_value::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'hierarchy parent % has a non-uuid value', v_parent_attr USING ERRCODE = '22023';
  END;

  -- HIER lock pair in deterministic order (global order: GOLD ... < HIER).
  v_lock_a := hashtextextended(concat_ws('|', NEW.tenant_id, 'hierarchy', NEW.master_entity_id::text), 0);
  v_lock_b := hashtextextended(concat_ws('|', NEW.tenant_id, 'hierarchy', v_parent_id::text), 0);
  IF v_lock_a <= v_lock_b THEN
    PERFORM pg_advisory_xact_lock(v_lock_a);
    PERFORM pg_advisory_xact_lock(v_lock_b);
  ELSE
    PERFORM pg_advisory_xact_lock(v_lock_b);
    PERFORM pg_advisory_xact_lock(v_lock_a);
  END IF;

  -- Walk the committed parent chain from the new parent upward. Each nested
  -- statement takes a fresh snapshot in READ COMMITTED, so a concurrently
  -- committed edge that appeared while we waited on the locks is visible.
  v_current := v_parent_id;
  LOOP
    EXIT WHEN v_current IS NULL;
    IF v_current = NEW.master_entity_id THEN
      RAISE EXCEPTION 'hierarchy cycle detected: % would become an ancestor of itself',
        NEW.master_entity_id USING ERRCODE = '23514';
    END IF;
    SELECT payload INTO v_payload
      FROM mdm_data.golden_record_version
     WHERE tenant_id = NEW.tenant_id AND master_entity_id = v_current
     ORDER BY version DESC
     LIMIT 1;
    IF v_payload IS NULL THEN
      EXIT;
    END IF;
    v_next := (v_payload -> v_parent_attr) #>> '{}';
    EXIT WHEN v_next IS NULL;
    BEGIN
      v_current := v_next::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'hierarchy parent % has a non-uuid value', v_parent_attr USING ERRCODE = '22023';
    END;
    v_depth := v_depth + 1;
    IF v_depth > 10000 THEN
      RAISE EXCEPTION 'hierarchy depth exceeds 10000' USING ERRCODE = '54023';
    END IF;
  END LOOP;
  RETURN NEW;
END
$function$;

REVOKE ALL ON FUNCTION mdm_data.guard_hierarchy_cycle() FROM PUBLIC;
ALTER FUNCTION mdm_data.guard_hierarchy_cycle() OWNER TO app_owner;

CREATE TRIGGER guard_hierarchy_cycle
  BEFORE INSERT ON mdm_data.golden_record_version
  FOR EACH ROW EXECUTE FUNCTION mdm_data.guard_hierarchy_cycle();
CREATE TRIGGER sync_link_references
  BEFORE INSERT ON mdm_data.golden_record_version
  FOR EACH ROW EXECUTE FUNCTION mdm_data.sync_link_references();

-- ---------------------------------------------------------------------------
-- 5. transition_lifecycle_guarded — archive link integrity (restrict/flag)
--    before delegating to the frozen lifecycle transition.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.transition_lifecycle_guarded(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_master_entity_id uuid, p_event text, p_base_version bigint, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_inner_key uuid := gen_random_uuid();
  v_entity_type text;
  v_definition jsonb;
  v_to_state text;
  v_ref_entity_type text;
  v_attr jsonb;
  v_attr_name text;
  v_policy text;
  v_ref uuid;
  v_result uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

  SELECT entity_type INTO v_entity_type
    FROM mdm_data.master_entity
   WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF v_entity_type IS NULL THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  v_hash := mdm_api.idem_hash('transition-lifecycle-guarded', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'event', p_event, 'baseVersion', p_base_version));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'transition-lifecycle-guarded', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  v_definition := mdm_data.published_model_definition(p_tenant_id, v_entity_type);
  IF v_definition IS NULL THEN
    RAISE EXCEPTION 'published model does not exist for %', v_entity_type USING ERRCODE = '22023';
  END IF;
  SELECT t ->> 'to' INTO v_to_state
    FROM jsonb_array_elements(v_definition -> 'lifecycle' -> 'transitions') t
   WHERE t ->> 'event' = p_event
   LIMIT 1;
  IF v_to_state IS NULL THEN
    RAISE EXCEPTION 'unknown lifecycle event %', p_event USING ERRCODE = '22023';
  END IF;

  IF v_to_state = 'archived' THEN
    FOR v_ref_entity_type, v_attr IN
      SELECT mv.definition ->> 'entityType', attr
        FROM mdm_control.model_version mv,
             LATERAL jsonb_array_elements(mv.definition -> 'attributes') attr
       WHERE mv.tenant_id = p_tenant_id
         AND mv.status = 'published'
         AND attr ->> 'type' = 'link'
         AND attr ->> 'linkTarget' = v_entity_type
         AND mv.version = (
               SELECT max(mv2.version)
                 FROM mdm_control.model_version mv2
                WHERE mv2.tenant_id = p_tenant_id
                  AND mv2.status = 'published'
                  AND mv2.definition ->> 'entityType' = mv.definition ->> 'entityType')
    LOOP
      v_attr_name := v_attr ->> 'name';
      v_policy := coalesce(v_attr ->> 'archivePolicy', 'restrict');
      SELECT r.referencing_master_entity_id INTO v_ref
        FROM mdm_data.entity_link_reference r
       WHERE r.tenant_id = p_tenant_id
         AND r.referencing_entity_type = v_ref_entity_type
         AND r.attribute_name = v_attr_name
         AND mdm_data.resolve_entity_id(p_tenant_id, r.target_master_entity_id, transaction_timestamp()) = p_master_entity_id
       LIMIT 1;
      IF v_ref IS NOT NULL THEN
        IF v_policy = 'restrict' THEN
          RAISE EXCEPTION 'cannot archive %: active reference %.% points to it',
            v_entity_type, v_ref_entity_type, v_attr_name USING ERRCODE = '55000';
        ELSE
          INSERT INTO mdm_data.validation_issue(
            id, tenant_id, master_entity_id, rule_id, attribute_path, severity, message, status, created_at)
          VALUES (
            gen_random_uuid(), p_tenant_id, v_ref, 'link:flag:archive', '/' || v_attr_name, 'warning',
            'Цель ссылки архивирована; проверьте значение', 'open', transaction_timestamp());
          INSERT INTO mdm_audit.audit_event(
            event_id, tenant_id, actor, actor_type, action, object_type, object_id,
            new_version, reason, occurred_at, request_id, correlation_id, details)
          VALUES (
            gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'link-integrity.flagged',
            'master-entity', v_ref, 1, p_reason, transaction_timestamp(),
            p_request_id, p_correlation_id,
            jsonb_build_object('attributeName', v_attr_name,
                               'targetMasterEntityId', p_master_entity_id,
                               'archivePolicy', v_policy));
          INSERT INTO mdm_delivery.outbox_event(
            event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version,
            occurred_at, correlation_id, causation_id, payload)
          VALUES (
            gen_random_uuid(), p_tenant_id, 'link-integrity.flagged.v1', 'master-entity', v_ref, 1,
            transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('attributeName', v_attr_name,
                               'targetMasterEntityId', p_master_entity_id,
                               'archivePolicy', v_policy));
        END IF;
      END IF;
    END LOOP;
  END IF;

  v_result := mdm_api.transition_lifecycle(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, v_inner_key,
      p_master_entity_id, p_event, p_base_version, p_reason);
  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'transition-lifecycle-guarded', v_result);
  RETURN v_result;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.transition_lifecycle_guarded(uuid, text, uuid, uuid, uuid, uuid, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.transition_lifecycle_guarded(uuid, text, uuid, uuid, uuid, uuid, text, bigint, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.transition_lifecycle_guarded(uuid, text, uuid, uuid, uuid, uuid, text, bigint, text) TO app_owner;
ALTER FUNCTION mdm_api.transition_lifecycle_guarded(uuid, text, uuid, uuid, uuid, uuid, text, bigint, text) OWNER TO app_owner;
