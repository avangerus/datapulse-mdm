-- V0022 — least-privilege ownership and DB-authoritative checksum for the atomic batch load.
--
-- Append-only. V0001–V0021 are NOT edited. Closes the two DB blockers from the R3 re-audit of the
-- source-onboarding load path:
--
--   1. load_ingestion_batch was a SECURITY DEFINER owned by postgres (RLS-bypassing superuser). It now
--      follows the established onboarding pattern (V0020): owned by app_owner with explicit grants, so
--      RLS on mdm_data is ENFORCED inside the function instead of bypassed. Tenant isolation still also
--      rests on assert_caller_identity + explicit tenant filters.
--
--   2. The DB accepted any well-formed 64-hex checksum unrelated to the payload — the checksum was only
--      verified in the application. canonical_jsonb() reproduces the kernel CanonicalJson serialization
--      (sorted keys with C ordering, identical string escaping, trailing-zero-stripped numbers) so the DB
--      recomputes the digest of the payload and rejects a checksum that does not bind to it. Applied to
--      both the atomic loader and the batched append.

SET LOCAL search_path = pg_catalog;

-- ============================================================================
-- Canonical JSON digest (matches io.datapulse.kernel.CanonicalJson byte-for-byte for the JSON shapes the
-- ingestion payloads use: objects, arrays, strings, booleans, null, and trailing-zero-stripped numbers).
-- pgcrypto's digest() lives in mdm_security, so it is schema-qualified explicitly.
-- ============================================================================
CREATE FUNCTION mdm_api.canonical_json_string(s text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path = pg_catalog
AS $function$
  SELECT '"' || replace(replace(replace(replace(replace(replace(replace(
      s,
      '\', '\\'),
      '"', '\"'),
      E'\b', '\b'),
      E'\f', '\f'),
      E'\n', '\n'),
      E'\r', '\r'),
      E'\t', '\t') || '"';
$function$;

CREATE FUNCTION mdm_api.canonical_jsonb(v jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path = pg_catalog, mdm_api
AS $function$
DECLARE
  t text;
  parts text[];
BEGIN
  IF v IS NULL THEN RETURN 'null'; END IF;
  t := jsonb_typeof(v);
  IF t = 'null' THEN
    RETURN 'null';
  ELSIF t = 'string' THEN
    RETURN mdm_api.canonical_json_string(v #>> '{}');
  ELSIF t = 'boolean' THEN
    RETURN (v)::text;
  ELSIF t = 'number' THEN
    RETURN trim_scale((v #>> '{}')::numeric)::text;
  ELSIF t = 'array' THEN
    parts := ARRAY(SELECT mdm_api.canonical_jsonb(e.value) FROM jsonb_array_elements(v) WITH ORDINALITY AS e(value, ord) ORDER BY e.ord);
    RETURN '[' || array_to_string(parts, ',') || ']';
  ELSIF t = 'object' THEN
    parts := ARRAY(SELECT mdm_api.canonical_json_string(kv.key) || ':' || mdm_api.canonical_jsonb(kv.value) FROM jsonb_each(v) AS kv ORDER BY kv.key COLLATE "C");
    RETURN '{' || array_to_string(parts, ',') || '}';
  END IF;
  RAISE EXCEPTION 'unsupported json type %', t USING ERRCODE = '22023';
END
$function$;

CREATE FUNCTION mdm_api.canonical_checksum(v jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path = pg_catalog, mdm_api, mdm_security
AS $function$
  SELECT encode(mdm_security.digest(mdm_api.canonical_jsonb(v), 'sha256'), 'hex');
$function$;

REVOKE ALL ON FUNCTION mdm_api.canonical_json_string(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.canonical_jsonb(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_api.canonical_checksum(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.canonical_json_string(text) TO app_owner, app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.canonical_jsonb(jsonb) TO app_owner, app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.canonical_checksum(jsonb) TO app_owner, app_runtime;

-- ============================================================================
-- Batched append: bind the checksum to the payload at the DB boundary too.
-- ============================================================================
CREATE OR REPLACE FUNCTION mdm_api.append_source_record_batched(p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid, p_batch_id uuid, p_source_system text, p_source_entity_type text, p_external_id text, p_canonical_entity_type text, p_schema_version bigint, p_original_payload jsonb, p_normalized_payload jsonb, p_checksum text, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery, mdm_api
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
  -- DB-authoritative: the checksum must bind to the payload, not merely be well-formed.
  IF p_checksum <> mdm_api.canonical_checksum(p_original_payload) THEN
    RAISE EXCEPTION 'checksum does not match payload' USING ERRCODE = '22023';
  END IF;

  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);
  v_request_hash := mdm_api.idem_hash('append-source-record', jsonb_build_object(
      'batchId', p_batch_id, 'sourceSystem', p_source_system, 'sourceEntityType', p_source_entity_type, 'externalId', p_external_id,
      'canonicalEntityType', p_canonical_entity_type, 'schemaVersion', p_schema_version,
      'originalPayload', p_original_payload, 'normalizedPayload', p_normalized_payload, 'reason', p_reason));

  v_source_version_id := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'append-source-record', v_request_hash);
  IF v_source_version_id IS NOT NULL THEN
    RETURN v_source_version_id;
  END IF;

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
-- Atomic load: bind the checksum to each record's payload, and run as app_owner (RLS enforced).
-- ============================================================================
CREATE OR REPLACE FUNCTION mdm_api.load_ingestion_batch(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_source_system text, p_records jsonb, p_rejections jsonb, p_reason text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery, mdm_api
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
    -- DB-authoritative checksum: it must bind to the record's original payload.
    IF (v_rec->>'checksum') <> mdm_api.canonical_checksum(v_rec->'originalPayload') THEN
      RAISE EXCEPTION 'checksum does not match payload' USING ERRCODE = '22023';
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

-- ============================================================================
-- Least-privilege ownership for the loader: app_owner (RLS enforced), matching the V0020 pattern.
-- ============================================================================
GRANT SELECT, INSERT ON mdm_data.source_record TO app_owner;
GRANT SELECT, INSERT ON mdm_data.source_record_version TO app_owner;
GRANT SELECT, INSERT, UPDATE ON mdm_data.ingestion_batch TO app_owner;
GRANT INSERT ON mdm_data.source_record_rejection TO app_owner;

ALTER FUNCTION mdm_api.load_ingestion_batch(uuid, text, uuid, uuid, uuid, text, jsonb, jsonb, text) OWNER TO app_owner;
