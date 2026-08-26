-- V0071 — W7 delivery enrichment (T37): snapshot values for link attributes
-- become {id, display}; a hierarchy parent additionally carries the path from
-- the root. The frozen build_delivery_snapshot stays untouched; the application
-- switches its binding to build_delivery_snapshot_v2 (same signature), so the
-- format change is explicit and contract_revision is operator-controlled.

SET search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- 1. display_for_master — human-readable label of a master at a point in time:
--    the title attribute of the target's published model, latest golden value.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_data.display_for_master(p_tenant_id uuid, p_master_id uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data
AS $function$
DECLARE
  v_entity_type text;
  v_definition jsonb;
  v_title text;
  v_payload jsonb;
BEGIN
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  SELECT entity_type INTO v_entity_type
    FROM mdm_data.master_entity
   WHERE tenant_id = p_tenant_id AND id = p_master_id;
  IF v_entity_type IS NULL THEN
    RETURN p_master_id::text;
  END IF;
  v_definition := mdm_data.published_model_definition(p_tenant_id, v_entity_type);
  IF v_definition IS NULL OR v_definition -> 'presentation' IS NULL THEN
    RETURN p_master_id::text;
  END IF;
  v_title := v_definition -> 'presentation' ->> 'titleAttribute';
  IF v_title IS NULL THEN
    RETURN p_master_id::text;
  END IF;
  SELECT payload INTO v_payload
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_id
   ORDER BY version DESC
   LIMIT 1;
  IF v_payload IS NULL THEN
    RETURN p_master_id::text;
  END IF;
  RETURN coalesce(v_payload ->> v_title, p_master_id::text);
END
$function$;

REVOKE ALL ON FUNCTION mdm_data.display_for_master(uuid, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_data.display_for_master(uuid, uuid, timestamptz) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_data.display_for_master(uuid, uuid, timestamptz) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_data.display_for_master(uuid, uuid, timestamptz) TO app_admin;
GRANT EXECUTE ON FUNCTION mdm_data.display_for_master(uuid, uuid, timestamptz) TO app_owner;
ALTER FUNCTION mdm_data.display_for_master(uuid, uuid, timestamptz) OWNER TO app_owner;

-- ---------------------------------------------------------------------------
-- 2. hierarchy_path — ancestors root..parent as [{id, display}] (server-side
--    recursion; the consumer never recurses).
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_data.hierarchy_path(
  p_tenant_id uuid, p_parent_id uuid, p_parent_attr text, p_definition jsonb, p_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data
AS $function$
DECLARE
  v_current uuid := p_parent_id;
  v_items jsonb := '[]'::jsonb;
  v_payload jsonb;
  v_next text;
  v_depth integer := 0;
BEGIN
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  LOOP
    EXIT WHEN v_current IS NULL;
    v_items := jsonb_build_array(jsonb_build_object(
                 'id', v_current,
                 'display', mdm_data.display_for_master(p_tenant_id, v_current, p_at))) || v_items;
    SELECT payload INTO v_payload
      FROM mdm_data.golden_record_version
     WHERE tenant_id = p_tenant_id AND master_entity_id = v_current
     ORDER BY version DESC
     LIMIT 1;
    IF v_payload IS NULL THEN
      EXIT;
    END IF;
    v_next := (v_payload -> p_parent_attr) #>> '{}';
    EXIT WHEN v_next IS NULL;
    BEGIN
      v_current := v_next::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      EXIT;
    END;
    v_depth := v_depth + 1;
    IF v_depth > 10000 THEN
      RAISE EXCEPTION 'hierarchy path exceeds 10000' USING ERRCODE = '54023';
    END IF;
  END LOOP;
  RETURN v_items;
END
$function$;

REVOKE ALL ON FUNCTION mdm_data.hierarchy_path(uuid, uuid, text, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_data.hierarchy_path(uuid, uuid, text, jsonb, timestamptz) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_data.hierarchy_path(uuid, uuid, text, jsonb, timestamptz) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_data.hierarchy_path(uuid, uuid, text, jsonb, timestamptz) TO app_admin;
GRANT EXECUTE ON FUNCTION mdm_data.hierarchy_path(uuid, uuid, text, jsonb, timestamptz) TO app_owner;
ALTER FUNCTION mdm_data.hierarchy_path(uuid, uuid, text, jsonb, timestamptz) OWNER TO app_owner;

-- ---------------------------------------------------------------------------
-- 3. project_payload_enriched — allowlist projection + link enrichment.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.project_payload_enriched(
  p_tenant_id uuid, p_entity_type text, p_payload jsonb, p_allowlist jsonb, p_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data
AS $function$
DECLARE
  v_projected jsonb;
  v_definition jsonb;
  v_attr jsonb;
  v_name text;
  v_raw text;
  v_resolved uuid;
  v_display text;
  v_value jsonb;
  v_path jsonb;
BEGIN
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  v_projected := mdm_api.project_payload(p_payload, p_allowlist);
  v_definition := mdm_data.published_model_definition(p_tenant_id, p_entity_type);
  IF v_definition IS NULL THEN
    RETURN v_projected;
  END IF;
  FOR v_attr IN SELECT jsonb_array_elements(v_definition -> 'attributes')
  LOOP
    IF v_attr ->> 'type' <> 'link' THEN
      CONTINUE;
    END IF;
    v_name := v_attr ->> 'name';
    IF v_name IS NULL OR NOT v_projected ? v_name THEN
      CONTINUE;
    END IF;
    v_raw := (v_projected -> v_name) #>> '{}';
    IF v_raw IS NULL THEN
      CONTINUE;
    END IF;
    BEGIN
      v_resolved := mdm_data.resolve_entity_id(p_tenant_id, v_raw::uuid, p_at);
    EXCEPTION WHEN invalid_text_representation THEN
      CONTINUE;
    END;
    v_display := mdm_data.display_for_master(p_tenant_id, v_resolved, p_at);
    v_value := jsonb_build_object('id', v_resolved, 'display', v_display);
    IF v_attr ->> 'linkRole' = 'parent' THEN
      v_path := mdm_data.hierarchy_path(p_tenant_id, v_resolved, v_name, v_definition, p_at);
      v_value := v_value || jsonb_build_object('path', v_path);
    END IF;
    v_projected := jsonb_set(v_projected, ARRAY[v_name], v_value);
  END LOOP;
  RETURN v_projected;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.project_payload_enriched(uuid, text, jsonb, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.project_payload_enriched(uuid, text, jsonb, jsonb, timestamptz) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.project_payload_enriched(uuid, text, jsonb, jsonb, timestamptz) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_api.project_payload_enriched(uuid, text, jsonb, jsonb, timestamptz) TO app_admin;
GRANT EXECUTE ON FUNCTION mdm_api.project_payload_enriched(uuid, text, jsonb, jsonb, timestamptz) TO app_owner;
ALTER FUNCTION mdm_api.project_payload_enriched(uuid, text, jsonb, jsonb, timestamptz) OWNER TO app_owner;
-- The enriched projection delegates to the frozen, IMMUTABLE allowlist projector; the
-- app_owner-owned SECURITY DEFINER function needs EXECUTE on it.
GRANT EXECUTE ON FUNCTION mdm_api.project_payload(jsonb, jsonb) TO app_owner;

-- ---------------------------------------------------------------------------
-- 4. build_delivery_snapshot_v2 — same contract as build_delivery_snapshot,
--    enriched projection (links resolve to {id, display}, hierarchy adds path).
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.build_delivery_snapshot_v2(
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
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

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

  SELECT part_size INTO v_part_size FROM mdm_delivery.delivery_config LIMIT 1;
  v_part_size := coalesce(v_part_size, 1000);

  SELECT * INTO v_proj FROM mdm_delivery.delivery_projection
   WHERE tenant_id = p_tenant_id AND subscription_id = p_subscription_id
   ORDER BY revision DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription has no projection revision' USING ERRCODE = '22023';
  END IF;
  IF v_proj.field_allowlist IS NULL THEN
    RAISE EXCEPTION 'projection revision is not safe (null allowlist)' USING ERRCODE = '55000';
  END IF;

  v_hash := mdm_api.idem_hash('build-delivery-snapshot-v2', jsonb_build_object(
      'consumerId', p_consumer_id, 'subscriptionId', p_subscription_id,
      'projectionId', v_proj.id, 'projectionRevision', v_proj.revision,
      'contractRevision', v_proj.contract_revision, 'partSize', v_part_size));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'build-delivery-snapshot-v2', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-snapshot', p_subscription_id), 0));

  v_snapshot := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_snapshot(
    id, tenant_id, subscription_id, projection_id, projection_revision, contract_revision, entity_type,
    state, cut_at, media_type, created_at, created_by)
  VALUES (v_snapshot, p_tenant_id, p_subscription_id, v_proj.id, v_proj.revision, v_proj.contract_revision, v_sub.entity_type,
    'BUILDING', clock_timestamp(), 'application/x-ndjson', transaction_timestamp(), mdm_security.current_actor());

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
         mdm_api.project_payload_enriched(p_tenant_id, v_sub.entity_type, g.payload, v_proj.field_allowlist, g.published_at)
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
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'delivery-snapshot.built', 'delivery-subscription', p_subscription_id, NULL, NULL, 'consumer snapshot build (enriched)', transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('snapshotId', v_snapshot, 'projectionRevision', v_proj.revision, 'partSize', v_part_size));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'delivery-snapshot.built.v1', 'delivery-subscription', p_subscription_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('snapshotId', v_snapshot));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'build-delivery-snapshot-v2', v_snapshot);
  RETURN v_snapshot;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.build_delivery_snapshot_v2(uuid, text, uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.build_delivery_snapshot_v2(uuid, text, uuid, uuid, uuid, uuid, uuid) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.build_delivery_snapshot_v2(uuid, text, uuid, uuid, uuid, uuid, uuid) TO app_owner;
ALTER FUNCTION mdm_api.build_delivery_snapshot_v2(uuid, text, uuid, uuid, uuid, uuid, uuid) OWNER TO app_owner;

-- build_delivery_snapshot_v2 (SECURITY DEFINER, owned by app_owner) reads the delivery
-- registry and snapshot tables that the migration runner owns; grant the read surface.
GRANT SELECT ON mdm_delivery.delivery_consumer TO app_owner;
GRANT SELECT ON mdm_delivery.delivery_subscription TO app_owner;
GRANT SELECT ON mdm_delivery.delivery_projection TO app_owner;
GRANT SELECT ON mdm_delivery.delivery_config TO app_owner;
GRANT SELECT ON mdm_delivery.delivery_snapshot TO app_owner;
GRANT SELECT ON mdm_delivery.delivery_snapshot_item TO app_owner;
GRANT SELECT ON mdm_delivery.delivery_snapshot_part TO app_owner;
GRANT INSERT, UPDATE ON mdm_delivery.delivery_snapshot TO app_owner;
GRANT INSERT ON mdm_delivery.delivery_snapshot_item TO app_owner;
GRANT INSERT ON mdm_delivery.delivery_snapshot_part TO app_owner;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA mdm_delivery TO app_owner;
GRANT SELECT ON mdm_audit.publication_decision TO app_owner;
GRANT SELECT ON mdm_delivery.withdrawal_authorization TO app_owner;
