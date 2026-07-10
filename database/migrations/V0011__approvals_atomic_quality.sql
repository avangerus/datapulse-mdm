CREATE TABLE mdm_data.lifecycle_approval (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  master_entity_id uuid NOT NULL,
  event text NOT NULL CHECK (event ~ '^[a-z][a-z0-9-]{1,62}$'),
  base_version bigint NOT NULL CHECK (base_version > 0),
  approved_by text NOT NULL CHECK (btrim(approved_by) <> ''),
  approver_role text NOT NULL CHECK (btrim(approver_role) <> ''),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  approved_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, master_entity_id, event, base_version, approved_by),
  FOREIGN KEY (tenant_id, master_entity_id) REFERENCES mdm_data.master_entity (tenant_id, id)
);

ALTER TABLE mdm_data.lifecycle_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.lifecycle_approval FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.lifecycle_approval USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
GRANT SELECT ON mdm_data.lifecycle_approval TO app_runtime;
CREATE TRIGGER immutable_lifecycle_approval BEFORE UPDATE OR DELETE ON mdm_data.lifecycle_approval FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

ALTER TABLE mdm_data.validation_issue ADD COLUMN golden_record_version_id uuid;

CREATE FUNCTION mdm_api.record_lifecycle_approval(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_event text,
  p_base_version bigint,
  p_approver_role text,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_existing_hash text;
  v_existing_result uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_approver_role IS NULL OR btrim(p_approver_role) = '' THEN
    RAISE EXCEPTION 'approver role is required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'record-lifecycle-approval', p_master_entity_id, p_event, p_base_version), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_result
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_result;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'approval', p_master_entity_id, p_event, p_base_version), 0));
  IF NOT EXISTS (SELECT 1 FROM mdm_data.master_entity WHERE tenant_id = p_tenant_id AND id = p_master_entity_id) THEN
    RAISE EXCEPTION 'master entity does not exist' USING ERRCODE = '22023';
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

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'record-lifecycle-approval', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.apply_validation_issues(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_master_entity_id uuid,
  p_golden_record_version_id uuid,
  p_issues jsonb,
  p_reason text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_entry jsonb;
  v_existing_id uuid;
  v_existing_severity text;
  v_existing_message text;
  v_changed integer := 0;
BEGIN
  IF jsonb_typeof(p_issues) <> 'array' THEN
    RAISE EXCEPTION 'issues must be an array' USING ERRCODE = '22023';
  END IF;

  UPDATE mdm_data.validation_issue issue
     SET status = 'obsolete', resolved_at = transaction_timestamp(), resolved_by = p_actor_id, resolution_reason = 'no longer detected'
   WHERE issue.tenant_id = p_tenant_id AND issue.master_entity_id = p_master_entity_id AND issue.status IN ('open', 'acknowledged')
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_issues) reported
        WHERE reported->>'ruleId' = issue.rule_id
          AND coalesce(reported->>'attributePath', '') = coalesce(issue.attribute_path, ''));
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  FOR v_entry IN SELECT jsonb_array_elements(p_issues)
  LOOP
    IF v_entry->>'ruleId' IS NULL OR v_entry->>'severity' IS NULL OR v_entry->>'message' IS NULL THEN
      RAISE EXCEPTION 'issue entries require ruleId, severity and message' USING ERRCODE = '22023';
    END IF;
    SELECT id, severity, message INTO v_existing_id, v_existing_severity, v_existing_message
      FROM mdm_data.validation_issue
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id
       AND rule_id = v_entry->>'ruleId'
       AND coalesce(attribute_path, '') = coalesce(v_entry->>'attributePath', '')
       AND status IN ('open', 'acknowledged');
    IF NOT FOUND THEN
      INSERT INTO mdm_data.validation_issue(id, tenant_id, master_entity_id, rule_id, attribute_path, severity, message, actual_value, status, created_at, golden_record_version_id)
      VALUES (gen_random_uuid(), p_tenant_id, p_master_entity_id, v_entry->>'ruleId', v_entry->>'attributePath', v_entry->>'severity', v_entry->>'message', v_entry->'actualValue', 'open', transaction_timestamp(), p_golden_record_version_id);
      v_changed := v_changed + 1;
    ELSIF v_existing_severity <> v_entry->>'severity' OR v_existing_message <> v_entry->>'message' THEN
      UPDATE mdm_data.validation_issue
         SET severity = v_entry->>'severity', message = v_entry->>'message', actual_value = v_entry->'actualValue', golden_record_version_id = p_golden_record_version_id
       WHERE tenant_id = p_tenant_id AND id = v_existing_id;
      v_changed := v_changed + 1;
    ELSE
      UPDATE mdm_data.validation_issue
         SET golden_record_version_id = coalesce(p_golden_record_version_id, golden_record_version_id)
       WHERE tenant_id = p_tenant_id AND id = v_existing_id;
    END IF;
  END LOOP;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'quality.reconciled', 'master-entity', p_master_entity_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('goldenRecordVersionId', p_golden_record_version_id, 'changed', v_changed));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'quality-issue.recorded.v1', 'master-entity', p_master_entity_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('goldenRecordVersionId', p_golden_record_version_id, 'changed', v_changed));
  RETURN v_changed;
END
$function$;

CREATE FUNCTION mdm_api.calculate_golden_record(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_master_entity_id uuid,
  p_schema_version bigint,
  p_payload jsonb,
  p_quality_score numeric,
  p_lifecycle_state text,
  p_provenance jsonb,
  p_issues jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
BEGIN
  v_id := mdm_api.calculate_golden_record(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, p_idempotency_key,
      p_master_entity_id, p_schema_version, p_payload, p_quality_score, p_lifecycle_state, p_provenance, p_reason);
  PERFORM mdm_api.apply_validation_issues(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, p_master_entity_id, v_id, p_issues,
      concat(p_reason, ' (atomic quality reconciliation)'));
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.publish_change_request(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_change_request_id uuid,
  p_final_payload jsonb,
  p_provenance jsonb,
  p_quality_score numeric,
  p_lifecycle_state text,
  p_issues jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_master uuid;
  v_golden uuid;
  v_blocking integer;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'actor is required' USING ERRCODE = '22023';
  END IF;
  SELECT master_entity_id INTO v_master
    FROM mdm_data.change_request
   WHERE tenant_id = p_tenant_id AND id = p_change_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'change request does not exist' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'validation', v_master), 0));

  PERFORM mdm_api.apply_validation_issues(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, v_master, NULL, p_issues,
      concat(p_reason, ' (pre-publication re-validation)'));

  SELECT count(*) INTO v_blocking
    FROM mdm_data.validation_issue
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_master
     AND status IN ('open', 'acknowledged') AND severity IN ('error', 'critical');
  IF v_blocking > 0 THEN
    RAISE EXCEPTION 'publication blocked: % open blocking validation issues exist', v_blocking USING ERRCODE = '55000';
  END IF;

  v_golden := mdm_api.publish_change_request(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, p_idempotency_key,
      p_change_request_id, p_final_payload, p_provenance, p_quality_score, p_lifecycle_state, p_reason);
  RETURN v_golden;
END
$function$;

CREATE FUNCTION mdm_api.assert_cluster_guards(
  p_tenant_id uuid,
  p_entity_type text,
  p_incoming_group uuid[],
  p_target_master_entity_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_target_group uuid[];
  v_members uuid[];
  v_def jsonb;
  v_attr text;
  v_distinct bigint;
  v_max integer;
  v_bad_type bigint;
BEGIN
  SELECT count(*) INTO v_bad_type
    FROM mdm_data.source_record
   WHERE tenant_id = p_tenant_id AND id = ANY (p_incoming_group) AND canonical_entity_type <> p_entity_type;
  IF v_bad_type > 0 THEN
    RAISE EXCEPTION 'cluster guard: entity type mismatch for % incoming records', v_bad_type USING ERRCODE = '55000';
  END IF;

  v_target_group := ARRAY[]::uuid[];
  IF p_target_master_entity_id IS NOT NULL THEN
    SELECT coalesce(array_agg(source_record_id), ARRAY[]::uuid[]) INTO v_target_group
      FROM mdm_data.entity_membership
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_target_master_entity_id AND removed_at IS NULL;
  END IF;

  IF coalesce(array_length(v_target_group, 1), 0) > 0 THEN
    IF EXISTS (
      SELECT 1 FROM mdm_data.cannot_link cl
       WHERE cl.tenant_id = p_tenant_id
         AND ((cl.left_source_record_id = ANY (p_incoming_group) AND cl.right_source_record_id = ANY (v_target_group))
           OR (cl.left_source_record_id = ANY (v_target_group) AND cl.right_source_record_id = ANY (p_incoming_group)))
    ) THEN
      RAISE EXCEPTION 'cluster guard: cannot-link exists across the two clusters' USING ERRCODE = '55000';
    END IF;
  END IF;

  v_members := p_incoming_group || v_target_group;

  SELECT definition INTO v_def
    FROM mdm_control.model_version
   WHERE tenant_id = p_tenant_id AND status = 'published' AND definition->>'entityType' = p_entity_type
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
        RAISE EXCEPTION 'cluster guard: conflicting values for unique attribute %', v_attr USING ERRCODE = '55000';
      END IF;
    END LOOP;

    -- guard: maxClusterSize
    v_max := coalesce((v_def->'matching'->>'maxClusterSize')::integer, 25);
    IF (SELECT count(DISTINCT member) FROM unnest(v_members) AS member) > v_max THEN
      RAISE EXCEPTION 'cluster guard: cluster size exceeds max %', v_max USING ERRCODE = '55000';
    END IF;
  END IF;
END
$function$;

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
  v_incoming uuid[];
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

  SELECT coalesce(array_agg(DISTINCT member), ARRAY[]::uuid[]) INTO v_incoming
    FROM (
      SELECT em.source_record_id AS member
        FROM mdm_data.entity_membership em
       WHERE em.tenant_id = p_tenant_id AND em.removed_at IS NULL
         AND ((v_left_master IS NOT NULL AND em.master_entity_id = v_left_master)
           OR (v_right_master IS NOT NULL AND em.master_entity_id = v_right_master))
         AND em.master_entity_id IS DISTINCT FROM v_winner
      UNION
      SELECT unnest(ARRAY[v_case.left_source_record_id, v_case.right_source_record_id])
    ) candidates
   WHERE NOT EXISTS (
     SELECT 1 FROM mdm_data.entity_membership target_membership
      WHERE target_membership.tenant_id = p_tenant_id
        AND target_membership.source_record_id = candidates.member
        AND target_membership.master_entity_id = v_winner
        AND target_membership.removed_at IS NULL
   );

  IF EXISTS (
    SELECT 1 FROM mdm_data.cannot_link cl
     WHERE cl.tenant_id = p_tenant_id
       AND cl.left_source_record_id = ANY (v_incoming)
       AND cl.right_source_record_id = ANY (v_incoming)
  ) THEN
    RAISE EXCEPTION 'merge blocked: cannot-link exists across the merged records' USING ERRCODE = '55000';
  END IF;

  PERFORM mdm_api.assert_cluster_guards(p_tenant_id, v_case.entity_type, v_incoming, v_winner);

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

CREATE OR REPLACE FUNCTION mdm_api.add_membership(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_entity_type text,
  p_source_record_id uuid,
  p_target_master_entity_id uuid,
  p_membership_type text,
  p_match_decision_id uuid,
  p_explanations jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_master uuid;
  v_membership uuid;
  v_current_master uuid;
  v_canonical text;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
  v_member_count bigint;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_membership_type NOT IN ('automatic', 'manual', 'trusted-link', 'imported-link') THEN
    RAISE EXCEPTION 'invalid membership type' USING ERRCODE = '22023';
  END IF;
  IF p_explanations IS NOT NULL AND jsonb_typeof(p_explanations) <> 'array' THEN
    RAISE EXCEPTION 'explanations must be an array' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'add-membership', p_source_record_id, p_target_master_entity_id, p_match_decision_id), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'source-record', p_source_record_id), 0));

  SELECT canonical_entity_type INTO v_canonical
    FROM mdm_data.source_record
   WHERE tenant_id = p_tenant_id AND id = p_source_record_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'source record does not exist' USING ERRCODE = '22023';
  END IF;
  IF v_canonical <> p_entity_type THEN
    RAISE EXCEPTION 'source record entity type mismatch' USING ERRCODE = '22023';
  END IF;

  SELECT master_entity_id INTO v_current_master
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND source_record_id = p_source_record_id AND removed_at IS NULL;
  IF FOUND THEN
    IF p_target_master_entity_id IS NULL OR p_target_master_entity_id = v_current_master THEN
      SELECT id INTO v_membership
        FROM mdm_data.entity_membership
       WHERE tenant_id = p_tenant_id AND source_record_id = p_source_record_id AND removed_at IS NULL;
      INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
      VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'add-membership', v_membership, transaction_timestamp());
      RETURN v_membership;
    END IF;
    RAISE EXCEPTION 'source record is already linked to another master entity' USING ERRCODE = '23505';
  END IF;

  IF p_target_master_entity_id IS NULL THEN
    v_master := gen_random_uuid();
    INSERT INTO mdm_data.master_entity(id, tenant_id, entity_type, created_at)
    VALUES (v_master, p_tenant_id, p_entity_type, transaction_timestamp());
  ELSE
    SELECT id INTO v_master
      FROM mdm_data.master_entity
     WHERE tenant_id = p_tenant_id AND id = p_target_master_entity_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'target master entity does not exist' USING ERRCODE = '22023';
    END IF;
    PERFORM mdm_api.assert_cluster_guards(p_tenant_id, p_entity_type, ARRAY[p_source_record_id], v_master);
  END IF;

  v_membership := gen_random_uuid();
  INSERT INTO mdm_data.entity_membership(id, tenant_id, master_entity_id, source_record_id, membership_type, match_decision_id, added_at, added_by)
  VALUES (v_membership, p_tenant_id, v_master, p_source_record_id, p_membership_type, coalesce(p_match_decision_id, gen_random_uuid()), transaction_timestamp(), p_actor_id);

  SELECT count(*) INTO v_member_count
    FROM mdm_data.entity_membership
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_master AND removed_at IS NULL;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'entity.membership-added', 'master-entity', v_master, v_member_count, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('sourceRecordId', p_source_record_id, 'membershipId', v_membership, 'explanations', coalesce(p_explanations, '[]'::jsonb)));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'entity.membership-added.v1', p_entity_type, v_master, v_member_count, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('sourceRecordId', p_source_record_id, 'membershipId', v_membership));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'add-membership', v_membership, transaction_timestamp());
  RETURN v_membership;
END
$function$;

CREATE FUNCTION mdm_api.expire_manual_overrides(
  p_limit integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_override mdm_data.manual_override%ROWTYPE;
  v_expired integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'invalid expiry limit' USING ERRCODE = '22023';
  END IF;
  FOR v_override IN
    SELECT * FROM mdm_data.manual_override
     WHERE superseded_at IS NULL AND valid_until IS NOT NULL AND valid_until <= clock_timestamp()
     ORDER BY valid_until
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE mdm_data.manual_override
       SET superseded_at = transaction_timestamp(), superseded_by = 'expired'
     WHERE tenant_id = v_override.tenant_id AND id = v_override.id;

    INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (gen_random_uuid(), v_override.tenant_id, 'system', 'system', 'manual-override.expired', 'manual-override', v_override.id, 1, 'validUntil elapsed', transaction_timestamp(), gen_random_uuid(), gen_random_uuid(),
            jsonb_build_object('masterEntityId', v_override.master_entity_id, 'attributePath', v_override.attribute_path));

    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), v_override.tenant_id, 'manual-override.released.v1', 'master-entity', v_override.master_entity_id, 1, transaction_timestamp(), gen_random_uuid(), gen_random_uuid(),
            jsonb_build_object('overrideId', v_override.id, 'attributePath', v_override.attribute_path, 'expired', true));
    v_expired := v_expired + 1;
  END LOOP;
  RETURN v_expired;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.record_lifecycle_approval(uuid, text, uuid, uuid, uuid, uuid, text, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_lifecycle_approval(uuid, text, uuid, uuid, uuid, uuid, text, bigint, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.apply_validation_issues(uuid, text, uuid, uuid, uuid, uuid, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.calculate_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, jsonb, numeric, text, jsonb, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.calculate_golden_record(uuid, text, uuid, uuid, uuid, uuid, bigint, jsonb, numeric, text, jsonb, jsonb, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.publish_change_request(uuid, text, uuid, uuid, uuid, uuid, jsonb, jsonb, numeric, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.publish_change_request(uuid, text, uuid, uuid, uuid, uuid, jsonb, jsonb, numeric, text, jsonb, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.assert_cluster_guards(uuid, text, uuid[], uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.expire_manual_overrides(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.expire_manual_overrides(integer) TO app_runtime;
