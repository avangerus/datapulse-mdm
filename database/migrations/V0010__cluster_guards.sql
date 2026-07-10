CREATE OR REPLACE FUNCTION mdm_api.merge_match_case(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_match_case_id uuid,
  p_target_master_entity_id uuid,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_case mdm_data.match_case%ROWTYPE;
  v_winner uuid;
  v_source uuid;
  v_membership uuid;
  v_current_master uuid;
  v_member_count bigint;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
  v_left_type text;
  v_right_type text;
  v_winner_type text;
  v_left_master uuid;
  v_right_master uuid;
  v_left_group uuid[];
  v_right_group uuid[];
  v_members uuid[];
  v_def jsonb;
  v_attr text;
  v_distinct bigint;
  v_max integer;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'merge-match-case', p_match_case_id, p_target_master_entity_id), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'match-case', p_match_case_id), 0));

  SELECT * INTO v_case
    FROM mdm_data.match_case
   WHERE tenant_id = p_tenant_id AND id = p_match_case_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'match case does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_case.status <> 'open' THEN
    RAISE EXCEPTION 'match case is already resolved' USING ERRCODE = '55000';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'source-record', v_case.left_source_record_id), 0));
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'source-record', v_case.right_source_record_id), 0));

  IF p_target_master_entity_id IS NOT NULL THEN
    SELECT id INTO v_winner FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_target_master_entity_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'target master entity does not exist' USING ERRCODE = '22023';
    END IF;
  ELSE
    SELECT master_entity_id INTO v_winner
      FROM mdm_data.entity_membership
     WHERE tenant_id = p_tenant_id AND source_record_id = v_case.left_source_record_id AND removed_at IS NULL;
    IF NOT FOUND THEN
      SELECT master_entity_id INTO v_winner
        FROM mdm_data.entity_membership
       WHERE tenant_id = p_tenant_id AND source_record_id = v_case.right_source_record_id AND removed_at IS NULL;
    END IF;
    IF v_winner IS NULL THEN
      v_winner := gen_random_uuid();
      INSERT INTO mdm_data.master_entity(id, tenant_id, entity_type, created_at)
      VALUES (v_winner, p_tenant_id, v_case.entity_type, transaction_timestamp());
    END IF;
  END IF;

  SELECT canonical_entity_type INTO v_left_type FROM mdm_data.source_record WHERE tenant_id = p_tenant_id AND id = v_case.left_source_record_id;
  SELECT canonical_entity_type INTO v_right_type FROM mdm_data.source_record WHERE tenant_id = p_tenant_id AND id = v_case.right_source_record_id;
  SELECT entity_type INTO v_winner_type FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = v_winner;
  IF v_left_type <> v_right_type OR v_left_type <> v_case.entity_type OR v_left_type <> v_winner_type THEN
    RAISE EXCEPTION 'merge blocked: entity type mismatch between records, case and target' USING ERRCODE = '55000';
  END IF;

  SELECT master_entity_id INTO v_left_master
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND source_record_id = v_case.left_source_record_id AND removed_at IS NULL;
  SELECT master_entity_id INTO v_right_master
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND source_record_id = v_case.right_source_record_id AND removed_at IS NULL;

  SELECT coalesce(array_agg(source_record_id), ARRAY[]::uuid[]) INTO v_left_group
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND removed_at IS NULL AND v_left_master IS NOT NULL AND master_entity_id = v_left_master;
  IF coalesce(array_length(v_left_group, 1), 0) = 0 THEN
    v_left_group := ARRAY[v_case.left_source_record_id];
  END IF;
  SELECT coalesce(array_agg(source_record_id), ARRAY[]::uuid[]) INTO v_right_group
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND removed_at IS NULL AND v_right_master IS NOT NULL AND master_entity_id = v_right_master;
  IF coalesce(array_length(v_right_group, 1), 0) = 0 THEN
    v_right_group := ARRAY[v_case.right_source_record_id];
  END IF;

  IF v_left_master IS NULL OR v_left_master IS DISTINCT FROM v_right_master THEN
    IF EXISTS (
      SELECT 1 FROM mdm_data.cannot_link cl
       WHERE cl.tenant_id = p_tenant_id
         AND ((cl.left_source_record_id = ANY (v_left_group) AND cl.right_source_record_id = ANY (v_right_group))
           OR (cl.left_source_record_id = ANY (v_right_group) AND cl.right_source_record_id = ANY (v_left_group)))
    ) THEN
      RAISE EXCEPTION 'merge blocked: cannot-link exists across the two clusters' USING ERRCODE = '55000';
    END IF;
  END IF;

  v_members := v_left_group || v_right_group;

  SELECT definition INTO v_def
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = v_case.entity_type
   ORDER BY version DESC
   LIMIT 1;

  IF v_def IS NOT NULL THEN
    FOR v_attr IN
      SELECT block->>0 FROM jsonb_array_elements(v_def->'matching'->'blockingKeys') block
       WHERE jsonb_array_length(block) = 1
    LOOP
      WITH latest AS (
        SELECT DISTINCT ON (source_record_id) normalized_payload
          FROM mdm_data.source_record_version
         WHERE tenant_id = p_tenant_id AND source_record_id = ANY (v_members)
         ORDER BY source_record_id, version DESC
      )
      SELECT count(DISTINCT normalized_payload -> v_attr)
        FILTER (WHERE normalized_payload ? v_attr AND jsonb_typeof(normalized_payload -> v_attr) <> 'null')
        INTO v_distinct
        FROM latest;
      IF v_distinct > 1 THEN
        RAISE EXCEPTION 'merge blocked: conflicting values for unique attribute %', v_attr USING ERRCODE = '55000';
      END IF;
    END LOOP;

    -- guard: maxClusterSize
    v_max := coalesce((v_def->'matching'->>'maxClusterSize')::integer, 25);
    IF (SELECT count(DISTINCT member) FROM unnest(v_members) AS member) > v_max THEN
      RAISE EXCEPTION 'merge blocked: cluster size exceeds max %', v_max USING ERRCODE = '55000';
    END IF;
  END IF;

  FOR v_source IN SELECT unnest(ARRAY[v_case.left_source_record_id, v_case.right_source_record_id])
  LOOP
    SELECT master_entity_id, id INTO v_current_master, v_membership
      FROM mdm_data.entity_membership
     WHERE tenant_id = p_tenant_id AND source_record_id = v_source AND removed_at IS NULL;
    IF FOUND AND v_current_master <> v_winner THEN
      UPDATE mdm_data.entity_membership
         SET removed_at = transaction_timestamp(), removed_by = p_actor_id, removal_reason = p_reason
       WHERE tenant_id = p_tenant_id AND id = v_membership;
      INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
      VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'entity.membership-removed', 'entity-membership', v_membership, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
              jsonb_build_object('sourceRecordId', v_source, 'previousMasterEntityId', v_current_master));
      INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
      VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-removed.v1', v_case.entity_type, v_current_master, 1, transaction_timestamp(), p_correlation_id, p_request_id,
              jsonb_build_object('sourceRecordId', v_source, 'membershipId', v_membership));
    END IF;
    IF v_current_master IS NULL OR v_current_master <> v_winner THEN
      v_membership := gen_random_uuid();
      INSERT INTO mdm_data.entity_membership(id, tenant_id, master_entity_id, source_record_id, membership_type, match_decision_id, added_at, added_by)
      VALUES (v_membership, p_tenant_id, v_winner, v_source, 'manual', p_match_case_id, transaction_timestamp(), p_actor_id);
      INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
      VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'entity.membership-added', 'entity-membership', v_membership, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
              jsonb_build_object('sourceRecordId', v_source, 'masterEntityId', v_winner));
      INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
      VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-added.v1', v_case.entity_type, v_winner, 1, transaction_timestamp(), p_correlation_id, p_request_id,
              jsonb_build_object('sourceRecordId', v_source, 'membershipId', v_membership));
    END IF;
    v_current_master := NULL;
    v_membership := NULL;
  END LOOP;

  UPDATE mdm_data.match_case
     SET status = 'merged', resolved_at = transaction_timestamp(), resolved_by = p_actor_id, resolution_reason = p_reason
   WHERE tenant_id = p_tenant_id AND id = p_match_case_id;

  SELECT count(*) INTO v_member_count
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_winner AND removed_at IS NULL;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'match-case.merged', 'match-case', p_match_case_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('winnerMasterEntityId', v_winner, 'memberCount', v_member_count));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'match-case.resolved.v1', 'match-case', p_match_case_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('resolution', 'merged', 'winnerMasterEntityId', v_winner));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'merge-match-case', v_winner, transaction_timestamp());
  RETURN v_winner;
END
$function$;

CREATE OR REPLACE FUNCTION mdm_api.publish_golden_record(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_base_version bigint,
  p_lifecycle_state text,
  p_reason text
)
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
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-golden-record', p_master_entity_id, p_base_version), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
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

  INSERT INTO mdm_data.attribute_provenance(id, tenant_id, golden_record_version_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at)
  SELECT gen_random_uuid(), tenant_id, v_id, attribute_path, selected_value, source_record_version_id, selection_rule_id, function_version, confidence, manual_override, selected_at
    FROM mdm_data.attribute_provenance
   WHERE tenant_id = p_tenant_id AND golden_record_version_id = v_base.id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'golden-record.published', 'master-entity', p_master_entity_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', v_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'golden-record.published.v1', 'master-entity', p_master_entity_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', v_id, 'lifecycleState', coalesce(p_lifecycle_state, v_base.lifecycle_state)));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'publish-golden-record', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE OR REPLACE FUNCTION mdm_api.unmerge_entity(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_source_record_ids uuid[],
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_new_master uuid;
  v_entity_type text;
  v_source uuid;
  v_source_type text;
  v_membership uuid;
  v_moved integer := 0;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_source_record_ids IS NULL OR array_length(p_source_record_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'at least one source record is required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'unmerge-entity', p_master_entity_id, array_to_string(p_source_record_ids, ',')), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'golden', p_master_entity_id), 0));

  SELECT entity_type INTO v_entity_type
    FROM mdm_data.master_entity
   WHERE tenant_id = p_tenant_id AND id = p_master_entity_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
  END IF;

  FOREACH v_source IN ARRAY p_source_record_ids
  LOOP
    SELECT canonical_entity_type INTO v_source_type
      FROM mdm_data.source_record
     WHERE tenant_id = p_tenant_id AND id = v_source;
    IF NOT FOUND OR v_source_type <> v_entity_type THEN
      RAISE EXCEPTION 'unmerge blocked: source record % does not match the master entity type', v_source USING ERRCODE = '55000';
    END IF;
  END LOOP;

  v_new_master := gen_random_uuid();
  INSERT INTO mdm_data.master_entity(id, tenant_id, entity_type, created_at)
  VALUES (v_new_master, p_tenant_id, v_entity_type, transaction_timestamp());

  FOREACH v_source IN ARRAY p_source_record_ids
  LOOP
    SELECT id INTO v_membership
      FROM mdm_data.entity_membership
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND source_record_id = v_source AND removed_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'source record % is not an active member of the master entity', v_source USING ERRCODE = '22023';
    END IF;
    UPDATE mdm_data.entity_membership
       SET removed_at = transaction_timestamp(), removed_by = p_actor_id, removal_reason = p_reason
     WHERE tenant_id = p_tenant_id AND id = v_membership;
    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-removed.v1', v_entity_type, p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('sourceRecordId', v_source, 'membershipId', v_membership));
    v_membership := gen_random_uuid();
    INSERT INTO mdm_data.entity_membership(id, tenant_id, master_entity_id, source_record_id, membership_type, match_decision_id, added_at, added_by)
    VALUES (v_membership, p_tenant_id, v_new_master, v_source, 'manual', p_request_id, transaction_timestamp(), p_actor_id);
    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-added.v1', v_entity_type, v_new_master, 1, transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('sourceRecordId', v_source, 'membershipId', v_membership));
    v_moved := v_moved + 1;
  END LOOP;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'entity.unmerged', 'master-entity', p_master_entity_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('newMasterEntityId', v_new_master, 'movedSourceRecords', v_moved));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'unmerge-entity', v_new_master, transaction_timestamp());
  RETURN v_new_master;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.merge_match_case(uuid, text, uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.merge_match_case(uuid, text, uuid, uuid, uuid, uuid, uuid, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.publish_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.publish_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.unmerge_entity(uuid, text, uuid, uuid, uuid, uuid, uuid[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.unmerge_entity(uuid, text, uuid, uuid, uuid, uuid, uuid[], text) TO app_runtime;
