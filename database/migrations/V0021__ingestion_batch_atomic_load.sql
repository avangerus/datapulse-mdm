-- V0021 — server-authoritative batch load + active-mapping-version integrity.
--
-- Append-only. V0001–V0020 are NOT edited. This migration closes three defects surfaced by the R2
-- re-audit of the source-onboarding load path, all in the server contract (not the client):
--
--   1. Idempotent replay after completion. append_source_record_batched checked "batch is open" BEFORE
--      the idempotency short-circuit, so replaying an already-recorded append after the batch closed
--      raised 22023 instead of returning the prior result. The guard now runs AFTER begin_idempotent:
--      a recorded append replays to its result regardless of batch status; a genuinely-new append to a
--      closed batch still fails 22023.
--
--   2. No abandoned-open batches. Terminalization used to depend on the frontend calling close (and on
--      its catch to fail the batch). A crash between register/append/close could leave a batch 'open'
--      forever. mdm_api.load_ingestion_batch performs register + append + reject + close in ONE
--      transaction: it either fully commits (records in, batch closed, server-derived counts) or fully
--      rolls back (no batch, no records). No open-and-abandoned state is ever committed, and the whole
--      load is idempotent on a single key.
--
--   3. active_version could dangle. mapping_definition.active_version was an unchecked bigint. A composite
--      FK now binds it to an existing version of the same definition, and a partial unique index enforces
--      at most one 'active' version per definition — both declarative DB invariants, not procedure-only.
--
-- Ownership note: load_ingestion_batch joins the existing ingestion-mutation family
-- (append_source_record_batched / register_ingestion_batch / close_ingestion_batch), which are
-- SECURITY DEFINER owned by postgres and enforce tenant isolation by assert_caller_identity + explicit
-- tenant filters (verified by the staging tenant-isolation acceptance). It follows that same, tested
-- pattern; converting the whole mdm_data ingestion family to app_owner is a separate change.

SET LOCAL search_path = pg_catalog;

-- ============================================================================
-- 1) Idempotency short-circuit before the batch-open guard.
-- ============================================================================
CREATE OR REPLACE FUNCTION mdm_api.append_source_record_batched(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_batch_id uuid, p_source_system text, p_source_entity_type text, p_external_id text, p_canonical_entity_type text, p_schema_version bigint, p_original_payload jsonb, p_normalized_payload jsonb, p_checksum text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_source_record_id uuid;
  v_source_version_id uuid;
  v_version bigint;
  v_request_hash text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_checksum !~ '^[a-f0-9]{64}$' OR jsonb_typeof(p_original_payload) <> 'object' OR jsonb_typeof(p_normalized_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid checksum or payload' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_request_hash := mdm_api.idem_hash('append-source-record', jsonb_build_object(
      'batchId', p_batch_id, 'sourceSystem', p_source_system, 'sourceEntityType', p_source_entity_type, 'externalId', p_external_id,
      'canonicalEntityType', p_canonical_entity_type, 'schemaVersion', p_schema_version,
      'originalPayload', p_original_payload, 'normalizedPayload', p_normalized_payload, 'reason', p_reason));

  -- Idempotency FIRST: a recorded append replays to its result regardless of the batch's current status.
  v_source_version_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'append-source-record', v_request_hash);
  IF v_source_version_id IS NOT NULL THEN
    RETURN v_source_version_id;
  END IF;

  -- Only genuinely-new work is subject to the batch-open guard.
  IF p_batch_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM mdm_data.ingestion_batch WHERE tenant_id = p_tenant_id AND id = p_batch_id AND status = 'open'
  ) THEN
    RAISE EXCEPTION 'ingestion batch is not open' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, p_source_system, p_source_entity_type, p_external_id), 0));
  SELECT id INTO v_source_record_id FROM mdm_data.source_record
   WHERE tenant_id = p_tenant_id AND source_system = p_source_system
     AND source_entity_type = p_source_entity_type AND external_id = p_external_id;
  IF NOT FOUND THEN
    v_source_record_id := gen_random_uuid();
    INSERT INTO mdm_data.source_record(id, tenant_id, source_system, source_entity_type, external_id, canonical_entity_type, first_seen_at)
    VALUES (v_source_record_id, p_tenant_id, p_source_system, p_source_entity_type, p_external_id, p_canonical_entity_type, transaction_timestamp());
  END IF;

  SELECT coalesce(max(version), 0) + 1 INTO v_version FROM mdm_data.source_record_version
   WHERE tenant_id = p_tenant_id AND source_record_id = v_source_record_id;
  v_source_version_id := gen_random_uuid();
  INSERT INTO mdm_data.source_record_version(id, tenant_id, source_record_id, version, schema_version, original_payload, normalized_payload, checksum, received_at, batch_id, ingested_by)
  VALUES (v_source_version_id, p_tenant_id, v_source_record_id, v_version, p_schema_version, p_original_payload, p_normalized_payload, p_checksum, transaction_timestamp(), p_batch_id, mdm_security.current_actor());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'source-record.appended', 'source-record', v_source_record_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('sourceRecordVersionId', v_source_version_id, 'batchId', p_batch_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'source-record.received.v1', 'source-record', v_source_record_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('sourceRecordVersionId', v_source_version_id, 'canonicalEntityType', p_canonical_entity_type, 'batchId', p_batch_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'append-source-record', v_source_version_id);
  RETURN v_source_version_id;
END
$function$;

-- ============================================================================
-- 2) Atomic batch load: register + append + reject + close in one transaction.
--    p_records:    [{ "sourceEntityType","externalId","canonicalEntityType","schemaVersion",
--                      "originalPayload","normalizedPayload","checksum" }]
--    p_rejections: [{ "sourceEntityType","externalId"?,"errorCode","errorMessage" }]
--    Normalization/checksum verification happen in the application before the call; this function is the
--    single transactional unit that either lands everything and closes the batch, or leaves no trace.
-- ============================================================================
CREATE FUNCTION mdm_api.load_ingestion_batch(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_source_system text, p_records jsonb, p_rejections jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_batch_id uuid;
  v_existing uuid;
  v_request_hash text;
  v_rec jsonb;
  v_source_record_id uuid;
  v_source_version_id uuid;
  v_version bigint;
  v_accepted bigint := 0;
  v_rejected bigint := 0;
  v_external_id text;
  v_reject_id uuid;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  IF p_source_system !~ '^[a-z][a-z0-9-]{1,62}$' THEN
    RAISE EXCEPTION 'invalid source system' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_records) <> 'array' OR jsonb_typeof(coalesce(p_rejections, '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'records and rejections must be arrays' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_request_hash := mdm_api.idem_hash('load-ingestion-batch', jsonb_build_object(
      'sourceSystem', p_source_system, 'records', p_records, 'rejections', coalesce(p_rejections, '[]'::jsonb), 'reason', p_reason));

  -- Whole-batch idempotency: an identical replay returns the same closed batch id (no 422, no duplicate).
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'load-ingestion-batch', v_request_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  v_batch_id := gen_random_uuid();
  INSERT INTO mdm_data.ingestion_batch(id, tenant_id, source_system, status, expected_count, submitted_count, accepted_count, rejected_count, created_at, created_by)
  VALUES (v_batch_id, p_tenant_id, p_source_system, 'open',
          jsonb_array_length(p_records) + jsonb_array_length(coalesce(p_rejections, '[]'::jsonb)), 0, 0, 0, transaction_timestamp(), p_actor_id);

  FOR v_rec IN SELECT * FROM jsonb_array_elements(p_records) LOOP
    IF jsonb_typeof(v_rec) <> 'object'
       OR jsonb_typeof(v_rec->'originalPayload') <> 'object'
       OR jsonb_typeof(v_rec->'normalizedPayload') <> 'object'
       OR coalesce(v_rec->>'checksum', '') !~ '^[a-f0-9]{64}$'
       OR coalesce(v_rec->>'sourceEntityType', '') = ''
       OR coalesce(v_rec->>'externalId', '') = ''
       OR coalesce(v_rec->>'canonicalEntityType', '') = ''
       OR (v_rec->>'schemaVersion') IS NULL THEN
      RAISE EXCEPTION 'malformed source record element' USING ERRCODE = '22023';
    END IF;
    v_external_id := v_rec->>'externalId';

    PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, p_source_system, v_rec->>'sourceEntityType', v_external_id), 0));
    SELECT id INTO v_source_record_id FROM mdm_data.source_record
     WHERE tenant_id = p_tenant_id AND source_system = p_source_system
       AND source_entity_type = v_rec->>'sourceEntityType' AND external_id = v_external_id;
    IF NOT FOUND THEN
      v_source_record_id := gen_random_uuid();
      INSERT INTO mdm_data.source_record(id, tenant_id, source_system, source_entity_type, external_id, canonical_entity_type, first_seen_at)
      VALUES (v_source_record_id, p_tenant_id, p_source_system, v_rec->>'sourceEntityType', v_external_id, v_rec->>'canonicalEntityType', transaction_timestamp());
    END IF;

    SELECT coalesce(max(version), 0) + 1 INTO v_version FROM mdm_data.source_record_version
     WHERE tenant_id = p_tenant_id AND source_record_id = v_source_record_id;
    v_source_version_id := gen_random_uuid();
    INSERT INTO mdm_data.source_record_version(id, tenant_id, source_record_id, version, schema_version, original_payload, normalized_payload, checksum, received_at, batch_id, ingested_by)
    VALUES (v_source_version_id, p_tenant_id, v_source_record_id, v_version, (v_rec->>'schemaVersion')::bigint,
            v_rec->'originalPayload', v_rec->'normalizedPayload', v_rec->>'checksum', transaction_timestamp(), v_batch_id, mdm_security.current_actor());

    INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'source-record.appended', 'source-record', v_source_record_id, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
            jsonb_build_object('sourceRecordVersionId', v_source_version_id, 'batchId', v_batch_id));

    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), p_tenant_id, 'source-record.received.v1', 'source-record', v_source_record_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('sourceRecordVersionId', v_source_version_id, 'canonicalEntityType', v_rec->>'canonicalEntityType', 'batchId', v_batch_id));

    v_accepted := v_accepted + 1;
  END LOOP;

  FOR v_rec IN SELECT * FROM jsonb_array_elements(coalesce(p_rejections, '[]'::jsonb)) LOOP
    IF jsonb_typeof(v_rec) <> 'object'
       OR coalesce(v_rec->>'sourceEntityType', '') = ''
       OR coalesce(v_rec->>'errorCode', '') = ''
       OR coalesce(v_rec->>'errorMessage', '') = '' THEN
      RAISE EXCEPTION 'malformed rejection element' USING ERRCODE = '22023';
    END IF;
    v_reject_id := gen_random_uuid();
    INSERT INTO mdm_data.source_record_rejection(id, tenant_id, batch_id, source_system, source_entity_type, external_id, error_code, error_message, rejected_at, rejected_by)
    VALUES (v_reject_id, p_tenant_id, v_batch_id, p_source_system, v_rec->>'sourceEntityType',
            nullif(v_rec->>'externalId', ''), v_rec->>'errorCode', v_rec->>'errorMessage', transaction_timestamp(), p_actor_id);

    INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'source-record.rejected', 'source-record-rejection', v_reject_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
            jsonb_build_object('errorCode', v_rec->>'errorCode', 'batchId', v_batch_id));

    INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
    VALUES (gen_random_uuid(), p_tenant_id, 'source-record.rejected.v1', 'source-record-rejection', v_reject_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
            jsonb_build_object('errorCode', v_rec->>'errorCode', 'errorMessage', v_rec->>'errorMessage', 'batchId', v_batch_id));

    v_rejected := v_rejected + 1;
  END LOOP;

  -- Terminalize in the SAME transaction; counts are server-derived from what was just written.
  UPDATE mdm_data.ingestion_batch
     SET status = 'closed', submitted_count = v_accepted + v_rejected, accepted_count = v_accepted, rejected_count = v_rejected, closed_at = transaction_timestamp()
   WHERE tenant_id = p_tenant_id AND id = v_batch_id;

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'service', 'ingestion.batch-loaded', 'ingestion-batch', v_batch_id, 1, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('accepted', v_accepted, 'rejected', v_rejected, 'status', 'closed'));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'ingestion.batch-closed.v1', 'ingestion-batch', v_batch_id, 1, transaction_timestamp(), p_correlation_id, p_request_id,
          jsonb_build_object('status', 'closed', 'accepted', v_accepted, 'rejected', v_rejected));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'load-ingestion-batch', v_batch_id);
  RETURN v_batch_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.load_ingestion_batch(uuid, text, uuid, uuid, uuid, text, jsonb, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.load_ingestion_batch(uuid, text, uuid, uuid, uuid, text, jsonb, jsonb, text) TO app_runtime;

-- ============================================================================
-- 3) active_version integrity: declarative DB invariants.
--    - No dangling pointer: active_version must reference an existing version of this definition.
--    - No ambiguous active: at most one 'active' version per definition.
--    Both are non-deferrable and satisfied by the existing save/activate ordering (definition is created
--    with active_version NULL; activate supersedes the prior active before promoting the new one).
-- ============================================================================
ALTER TABLE mdm_control.mapping_definition
  ADD CONSTRAINT mapping_definition_active_version_fk
  FOREIGN KEY (tenant_id, id, active_version)
  REFERENCES mdm_control.mapping_version (tenant_id, mapping_definition_id, version);

CREATE UNIQUE INDEX uq_mapping_version_single_active
  ON mdm_control.mapping_version (tenant_id, mapping_definition_id)
  WHERE status = 'active';
