-- V0012: close audit-3 defects that require new SQL.
--  * concurrency: advisory lock on the target/winner master (and both source
--    masters in a merge) BEFORE evaluating cluster guards, so two concurrent
--    add/merge operations cannot each pass a size/uniqueness/cannot-link check
--    against a stale view of the same cluster.
--  * type safety: add_membership now rejects a target master whose entity_type
--    differs from the incoming source record's canonical type.
--  * idempotency: the atomic quality wrappers short-circuit on an existing
--    command receipt BEFORE re-running validation reconciliation, so a replayed
--    command does not re-emit audit/outbox or re-open resolved issues.
--  * provenance: publish_change_request links the reconciled issues to the
--    golden version it creates.
--  * approval integrity: record_lifecycle_approval requires the referenced
--    golden version to already exist.
--  * least privilege: the superseded standalone reconcile_validation_issues is
--    revoked from the runtime role (the atomic wrappers replace it).
--
-- All replacements keep the exact original signatures (CREATE OR REPLACE); no
-- migration is edited in place and no function is dropped.

CREATE OR REPLACE FUNCTION mdm_api.record_lifecycle_approval(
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
  IF NOT EXISTS (
    SELECT 1 FROM mdm_data.golden_record_version
     WHERE tenant_id = p_tenant_id AND master_entity_id = p_master_entity_id AND version = p_base_version
  ) THEN
    RAISE EXCEPTION 'approval references a non-existent golden version %', p_base_version USING ERRCODE = '22023';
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

CREATE OR REPLACE FUNCTION mdm_api.calculate_golden_record(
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
  v_existing uuid;
BEGIN
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  SELECT result_id INTO v_existing
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN v_existing;
  END IF;

  v_id := mdm_api.calculate_golden_record(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, p_idempotency_key,
      p_master_entity_id, p_schema_version, p_payload, p_quality_score, p_lifecycle_state, p_provenance, p_reason);
  PERFORM mdm_api.apply_validation_issues(
      p_tenant_id, p_actor_id, p_request_id, p_correlation_id, p_master_entity_id, v_id, p_issues,
      concat(p_reason, ' (atomic quality reconciliation)'));
  RETURN v_id;
END
$function$;

CREATE OR REPLACE FUNCTION mdm_api.publish_change_request(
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
  v_existing uuid;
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

  SELECT result_id INTO v_existing
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN v_existing;
  END IF;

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

  UPDATE mdm_data.validation_issue
     SET golden_record_version_id = v_golden
   WHERE tenant_id = p_tenant_id AND master_entity_id = v_master AND golden_record_version_id IS NULL;

  RETURN v_golden;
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

  -- Serialise concurrent cluster mutations: lock the winner and both source
  -- masters BEFORE the guard reads their membership, so a parallel merge/add
  -- against the same cluster cannot pass a stale size/uniqueness check.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'master', v_winner), 0));
  IF v_left_master IS NOT NULL AND v_left_master <> v_winner THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'master', v_left_master), 0));
  END IF;
  IF v_right_master IS NOT NULL AND v_right_master <> v_winner THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'master', v_right_master), 0));
  END IF;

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
  v_master_type text;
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
    -- Lock the target master before the guard reads its membership, so a
    -- concurrent add/merge cannot both pass a stale size/uniqueness check.
    PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'master', p_target_master_entity_id), 0));
    SELECT id, entity_type INTO v_master, v_master_type
      FROM mdm_data.master_entity
     WHERE tenant_id = p_tenant_id AND id = p_target_master_entity_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'target master entity does not exist' USING ERRCODE = '22023';
    END IF;
    IF v_master_type <> p_entity_type THEN
      RAISE EXCEPTION 'target master entity type mismatch' USING ERRCODE = '55000';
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

-- Least privilege: the standalone reconcile is superseded by the atomic
-- calculate/publish wrappers; the runtime role must not reach it directly.
REVOKE EXECUTE ON FUNCTION mdm_api.reconcile_validation_issues(uuid, text, uuid, uuid, uuid, uuid, jsonb, text) FROM app_runtime;
