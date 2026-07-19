-- P2-I3-CLOSEOUT S1: published model presentation contract.
--
-- Presentation semantics (domainLabel/singularLabel/pluralLabel/titleAttribute/listAttributes)
-- are part of the published entity model, carried inside model_version.definition (jsonb) and so
-- require no ALTER TABLE. This migration hardens ONE invariant that cannot be enforced by the
-- application without a TOCTOU window: within a tenant, every published model that shares a domain
-- code must present the SAME normalized, non-empty domainLabel. Two different model_ids in the same
-- domain each take their own (tenant,'model',model_id) advisory lock, so an app-side read-then-write
-- check could let two concurrent publications both pass and then both insert. Enforcement therefore
-- lives in publish_model_version itself, serialized by an additional per-(tenant,'domain',<domain>)
-- advisory lock in the SAME 'model' lock family. The domain lock is acquired only here and always
-- AFTER the existing model lock, so it introduces no new lock-order cycle relative to the delivery
-- SNAP/IDEM/GOLD orders. The conflict is raised BEFORE any model_version row, audit_event, or
-- outbox_event is written, so a rejected publication has no side effect.
--
-- A legacy model without presentation carries no domainLabel and neither constrains nor is
-- constrained by this check; it keeps publishing unchanged and receives a generic read-path fallback.
--
-- CREATE OR REPLACE preserves the existing EXECUTE grants established in V0003.

CREATE OR REPLACE FUNCTION mdm_api.publish_model_version(
  p_tenant_id uuid,
  p_actor_id text,
  p_request_id uuid,
  p_correlation_id uuid,
  p_idempotency_key uuid,
  p_model_id text,
  p_base_version bigint,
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
  v_definition jsonb;
  v_checksum text;
  v_latest bigint;
  v_existing_hash text;
  v_existing_id uuid;
  v_request_hash text;
  v_domain text;
  v_domain_label text;
  v_conflict_model text;
  v_conflict_label text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  v_request_hash := encode(digest(concat_ws('|', 'publish-model-version', p_model_id, p_base_version), 'sha256'), 'hex');

  SELECT request_hash, result_id INTO v_existing_hash, v_existing_id
    FROM mdm_delivery.command_receipt
   WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_hash <> v_request_hash THEN
      RAISE EXCEPTION 'idempotency key reused with different request' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing_id;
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

  -- Domain-label consistency: a model that declares a presentation domainLabel must agree, after
  -- normalization, with every other published model in the same domain of this tenant. Serialized
  -- by a per-(tenant,'domain',<domain>) advisory lock so concurrent first-publishers in a domain
  -- cannot both slip past the check. Raised before any write, so no partial side effect occurs.
  v_domain := v_definition->>'domain';
  v_domain_label := v_definition->'presentation'->>'domainLabel';
  IF v_domain_label IS NOT NULL AND btrim(v_domain_label) <> '' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'domain', v_domain), 0));
    SELECT conflicting.model_id, conflicting.label
      INTO v_conflict_model, v_conflict_label
      FROM (
        SELECT DISTINCT ON (mv.model_id)
               mv.model_id,
               mv.definition->'presentation'->>'domainLabel' AS label
          FROM mdm_control.model_version mv
         WHERE mv.tenant_id = p_tenant_id
           AND mv.status = 'published'
           AND mv.model_id <> p_model_id
           AND mv.definition->>'domain' = v_domain
         ORDER BY mv.model_id, mv.version DESC
      ) conflicting
     WHERE conflicting.label IS NOT NULL
       AND lower(btrim(regexp_replace(conflicting.label, '\s+', ' ', 'g')))
           <> lower(btrim(regexp_replace(v_domain_label, '\s+', ' ', 'g')))
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'domain % presentation label conflict: model % publishes ''%'' which differs from ''%''',
        v_domain, v_conflict_model, v_conflict_label, v_domain_label
        USING ERRCODE = '23514';
    END IF;
  END IF;

  v_version := v_latest + 1;
  v_id := gen_random_uuid();
  INSERT INTO mdm_control.model_version(id, tenant_id, model_id, version, definition, checksum, status, created_at, created_by)
  VALUES (v_id, p_tenant_id, p_model_id, v_version, v_definition, v_checksum, 'published', transaction_timestamp(), p_actor_id);

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'model.published', 'model', v_id, p_base_version, v_version, p_reason, transaction_timestamp(), p_request_id, p_correlation_id, jsonb_build_object('modelId', p_model_id));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'model.published.v1', 'model', v_id, v_version, transaction_timestamp(), p_correlation_id, p_request_id, jsonb_build_object('modelId', p_model_id, 'version', v_version));

  INSERT INTO mdm_delivery.command_receipt(idempotency_key, tenant_id, request_hash, command_type, result_id, received_at)
  VALUES (p_idempotency_key, p_tenant_id, v_request_hash, 'publish-model-version', v_id, transaction_timestamp());
  RETURN v_id;
END
$function$;
