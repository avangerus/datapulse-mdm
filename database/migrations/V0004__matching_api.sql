CREATE TABLE mdm_data.match_case (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  entity_type text NOT NULL CHECK (entity_type ~ '^[a-z][a-z0-9-]{1,62}$'),
  left_source_record_id uuid NOT NULL,
  right_source_record_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('review-required', 'conflict', 'cannot-link')),
  score numeric(10,4) NOT NULL,
  explanations jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(explanations) = 'array'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'merged', 'rejected', 'superseded')),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  resolved_at timestamptz,
  resolved_by text,
  resolution_reason text,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, left_source_record_id) REFERENCES mdm_data.source_record (tenant_id, id),
  FOREIGN KEY (tenant_id, right_source_record_id) REFERENCES mdm_data.source_record (tenant_id, id),
  CHECK (left_source_record_id < right_source_record_id),
  CHECK ((status = 'open' AND resolved_at IS NULL) OR (status <> 'open' AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL))
);

CREATE UNIQUE INDEX uq_match_case_open_pair
  ON mdm_data.match_case (tenant_id, left_source_record_id, right_source_record_id)
  WHERE status = 'open';

ALTER TABLE mdm_data.match_case ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.match_case FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.match_case USING (tenant_id = mdm_security.current_tenant()) WITH CHECK (tenant_id = mdm_security.current_tenant());
GRANT SELECT ON mdm_data.match_case TO app_runtime;

CREATE INDEX idx_outbox_event_occurred ON mdm_delivery.outbox_event (occurred_at, event_id);
CREATE INDEX idx_source_record_version_latest ON mdm_data.source_record_version (tenant_id, source_record_id, version DESC);

CREATE FUNCTION mdm_api.add_membership(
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

CREATE FUNCTION mdm_api.record_match_case(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_entity_type text,
  p_left_source_record_id uuid,
  p_right_source_record_id uuid,
  p_decision text,
  p_score numeric,
  p_explanations jsonb,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_left uuid;
  v_right uuid;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_decision NOT IN ('review-required', 'conflict', 'cannot-link') OR jsonb_typeof(p_explanations) <> 'array' THEN
    RAISE EXCEPTION 'invalid match case' USING ERRCODE = '22023';
  END IF;
  IF p_left_source_record_id = p_right_source_record_id THEN
    RAISE EXCEPTION 'a record cannot be matched against itself' USING ERRCODE = '22023';
  END IF;

  v_left := least(p_left_source_record_id, p_right_source_record_id);
  v_right := greatest(p_left_source_record_id, p_right_source_record_id);

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'record-match-case', v_left, v_right, p_decision), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'match-case', v_left, v_right), 0));

  SELECT id INTO v_id
    FROM mdm_data.match_case
   WHERE tenant_id = p_tenant_id AND left_source_record_id = v_left AND right_source_record_id = v_right AND status = 'open';
  IF FOUND THEN
    INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
    VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'record-match-case', v_id, transaction_timestamp());
    RETURN v_id;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.match_case(id, tenant_id, entity_type, left_source_record_id, right_source_record_id, decision, score, explanations, status, created_at)
  VALUES (v_id, p_tenant_id, p_entity_type, v_left, v_right, p_decision, p_score, p_explanations, 'open', transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'match-case.opened', 'match-case', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('decision', p_decision, 'score', p_score));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'match-case.review-required.v1', 'match-case', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('decision', p_decision, 'score', p_score, 'leftSourceRecordId', v_left, 'rightSourceRecordId', v_right));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'record-match-case', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.record_cannot_link(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_entity_type text,
  p_left_source_record_id uuid,
  p_right_source_record_id uuid,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_left uuid;
  v_right uuid;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_left_source_record_id = p_right_source_record_id THEN
    RAISE EXCEPTION 'a record cannot be unlinked from itself' USING ERRCODE = '22023';
  END IF;

  v_left := least(p_left_source_record_id, p_right_source_record_id);
  v_right := greatest(p_left_source_record_id, p_right_source_record_id);

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'record-cannot-link', v_left, v_right), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'cannot-link', v_left, v_right), 0));

  SELECT id INTO v_id
    FROM mdm_data.cannot_link
   WHERE tenant_id = p_tenant_id AND left_source_record_id = v_left AND right_source_record_id = v_right;
  IF FOUND THEN
    INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
    VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'record-cannot-link', v_id, transaction_timestamp());
    RETURN v_id;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_data.cannot_link(id, tenant_id, left_source_record_id, right_source_record_id, reason, created_at, created_by)
  VALUES (v_id, p_tenant_id, v_left, v_right, p_reason, transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'cannot-link.recorded', 'cannot-link', v_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('entityType', p_entity_type, 'leftSourceRecordId', v_left, 'rightSourceRecordId', v_right));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'cannot-link.recorded.v1', 'cannot-link', v_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('leftSourceRecordId', v_left, 'rightSourceRecordId', v_right));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'record-cannot-link', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.record_delivery_attempt(
  p_tenant_id uuid,
  p_event_id uuid,
  p_consumer text,
  p_status text,
  p_error_code text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_attempt integer;
BEGIN
  IF p_consumer IS NULL OR btrim(p_consumer) = '' OR p_status NOT IN ('delivered', 'retryable-failure', 'dead-lettered') THEN
    RAISE EXCEPTION 'invalid delivery attempt' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  SELECT coalesce(max(attempt), 0) + 1 INTO v_attempt
    FROM mdm_delivery.delivery_attempt
   WHERE tenant_id = p_tenant_id AND event_id = p_event_id AND consumer = p_consumer;
  v_id := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_attempt(id, tenant_id, event_id, consumer, attempt, status, attempted_at, error_code)
  VALUES (v_id, p_tenant_id, p_event_id, p_consumer, v_attempt, p_status, clock_timestamp(), p_error_code);
  RETURN v_id;
END
$function$;

CREATE FUNCTION mdm_api.claim_pipeline_events(
  p_consumer text,
  p_event_types text[],
  p_limit integer
)
RETURNS TABLE (
  event_id uuid,
  tenant_id uuid,
  event_type text,
  aggregate_type text,
  aggregate_id uuid,
  aggregate_version bigint,
  occurred_at timestamptz,
  correlation_id uuid,
  causation_id uuid,
  payload jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
BEGIN
  IF p_consumer IS NULL OR btrim(p_consumer) = '' OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'invalid claim request' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT o.event_id, o.tenant_id, o.event_type, o.aggregate_type, o.aggregate_id, o.aggregate_version,
         o.occurred_at, o.correlation_id, o.causation_id, o.payload
    FROM mdm_delivery.outbox_event o
   WHERE o.event_type = ANY (p_event_types)
     AND NOT EXISTS (
       SELECT 1 FROM mdm_delivery.delivery_attempt a
        WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id AND a.consumer = p_consumer
          AND a.status IN ('delivered', 'dead-lettered')
     )
   ORDER BY o.occurred_at, o.event_id
   LIMIT p_limit
     FOR UPDATE OF o SKIP LOCKED;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.add_membership(uuid, text, uuid, uuid, uuid, text, uuid, uuid, text, uuid, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.add_membership(uuid, text, uuid, uuid, uuid, text, uuid, uuid, text, uuid, jsonb, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.record_match_case(uuid, text, uuid, uuid, uuid, text, uuid, uuid, text, numeric, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_match_case(uuid, text, uuid, uuid, uuid, text, uuid, uuid, text, numeric, jsonb, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.record_cannot_link(uuid, text, uuid, uuid, uuid, text, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_cannot_link(uuid, text, uuid, uuid, uuid, text, uuid, uuid, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.record_delivery_attempt(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_delivery_attempt(uuid, uuid, text, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.claim_pipeline_events(text, text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.claim_pipeline_events(text, text[], integer) TO app_runtime;
