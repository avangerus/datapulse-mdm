-- =====================================================================
-- V0016 (audit-7): append-only over V0015.
--
-- C1  attribute_provenance carries the exact immutable override_id (FK + CHECK),
--     and every provenance-inserting function persists / copies it.
-- C2  manual-override authorship is bound BY IMMUTABLE ID, never by "active now".
-- C3  append-only golden-version AUTHOR SET (mdm_audit.golden_version_author) is the
--     SoD authority; every function that CREATES a golden version records the full set.
-- C4  SoD in record_lifecycle_approval + transition_lifecycle forbids EVERY author-set
--     member (fail-closed when the base version has no recorded author set).
-- C5  fail-closed blocking quality: a 4-arg evaluator covers all 5 rule kinds and a
--     closed publish registry rejects any unsupported blocking kind (defense in depth).
-- C6  idempotency canonical-hash pattern preserved verbatim (business args unchanged).
--
-- Trust boundary preserved: every mutation function keeps
--   PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
-- and never self-sets the actor/tenant GUCs. DROP FUNCTION is not used — every
-- superseded function is re-created with an IDENTICAL signature via CREATE OR REPLACE.
-- The new tenant-scoped table is placed LAST (mirroring V0015).
-- =====================================================================

-- =====================================================================
-- C1. attribute_provenance carries the immutable override_id.
-- =====================================================================
ALTER TABLE mdm_data.attribute_provenance ADD COLUMN override_id uuid;
ALTER TABLE mdm_data.attribute_provenance
  ADD CONSTRAINT attribute_provenance_override_fk
  FOREIGN KEY (tenant_id, override_id) REFERENCES mdm_data.manual_override (tenant_id, id);
ALTER TABLE mdm_data.attribute_provenance
  ADD CONSTRAINT attribute_provenance_override_presence
  CHECK ((manual_override = false AND override_id IS NULL)
      OR (manual_override = true AND override_id IS NOT NULL)) NOT VALID;

-- =====================================================================
-- C5 (helper A). Payload-local blocking-quality evaluator (3-arg, backward-compat).
-- Now covers required / pattern / requiredTogether across BOTH the singular
-- `attribute` and every element of `attributes[]`. Cluster-aware kinds
-- (uniqueInCluster / membershipTypeConsistent) are not visible to this overload;
-- callers with a master entity id must use the 4-arg overload below.
-- Fail-closed: no published model raises 22023.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.evaluate_blocking_quality(p_tenant_id uuid, p_entity_type text, p_payload jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_definition jsonb;
  v_rule jsonb;
  v_attr text;
  v_val text;
  v_kind text;
  v_present integer;
  v_absent integer;
BEGIN
  SELECT definition INTO v_definition
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = p_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_definition IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', p_entity_type USING ERRCODE = '22023';
  END IF;
  FOR v_rule IN SELECT jsonb_array_elements(coalesce(v_definition->'quality', '[]'::jsonb))
  LOOP
    IF coalesce(v_rule->>'severity', '') NOT IN ('error', 'critical') THEN
      CONTINUE;
    END IF;
    v_kind := v_rule->>'kind';
    IF v_kind = 'required' THEN
      FOR v_attr IN
        SELECT a FROM (
          SELECT v_rule->>'attribute' AS a
          UNION ALL
          SELECT jsonb_array_elements_text(coalesce(v_rule->'attributes', '[]'::jsonb))
        ) s WHERE a IS NOT NULL
      LOOP
        v_val := p_payload->>v_attr;
        IF v_val IS NULL OR btrim(v_val) = '' THEN
          RETURN true;
        END IF;
      END LOOP;
    ELSIF v_kind = 'pattern' THEN
      FOR v_attr IN
        SELECT a FROM (
          SELECT v_rule->>'attribute' AS a
          UNION ALL
          SELECT jsonb_array_elements_text(coalesce(v_rule->'attributes', '[]'::jsonb))
        ) s WHERE a IS NOT NULL
      LOOP
        v_val := p_payload->>v_attr;
        IF v_val IS NOT NULL AND v_val !~ (v_rule->>'pattern') THEN
          RETURN true;
        END IF;
      END LOOP;
    ELSIF v_kind = 'requiredTogether' THEN
      SELECT
        count(*) FILTER (WHERE p_payload->>a IS NOT NULL AND btrim(p_payload->>a) <> ''),
        count(*) FILTER (WHERE p_payload->>a IS NULL OR btrim(p_payload->>a) = '')
        INTO v_present, v_absent
        FROM jsonb_array_elements_text(coalesce(v_rule->'attributes', '[]'::jsonb)) a;
      IF v_present > 0 AND v_absent > 0 THEN
        RETURN true;
      END IF;
    END IF;
  END LOOP;
  RETURN false;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.evaluate_blocking_quality(uuid, text, jsonb) FROM PUBLIC;

-- =====================================================================
-- C5 (helper B). Cluster-aware blocking-quality evaluator (4-arg). Mechanically
-- evaluates ALL FIVE kinds against the current golden payload and the entity's
-- ACTIVE cluster. Returns TRUE if any blocking (severity error/critical) rule is
-- violated. Fail-closed: no published model raises 22023.
-- =====================================================================
CREATE FUNCTION mdm_api.evaluate_blocking_quality(p_tenant_id uuid, p_entity_type text, p_master_entity_id uuid, p_payload jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_definition jsonb;
  v_rule jsonb;
  v_attr text;
  v_val text;
  v_kind text;
  v_present integer;
  v_absent integer;
  v_distinct bigint;
  v_types bigint;
BEGIN
  SELECT definition INTO v_definition
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = p_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_definition IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', p_entity_type USING ERRCODE = '22023';
  END IF;
  FOR v_rule IN SELECT jsonb_array_elements(coalesce(v_definition->'quality', '[]'::jsonb))
  LOOP
    IF coalesce(v_rule->>'severity', '') NOT IN ('error', 'critical') THEN
      CONTINUE;
    END IF;
    v_kind := v_rule->>'kind';
    IF v_kind = 'required' THEN
      FOR v_attr IN
        SELECT a FROM (
          SELECT v_rule->>'attribute' AS a
          UNION ALL
          SELECT jsonb_array_elements_text(coalesce(v_rule->'attributes', '[]'::jsonb))
        ) s WHERE a IS NOT NULL
      LOOP
        v_val := p_payload->>v_attr;
        IF v_val IS NULL OR btrim(v_val) = '' THEN
          RETURN true;
        END IF;
      END LOOP;
    ELSIF v_kind = 'pattern' THEN
      FOR v_attr IN
        SELECT a FROM (
          SELECT v_rule->>'attribute' AS a
          UNION ALL
          SELECT jsonb_array_elements_text(coalesce(v_rule->'attributes', '[]'::jsonb))
        ) s WHERE a IS NOT NULL
      LOOP
        v_val := p_payload->>v_attr;
        IF v_val IS NOT NULL AND v_val !~ (v_rule->>'pattern') THEN
          RETURN true;
        END IF;
      END LOOP;
    ELSIF v_kind = 'requiredTogether' THEN
      SELECT
        count(*) FILTER (WHERE p_payload->>a IS NOT NULL AND btrim(p_payload->>a) <> ''),
        count(*) FILTER (WHERE p_payload->>a IS NULL OR btrim(p_payload->>a) = '')
        INTO v_present, v_absent
        FROM jsonb_array_elements_text(coalesce(v_rule->'attributes', '[]'::jsonb)) a;
      IF v_present > 0 AND v_absent > 0 THEN
        RETURN true;
      END IF;
    ELSIF v_kind = 'uniqueInCluster' THEN
      v_attr := v_rule->>'attribute';
      IF v_attr IS NOT NULL THEN
        WITH latest AS (
          SELECT DISTINCT ON (srv.source_record_id) srv.normalized_payload
            FROM mdm_data.entity_membership em
            JOIN mdm_data.source_record_version srv
              ON srv.tenant_id = em.tenant_id AND srv.source_record_id = em.source_record_id
           WHERE em.tenant_id = p_tenant_id AND em.master_entity_id = p_master_entity_id AND em.removed_at IS NULL
           ORDER BY srv.source_record_id, srv.version DESC
        )
        SELECT count(DISTINCT normalized_payload -> v_attr)
          FILTER (WHERE normalized_payload ? v_attr AND jsonb_typeof(normalized_payload -> v_attr) <> 'null')
          INTO v_distinct
          FROM latest;
        IF v_distinct > 1 THEN
          RETURN true;
        END IF;
      END IF;
    ELSIF v_kind = 'membershipTypeConsistent' THEN
      SELECT count(DISTINCT sr.canonical_entity_type) INTO v_types
        FROM mdm_data.entity_membership em
        JOIN mdm_data.source_record sr
          ON sr.tenant_id = em.tenant_id AND sr.id = em.source_record_id
       WHERE em.tenant_id = p_tenant_id AND em.master_entity_id = p_master_entity_id AND em.removed_at IS NULL;
      IF v_types > 1 THEN
        RETURN true;
      END IF;
    END IF;
  END LOOP;
  RETURN false;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.evaluate_blocking_quality(uuid, text, uuid, jsonb) FROM PUBLIC;

-- =====================================================================
-- C5. publish_model_version — closed blocking-quality registry (in addition to the
-- existing closed lifecycle-guard registry). A blocking quality rule of an unknown
-- kind permanently blocks publish (fail-closed against future kinds the DB cannot
-- mechanically evaluate).
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.publish_model_version(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_model_id text, p_base_version bigint, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_definition jsonb;
  v_checksum text;
  v_latest bigint;
  v_request_hash text;
  v_transition jsonb;
  v_policy text;
  v_guard text;
  v_rule jsonb;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_request_hash := mdm_api.idem_hash('publish-model-version', jsonb_build_object(
      'modelId', p_model_id, 'baseVersion', p_base_version, 'reason', p_reason));

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'publish-model-version', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'model', p_model_id), 0));
  SELECT max(version) INTO v_latest
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND model_id = p_model_id;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION 'model % does not exist', p_model_id USING ERRCODE = '22023';
  END IF;
  IF v_latest <> p_base_version THEN
    RAISE EXCEPTION 'model % base version % is stale, latest is %', p_model_id, p_base_version, v_latest USING ERRCODE = '40001';
  END IF;

  SELECT definition, checksum INTO v_definition, v_checksum
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND model_id = p_model_id AND version = p_base_version;

  -- Fail-closed: a lifecycle that declares at least one transition must also
  -- declare at least one approval policy (each transition is checked against
  -- its specific declared policy just below).
  IF jsonb_array_length(coalesce(v_definition->'lifecycle'->'transitions', '[]'::jsonb)) > 0
     AND (v_definition->'approvalPolicies' IS NULL OR jsonb_typeof(v_definition->'approvalPolicies') <> 'object'
          OR (SELECT count(*) FROM jsonb_object_keys(v_definition->'approvalPolicies')) = 0) THEN
    RAISE EXCEPTION 'model % declares lifecycle transitions but no approval policies', p_model_id USING ERRCODE = '22023';
  END IF;

  -- Every lifecycle transition must reference a declared approval policy and may only
  -- declare guards from the closed registry (an unknown/typo'd guard blocks publish).
  FOR v_transition IN SELECT jsonb_array_elements(coalesce(v_definition->'lifecycle'->'transitions', '[]'::jsonb))
  LOOP
    v_policy := v_transition->>'approvalPolicy';
    IF v_policy IS NULL OR NOT (v_definition->'approvalPolicies' ? v_policy) THEN
      RAISE EXCEPTION 'transition % references undeclared approval policy %', v_transition->>'event', coalesce(v_policy, '(null)') USING ERRCODE = '22023';
    END IF;
    FOR v_guard IN SELECT jsonb_array_elements_text(coalesce(v_transition->'guards', '[]'::jsonb))
    LOOP
      IF v_guard NOT IN ('noCriticalIssues', 'qualityPassed', 'validationPassed', 'reasonRequired') THEN
        RAISE EXCEPTION 'transition % declares unknown lifecycle guard %', v_transition->>'event', v_guard USING ERRCODE = '22023';
      END IF;
    END LOOP;
  END LOOP;

  -- C5: closed blocking-quality registry. A blocking rule (severity error/critical)
  -- may only declare a kind the DB can mechanically evaluate; an unsupported kind
  -- would silently fail open, so it blocks publish.
  FOR v_rule IN SELECT jsonb_array_elements(coalesce(v_definition->'quality', '[]'::jsonb))
  LOOP
    IF coalesce(v_rule->>'severity', '') IN ('error', 'critical')
       AND coalesce(v_rule->>'kind', '') NOT IN ('required', 'pattern', 'requiredTogether', 'uniqueInCluster', 'membershipTypeConsistent') THEN
      RAISE EXCEPTION 'model % declares a blocking quality rule of unsupported kind %', p_model_id, coalesce(v_rule->>'kind', '(null)') USING ERRCODE = '22023';
    END IF;
  END LOOP;

  v_version := v_latest + 1;
  v_id := gen_random_uuid();
  INSERT INTO mdm_control.model_version(id, tenant_id, model_id, version, definition, checksum, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_model_id, v_version, v_definition, v_checksum, 'published', transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'model.published', 'model', v_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('modelId', p_model_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'model.published.v1', 'model', v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('modelId', p_model_id, 'version', v_version));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'publish-model-version', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- C1/C2/C3. calculate_golden_record / 12-arg. Provenance carries override_id;
-- override authorship bound BY IMMUTABLE ID; full author set recorded.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.calculate_golden_record(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_schema_version bigint, p_payload jsonb, p_quality_score numeric, p_lifecycle_state text, p_provenance jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_previous_quality numeric;
  v_entry jsonb;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_payload) <> 'object' OR jsonb_typeof(p_provenance) <> 'array' OR jsonb_array_length(p_provenance) = 0 THEN
    RAISE EXCEPTION 'payload object and non-empty provenance array are required' USING ERRCODE = '22023';
  END IF;
  IF p_quality_score IS NULL OR p_quality_score < 0 OR p_quality_score > 1 THEN
    RAISE EXCEPTION 'quality score must be between zero and one' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_request_hash := mdm_api.idem_hash('calculate-golden-record', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'schemaVersion', p_schema_version, 'payload', p_payload,
      'qualityScore', p_quality_score, 'lifecycleState', p_lifecycle_state, 'provenance', p_provenance, 'reason', p_reason));

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'calculate-golden-record', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id;
  SELECT quality_score INTO v_previous_quality
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = v_version - 1;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, lifecycle_state)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_version, p_schema_version, p_payload, p_quality_score, 'calculated', transaction_timestamp(), p_lifecycle_state);

  FOR v_entry IN SELECT jsonb_array_elements(p_provenance)
  LOOP
    IF v_entry->>'attributePath' IS NULL OR v_entry->>'sourceRecordVersionId' IS NULL OR v_entry->>'selectionRuleId' IS NULL THEN
      RAISE EXCEPTION 'provenance entries require attributePath, sourceRecordVersionId and selectionRuleId' USING ERRCODE = '22023';
    END IF;
    -- C1: a manual-override provenance entry must carry its immutable override_id.
    IF coalesce((v_entry->>'manualOverride')::boolean, false) IS TRUE AND (v_entry->>'overrideId') IS NULL THEN
      RAISE EXCEPTION 'manual-override provenance entry requires overrideId' USING ERRCODE = '22023';
    END IF;
    INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, override_id, selected_at)
    VALUES (
      gen_random_uuid(),
      p_tenant_id,
      v_id,
      v_entry->>'attributePath',
      coalesce(v_entry->'selectedValue', 'null'::jsonb),
      (v_entry->>'sourceRecordVersionId')::uuid,
      v_entry->>'selectionRuleId',
      v_entry->>'functionVersion',
      coalesce((v_entry->>'confidence')::numeric, 0),
      coalesce((v_entry->>'manualOverride')::boolean, false),
      CASE WHEN coalesce((v_entry->>'manualOverride')::boolean, false) THEN (v_entry->>'overrideId')::uuid ELSE NULL END,
      transaction_timestamp()
    );
  END LOOP;

  -- C2: record immutable manual-override authorship BY ID from the provenance just
  -- inserted (no superseded_at filter). The manual_override row always exists via the
  -- provenance FK, so the author resolves regardless of active/released/expired state.
  INSERT INTO mdm_audit.golden_version_override_author(tenant_id, golden_record_version_id, override_id, author)
  SELECT DISTINCT p_tenant_id, v_id, ap.override_id, mo.locked_by
    FROM mdm_data.attribute_provenance ap
    JOIN mdm_data.manual_override mo ON mo.tenant_id = ap.tenant_id AND mo.id = ap.override_id
   WHERE ap.tenant_id = p_tenant_id AND ap.golden_record_version_id = v_id AND ap.override_id IS NOT NULL
  ON CONFLICT (tenant_id, golden_record_version_id, override_id) DO NOTHING;

  -- C3: record the FULL author set for this version. Source authors are the ingesters
  -- of every contributing source version; an unknown (NULL) author is fail-closed.
  IF EXISTS (
    SELECT 1 FROM mdm_data.attribute_provenance ap
      JOIN mdm_data.source_record_version srv ON srv.tenant_id = ap.tenant_id AND srv.id = ap.source_record_version_id
     WHERE ap.tenant_id = p_tenant_id AND ap.golden_record_version_id = v_id AND srv.ingested_by IS NULL
  ) THEN
    RAISE EXCEPTION 'cannot record author set: a contributing source version has no recorded author' USING ERRCODE = '42501';
  END IF;
  INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
  SELECT DISTINCT p_tenant_id, v_id, srv.ingested_by, 'source'
    FROM mdm_data.attribute_provenance ap
    JOIN mdm_data.source_record_version srv ON srv.tenant_id = ap.tenant_id AND srv.id = ap.source_record_version_id
   WHERE ap.tenant_id = p_tenant_id AND ap.golden_record_version_id = v_id
  ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;
  INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
  SELECT DISTINCT p_tenant_id, v_id, mo.locked_by, 'override'
    FROM mdm_data.attribute_provenance ap
    JOIN mdm_data.manual_override mo ON mo.tenant_id = ap.tenant_id AND mo.id = ap.override_id
   WHERE ap.tenant_id = p_tenant_id AND ap.golden_record_version_id = v_id AND ap.override_id IS NOT NULL
  ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'golden-record.calculated', 'master-entity', p_master_entity_id, v_version - 1, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'qualityScore', p_quality_score));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.calculated.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'qualityScore', p_quality_score));

  IF v_previous_quality IS NOT NULL AND v_previous_quality <> p_quality_score THEN
    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.quality-changed.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('previousQualityScore', v_previous_quality, 'qualityScore', p_quality_score));
  END IF;

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'calculate-golden-record', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- C1/C3. publish_golden_record — carry override_id forward in the copied provenance
-- and copy the full author set of the base version forward.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.publish_golden_record(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_base_version bigint, p_lifecycle_state text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_version bigint;
  v_latest bigint;
  v_base mdm_data.golden_record_version%ROWTYPE;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_request_hash := mdm_api.idem_hash('publish-golden-record', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'baseVersion', p_base_version, 'lifecycleState', p_lifecycle_state, 'reason', p_reason));

  v_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'publish-golden-record', v_request_hash);
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  IF EXISTS (
    SELECT 1 FROM mdm_data.validation_issue
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
       AND status IN ('open', 'acknowledged') AND severity IN ('error', 'critical')
  ) THEN
    RAISE EXCEPTION 'publication blocked: open blocking validation issues exist' USING ERRCODE = '55000';
  END IF;

  SELECT max(version) INTO v_latest
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION 'no golden record to publish' USING ERRCODE = '22023';
  END IF;
  IF v_latest <> p_base_version THEN
    RAISE EXCEPTION 'golden record base version % is stale, latest is %', p_base_version, v_latest USING ERRCODE = '40001';
  END IF;

  SELECT * INTO v_base
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version;
  IF v_base.status = 'published' THEN
    RAISE EXCEPTION 'version % is already published', p_base_version USING ERRCODE = '22023';
  END IF;

  v_version := v_latest + 1;
  v_id := gen_random_uuid();
  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, published_at, lifecycle_state)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_version, v_base.schema_version, v_base.payload, v_base.quality_score, 'published', transaction_timestamp(), transaction_timestamp(), coalesce(p_lifecycle_state, v_base.lifecycle_state));

  -- C1: copy provenance forward INCLUDING the immutable override_id binding.
  INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, override_id, selected_at)
  SELECT gen_random_uuid(), tenant_id, v_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, override_id, selected_at
    FROM mdm_data.attribute_provenance
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id;

  -- C3: copy the full author set of the base version forward.
  INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
  SELECT p_tenant_id, v_id, author, author_kind
    FROM mdm_audit.golden_version_author
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id
  ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'golden-record.published', 'master-entity', p_master_entity_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', v_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.published.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'lifecycleState', coalesce(p_lifecycle_state, v_base.lifecycle_state)));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'publish-golden-record', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- C1/C2/C3. publish_change_request / 11-arg. Provenance carries override_id;
-- override authorship bound BY ID from the new provenance (union with the
-- copied-from-base binding); full author set recorded (requester + sources + overrides).
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.publish_change_request(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_change_request_id uuid, p_final_payload jsonb, p_provenance jsonb, p_quality_score numeric, p_lifecycle_state text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_request mdm_data.change_request%ROWTYPE;
  v_latest bigint;
  v_version bigint;
  v_golden uuid;
  v_entry jsonb;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_final_payload) <> 'object' OR jsonb_typeof(p_provenance) <> 'array' OR jsonb_array_length(p_provenance) = 0 THEN
    RAISE EXCEPTION 'payload object and non-empty provenance array are required' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_request_hash := mdm_api.idem_hash('publish-change-request', jsonb_build_object(
      'changeRequestId', p_change_request_id, 'finalPayload', p_final_payload, 'provenance', p_provenance,
      'qualityScore', p_quality_score, 'lifecycleState', p_lifecycle_state, 'reason', p_reason));

  v_existing_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'publish-change-request', v_request_hash);
  IF v_existing_id IS NOT NULL THEN
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'change-request', p_change_request_id), 0));

  SELECT * INTO v_request
    FROM mdm_data.change_request
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'change request does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_request.status <> 'approved' THEN
    RAISE EXCEPTION 'only approved change requests can be published' USING ERRCODE = '55000';
  END IF;
  IF v_request.requested_by = p_actor_id THEN
    RAISE EXCEPTION 'self-publication is forbidden' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', v_request.master_entity_id), 0));

  SELECT max(version) INTO v_latest
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_request.master_entity_id;
  IF v_latest IS NULL OR v_latest <> v_request.base_version THEN
    RAISE EXCEPTION 'golden record moved from base version %, latest is %', v_request.base_version, v_latest USING ERRCODE = '40001';
  END IF;

  v_version := v_latest + 1;
  v_golden := gen_random_uuid();
  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, published_at, lifecycle_state)
  SELECT v_golden, p_tenant_id, v_request.master_entity_id, v_version, base.schema_version, p_final_payload, coalesce(p_quality_score, base.quality_score), 'published', transaction_timestamp(), transaction_timestamp(), coalesce(p_lifecycle_state, base.lifecycle_state)
    FROM mdm_data.golden_record_version base
   WHERE base.tenant_id = p_tenant_id AND base.master_entity_id = v_request.master_entity_id AND base.version = v_request.base_version;

  FOR v_entry IN SELECT jsonb_array_elements(p_provenance)
  LOOP
    -- C1: a manual-override provenance entry must carry its immutable override_id.
    IF coalesce((v_entry->>'manualOverride')::boolean, false) IS TRUE AND (v_entry->>'overrideId') IS NULL THEN
      RAISE EXCEPTION 'manual-override provenance entry requires overrideId' USING ERRCODE = '22023';
    END IF;
    INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, override_id, selected_at)
    VALUES (
      gen_random_uuid(),
      p_tenant_id,
      v_golden,
      v_entry->>'attributePath',
      coalesce(v_entry->'selectedValue', 'null'::jsonb),
      (v_entry->>'sourceRecordVersionId')::uuid,
      v_entry->>'selectionRuleId',
      v_entry->>'functionVersion',
      coalesce((v_entry->>'confidence')::numeric, 0),
      coalesce((v_entry->>'manualOverride')::boolean, false),
      CASE WHEN coalesce((v_entry->>'manualOverride')::boolean, false) THEN (v_entry->>'overrideId')::uuid ELSE NULL END,
      transaction_timestamp()
    );
  END LOOP;

  -- C3: carry immutable manual-override authorship forward from the base version the
  -- change request superseded, so the SoD binding persists across the new version.
  INSERT INTO mdm_audit.golden_version_override_author(tenant_id, golden_record_version_id, override_id, author)
  SELECT p_tenant_id, v_golden, oa.override_id, oa.author
    FROM mdm_data.golden_record_version base
    JOIN mdm_audit.golden_version_override_author oa
      ON oa.tenant_id = p_tenant_id AND oa.golden_record_version_id = base.id
   WHERE base.tenant_id = p_tenant_id AND base.master_entity_id = v_request.master_entity_id AND base.version = v_request.base_version
  ON CONFLICT (tenant_id, golden_record_version_id, override_id) DO NOTHING;

  -- C2: also bind override authorship BY ID from THIS request's new provenance.
  INSERT INTO mdm_audit.golden_version_override_author(tenant_id, golden_record_version_id, override_id, author)
  SELECT DISTINCT p_tenant_id, v_golden, ap.override_id, mo.locked_by
    FROM mdm_data.attribute_provenance ap
    JOIN mdm_data.manual_override mo ON mo.tenant_id = ap.tenant_id AND mo.id = ap.override_id
   WHERE ap.tenant_id = p_tenant_id AND ap.golden_record_version_id = v_golden AND ap.override_id IS NOT NULL
  ON CONFLICT (tenant_id, golden_record_version_id, override_id) DO NOTHING;

  -- C3: record the FULL author set for the new version: the requester, every source
  -- author of the new provenance (fail-closed on an unknown author) and every override
  -- author bound by id.
  INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
  VALUES (p_tenant_id, v_golden, v_request.requested_by, 'requester')
  ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;
  IF EXISTS (
    SELECT 1 FROM mdm_data.attribute_provenance ap
      JOIN mdm_data.source_record_version srv ON srv.tenant_id = ap.tenant_id AND srv.id = ap.source_record_version_id
     WHERE ap.tenant_id = p_tenant_id AND ap.golden_record_version_id = v_golden AND srv.ingested_by IS NULL
  ) THEN
    RAISE EXCEPTION 'cannot record author set: a contributing source version has no recorded author' USING ERRCODE = '42501';
  END IF;
  INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
  SELECT DISTINCT p_tenant_id, v_golden, srv.ingested_by, 'source'
    FROM mdm_data.attribute_provenance ap
    JOIN mdm_data.source_record_version srv ON srv.tenant_id = ap.tenant_id AND srv.id = ap.source_record_version_id
   WHERE ap.tenant_id = p_tenant_id AND ap.golden_record_version_id = v_golden
  ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;
  INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
  SELECT DISTINCT p_tenant_id, v_golden, mo.locked_by, 'override'
    FROM mdm_data.attribute_provenance ap
    JOIN mdm_data.manual_override mo ON mo.tenant_id = ap.tenant_id AND mo.id = ap.override_id
   WHERE ap.tenant_id = p_tenant_id AND ap.golden_record_version_id = v_golden AND ap.override_id IS NOT NULL
  ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;

  UPDATE mdm_data.change_request
     SET status = 'published', published_golden_version = v_version
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'change-request.published', 'change-request', p_change_request_id, v_request.base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('masterEntityId', v_request.master_entity_id, 'goldenRecordVersionId', v_golden));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'change-request.published.v1', 'change-request', p_change_request_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('masterEntityId', v_request.master_entity_id, 'goldenVersion', v_version));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.published.v1', 'master-entity', v_request.master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_golden, 'changeRequestId', p_change_request_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'publish-change-request', v_golden);
  RETURN v_golden;
END
$function$;

-- =====================================================================
-- C1/C3/C4/C5. transition_lifecycle — provenance carries override_id; full author
-- set copied forward; SoD quorum forbids every author-set member; validationPassed
-- uses the cluster-aware 4-arg evaluator.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.transition_lifecycle(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_event text, p_base_version bigint, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_entity_type text;
  v_definition jsonb;
  v_latest bigint;
  v_base mdm_data.golden_record_version%ROWTYPE;
  v_state text;
  v_transition jsonb;
  v_to text;
  v_policy text;
  v_guards jsonb;
  v_required_roles jsonb;
  v_min_approvals integer;
  v_initiator text;
  v_qualifying integer;
  v_version bigint;
  v_id uuid;
  v_status text;
  v_published_at timestamptz;
  v_event_type text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_hash := mdm_api.idem_hash('transition-lifecycle', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'event', p_event, 'baseVersion', p_base_version, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'transition-lifecycle', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  SELECT entity_type INTO v_entity_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  -- fail-closed: published model with a lifecycle and approvalPolicies is mandatory.
  SELECT definition INTO v_definition
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = v_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_definition IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', v_entity_type USING ERRCODE = '22023';
  END IF;
  IF v_definition->'lifecycle' IS NULL OR jsonb_typeof(v_definition->'lifecycle') <> 'object' THEN
    RAISE EXCEPTION 'model for % declares no lifecycle', v_entity_type USING ERRCODE = '22023';
  END IF;
  IF v_definition->'approvalPolicies' IS NULL OR jsonb_typeof(v_definition->'approvalPolicies') <> 'object'
     OR (SELECT count(*) FROM jsonb_object_keys(v_definition->'approvalPolicies')) = 0 THEN
    RAISE EXCEPTION 'model for % declares no approval policies', v_entity_type USING ERRCODE = '22023';
  END IF;

  SELECT max(version) INTO v_latest FROM mdm_data.golden_record_version WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION 'no golden record for entity %', p_master_entity_id USING ERRCODE = '22023';
  END IF;
  IF v_latest <> p_base_version THEN
    RAISE EXCEPTION 'golden record base version % is stale, latest is %', p_base_version, v_latest USING ERRCODE = '40001';
  END IF;
  SELECT * INTO v_base FROM mdm_data.golden_record_version WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version;
  v_state := coalesce(v_base.lifecycle_state, v_definition->'lifecycle'->>'initialState');

  -- exact transition (not merely a declared state).
  SELECT t INTO v_transition FROM jsonb_array_elements(coalesce(v_definition->'lifecycle'->'transitions', '[]'::jsonb)) t
   WHERE t->>'event' = p_event LIMIT 1;
  IF v_transition IS NULL THEN
    RAISE EXCEPTION 'event % is not a declared transition', p_event USING ERRCODE = '22023';
  END IF;
  IF v_transition->>'from' <> v_state THEN
    RAISE EXCEPTION 'event % is not permitted from lifecycle state %', p_event, v_state USING ERRCODE = '22023';
  END IF;
  v_to := v_transition->>'to';
  v_policy := v_transition->>'approvalPolicy';
  IF v_policy IS NULL OR NOT (v_definition->'approvalPolicies' ? v_policy) THEN
    RAISE EXCEPTION 'transition % references undeclared approval policy %', p_event, coalesce(v_policy, '(null)') USING ERRCODE = '22023';
  END IF;
  v_guards := coalesce(v_transition->'guards', '[]'::jsonb);

  -- quality gate: guards that require clean quality reject on open blocking issues.
  IF (v_guards @> '"noCriticalIssues"'::jsonb OR v_guards @> '"qualityPassed"'::jsonb OR v_guards @> '"validationPassed"'::jsonb)
     AND EXISTS (
       SELECT 1 FROM mdm_data.validation_issue
        WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
          AND status IN ('open', 'acknowledged') AND severity IN ('error', 'critical')
     ) THEN
    RAISE EXCEPTION 'transition blocked: open blocking validation issues exist' USING ERRCODE = '55000';
  END IF;

  -- C5: validationPassed is a live evaluation of the CURRENT golden payload AND the
  -- entity's active cluster against the published model's blocking quality rules
  -- (all five kinds), not merely a stored-flag read.
  IF v_guards @> '"validationPassed"'::jsonb AND mdm_api.evaluate_blocking_quality(p_tenant_id, v_entity_type, p_master_entity_id, v_base.payload) THEN
    RAISE EXCEPTION 'transition blocked: current golden version fails validation' USING ERRCODE = '55000';
  END IF;

  -- SoD: the base version must have a recorded initiator; unknown initiator blocks.
  SELECT o.initiated_by INTO v_initiator
    FROM mdm_audit.golden_version_origin o
   WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_base.id;
  IF v_initiator IS NULL THEN
    RAISE EXCEPTION 'transition blocked: base golden version % has no recorded initiator', p_base_version USING ERRCODE = '42501';
  END IF;

  -- C4: the base version must have a recorded author set; a missing set blocks.
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                  WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_base.id) THEN
    RAISE EXCEPTION 'cannot transition: base golden version has no recorded author set' USING ERRCODE = '42501';
  END IF;

  -- quorum: approvals whose approver is neither the executor nor the data author, whose
  -- role the policy permits, who actually holds that role in the binding, who is not an
  -- immutable manual-override author bound to the base version, and (C4) who is not a
  -- member of the base version's recorded author set.
  v_required_roles := v_definition->'approvalPolicies'->v_policy->'requiredRoles';
  v_min_approvals := coalesce((v_definition->'approvalPolicies'->v_policy->>'minApprovals')::integer, 1);
  SELECT count(*) INTO v_qualifying
    FROM mdm_data.lifecycle_approval la
   WHERE la.tenant_id = p_tenant_id AND la.master_entity_id = p_master_entity_id
     AND la.event = p_event AND la.base_version = p_base_version
     AND la.approved_by <> mdm_security.current_actor()
     AND la.approved_by <> v_initiator
     AND NOT EXISTS (SELECT 1 FROM mdm_data.manual_override mo WHERE mo.tenant_id = p_tenant_id AND mo.master_entity_id = p_master_entity_id AND mo.locked_by = la.approved_by AND mo.superseded_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_override_author b WHERE b.tenant_id = p_tenant_id AND b.golden_record_version_id = v_base.id AND b.author = la.approved_by)
     AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_base.id AND a.author = la.approved_by)
     AND (v_required_roles IS NULL OR la.approver_role IN (SELECT jsonb_array_elements_text(v_required_roles)))
     AND EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b WHERE b.tenant_id = p_tenant_id AND b.actor_id = la.approved_by AND b.role = la.approver_role);
  IF v_qualifying < v_min_approvals THEN
    RAISE EXCEPTION 'transition blocked: approval policy % requires % qualifying approval(s), found %', v_policy, v_min_approvals, v_qualifying USING ERRCODE = '42501';
  END IF;

  -- perform the transition as a new golden version carrying the data forward.
  v_version := v_latest + 1;
  v_id := gen_random_uuid();
  IF v_to = 'published' THEN
    v_status := 'published';
    v_published_at := transaction_timestamp();
    v_event_type := 'golden-record.published.v1';
  ELSE
    v_status := 'calculated';
    v_published_at := NULL;
    v_event_type := 'golden-record.calculated.v1';
  END IF;

  INSERT INTO mdm_data.golden_record_version(id, tenant_id, master_entity_id, version, schema_version, payload, quality_score, status, calculated_at, published_at, lifecycle_state)
  VALUES (v_id, p_tenant_id, p_master_entity_id, v_version, v_base.schema_version, v_base.payload, v_base.quality_score, v_status, transaction_timestamp(), v_published_at, v_to);

  -- C1: copy provenance forward INCLUDING the immutable override_id binding.
  INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, override_id, selected_at)
  SELECT gen_random_uuid(), tenant_id, v_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, override_id, selected_at
    FROM mdm_data.attribute_provenance
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id;

  -- C1: carry the immutable manual-override authorship forward so the SoD binding
  -- persists across transitions (authorship is independent of override lifecycle).
  INSERT INTO mdm_audit.golden_version_override_author(tenant_id, golden_record_version_id, override_id, author)
  SELECT p_tenant_id, v_id, override_id, author
    FROM mdm_audit.golden_version_override_author
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id;

  -- C3: copy the FULL author set forward (a lifecycle-only new version inherits the
  -- complete set of the base version).
  INSERT INTO mdm_audit.golden_version_author(tenant_id, golden_record_version_id, author, author_kind)
  SELECT p_tenant_id, v_id, author, author_kind
    FROM mdm_audit.golden_version_author
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id
  ON CONFLICT (tenant_id, golden_record_version_id, author, author_kind) DO NOTHING;

  -- C1 lineage: the TRUE data author (carried forward from the base version's origin)
  -- is the initiator of the new version; the transition EXECUTOR appears only in audit.
  INSERT INTO mdm_audit.golden_version_origin(id, tenant_id, golden_record_version_id, master_entity_id, initiated_by, initiated_via, recorded_at)
  VALUES (gen_random_uuid(), p_tenant_id, v_id, p_master_entity_id, v_initiator, 'recalculation', transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'golden-record.transitioned', 'master-entity', p_master_entity_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'event', p_event, 'fromState', v_state, 'toState', v_to));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, v_event_type, 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'lifecycleState', v_to));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'transition-lifecycle', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- C4. record_lifecycle_approval — an approver who is a member of the base version's
-- recorded author set (source / requester / override) cannot approve; fail-closed
-- when the base version has no recorded author set.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.record_lifecycle_approval(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_master_entity_id uuid, p_event text, p_base_version bigint, p_approver_role text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_existing uuid;
  v_request_hash text;
  v_entity_type text;
  v_state text;
  v_base_id uuid;
  v_definition jsonb;
  v_transition jsonb;
  v_from text;
  v_policy text;
  v_initiator text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_approver_role IS NULL OR btrim(p_approver_role) = '' THEN
    RAISE EXCEPTION 'approver role is required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_request_hash := mdm_api.idem_hash('record-lifecycle-approval', jsonb_build_object(
      'masterEntityId', p_master_entity_id, 'event', p_event, 'baseVersion', p_base_version,
      'approverRole', p_approver_role, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'record-lifecycle-approval', v_request_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'approval', p_master_entity_id, p_event, p_base_version), 0));

  SELECT entity_type INTO v_entity_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;
  SELECT id, lifecycle_state INTO v_base_id, v_state
    FROM mdm_data.golden_record_version
   WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval references a non-existent golden version %', p_base_version USING ERRCODE = '22023';
  END IF;

  SELECT definition INTO v_definition
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = v_entity_type
   ORDER BY version DESC LIMIT 1;
  IF v_definition IS NULL THEN
    RAISE EXCEPTION 'no published model for entity type %', v_entity_type USING ERRCODE = '22023';
  END IF;

  SELECT t INTO v_transition FROM jsonb_array_elements(coalesce(v_definition->'lifecycle'->'transitions', '[]'::jsonb)) t
   WHERE t->>'event' = p_event LIMIT 1;
  IF v_transition IS NULL THEN
    RAISE EXCEPTION 'event % is not a declared transition', p_event USING ERRCODE = '22023';
  END IF;
  v_from := v_transition->>'from';
  IF coalesce(v_state, v_definition->'lifecycle'->>'initialState') <> v_from THEN
    RAISE EXCEPTION 'event % is not permitted from lifecycle state %', p_event, coalesce(v_state, v_definition->'lifecycle'->>'initialState') USING ERRCODE = '22023';
  END IF;
  v_policy := v_transition->>'approvalPolicy';
  IF NOT (v_definition->'approvalPolicies' ? v_policy) THEN
    RAISE EXCEPTION 'transition % references undeclared approval policy %', p_event, coalesce(v_policy, '(null)') USING ERRCODE = '22023';
  END IF;
  IF NOT (p_approver_role IN (SELECT jsonb_array_elements_text(v_definition->'approvalPolicies'->v_policy->'requiredRoles'))) THEN
    RAISE EXCEPTION 'role % is not permitted by approval policy %', p_approver_role, v_policy USING ERRCODE = '42501';
  END IF;

  -- DB-authoritative role: the actor must actually hold the role (not just pass its name).
  IF NOT EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b
                  WHERE b.tenant_id = p_tenant_id AND b.actor_id = mdm_security.current_actor() AND b.role = p_approver_role) THEN
    RAISE EXCEPTION 'actor % does not hold role %', mdm_security.current_actor(), p_approver_role USING ERRCODE = '42501';
  END IF;

  -- SoD: fail closed if the base version has no recorded initiator.
  SELECT o.initiated_by INTO v_initiator
    FROM mdm_audit.golden_version_origin o
   WHERE o.tenant_id = p_tenant_id AND o.golden_record_version_id = v_base_id;
  IF v_initiator IS NULL THEN
    RAISE EXCEPTION 'cannot approve: base golden version % has no recorded initiator', p_base_version USING ERRCODE = '42501';
  END IF;
  -- SoD: the data author (origin initiator, or a holder of an active manual override) cannot approve.
  IF v_initiator = mdm_security.current_actor() THEN
    RAISE EXCEPTION 'the author of the change cannot approve their own transition' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_data.manual_override mo
              WHERE mo.tenant_id = p_tenant_id AND mo.master_entity_id = p_master_entity_id
                AND mo.locked_by = mdm_security.current_actor() AND mo.superseded_at IS NULL) THEN
    RAISE EXCEPTION 'a manual-override author cannot approve the transition' USING ERRCODE = '42501';
  END IF;
  -- C4: an immutable manual-override author bound to the base version's lineage cannot
  -- approve; this survives release/expiry because the binding is append-only.
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_override_author b
              WHERE b.tenant_id = p_tenant_id AND b.golden_record_version_id = v_base_id
                AND b.author = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'a manual-override author cannot approve the transition' USING ERRCODE = '42501';
  END IF;
  -- C4: fail closed if the base version has no recorded author set, and forbid EVERY
  -- author-set member (source / requester / override) from approving.
  IF NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
                  WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_base_id) THEN
    RAISE EXCEPTION 'cannot approve: base golden version has no recorded author set' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a
              WHERE a.tenant_id = p_tenant_id AND a.golden_record_version_id = v_base_id
                AND a.author = mdm_security.current_actor()) THEN
    RAISE EXCEPTION 'a contributing author of the base version cannot approve the transition' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM mdm_data.lifecycle_approval
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
       AND event = p_event AND base_version = p_base_version AND approved_by = p_actor_id
  ) THEN
    RAISE EXCEPTION 'this actor has already approved the transition' USING ERRCODE = '23505';
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.lifecycle_approval(id, tenant_id, master_entity_id, event, base_version, approved_by, approver_role, reason, approved_at)
  VALUES (v_id, p_tenant_id, p_master_entity_id, p_event, p_base_version, p_actor_id, p_approver_role, p_reason, transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'lifecycle-approval.recorded', 'master-entity', p_master_entity_id, p_base_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('event', p_event, 'approverRole', p_approver_role, 'approvalId', v_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'lifecycle-approval.recorded.v1', 'master-entity', p_master_entity_id, p_base_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('event', p_event, 'approverRole', p_approver_role, 'approvalId', v_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'record-lifecycle-approval', v_id);
  RETURN v_id;
END
$function$;

-- =====================================================================
-- C3 (tail). Append-only golden-version AUTHOR SET — the SoD authority. Placed LAST
-- (mirroring V0015's golden_version_override_author) so no later tenant-scoped column
-- declaration follows it, keeping the append-only tenant-table RLS gate's line-spanning
-- regex correctly bounded. RLS ENABLE+FORCE + tenant_isolation policy + immutable
-- reject_mutation trigger; written/read only through SECURITY DEFINER functions, so
-- there are NO direct grants to app_runtime.
-- =====================================================================
CREATE TABLE mdm_audit.golden_version_author (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  golden_record_version_id uuid NOT NULL,
  author text NOT NULL,
  author_kind text NOT NULL CHECK (author_kind IN ('source', 'requester', 'override')),
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE (tenant_id, golden_record_version_id, author, author_kind),
  FOREIGN KEY (tenant_id, golden_record_version_id) REFERENCES mdm_data.golden_record_version (tenant_id, id)
);
ALTER TABLE mdm_audit.golden_version_author ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_audit.golden_version_author FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_audit.golden_version_author USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
CREATE TRIGGER immutable_golden_version_author BEFORE UPDATE OR DELETE ON mdm_audit.golden_version_author FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();
-- Written only through SECURITY DEFINER functions; no direct grants to app_runtime.
-- Ownership (app_owner) is reassigned by the init/runtime-role provisioning layer,
-- outside the schema migration (mirrors V0015's golden_version_override_author note).
