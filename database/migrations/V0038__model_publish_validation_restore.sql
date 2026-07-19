-- P2-I3-CLOSEOUT S1 correction: V0037's CREATE OR REPLACE publish_model_version was based on the
-- ORIGINAL V0003 body and silently dropped every hardening added by later migrations:
--   * V0015 identity contract: mdm_api.assert_caller_identity (the V0003 body self-set the session
--     GUCs instead of asserting them -- an identity-bypass regression);
--   * V0014 lock-first idempotency: mdm_api.idem_hash / begin_idempotent / finish_idempotent
--     (V0003 used the pre-audit command_receipt read-then-insert path);
--   * fail-closed model validations (last consolidated in V0016 C5): transitions must reference a
--     declared approval policy, lifecycle guards come from a closed registry, blocking quality rules
--     come from a closed kind registry, and a lifecycle with transitions requires approval policies.
-- database/verify-invariants.sql:420 caught the loss ("publish_model_version must reject transitions
-- referencing an undeclared approval policy"). Migrations are append-only, so this migration restores
-- the FULL correct body: the complete V0016 body plus V0037's domain-label publication invariant.
--
-- The V0037 domain-label invariant (kept, unchanged in semantics): within a tenant, every published
-- model that shares a domain code must present the SAME normalized, non-empty presentation.domainLabel.
-- Serialized by a per-(tenant,'domain',<domain>) advisory xact lock in the same 'model' family,
-- acquired only here and always AFTER the per-(tenant,'model',model_id) lock, so no new lock-order
-- cycle relative to the delivery SNAP/IDEM/GOLD orders. The conflict raises BEFORE any model_version /
-- audit_event / outbox_event write. A legacy model without presentation neither constrains nor is
-- constrained by the check.
--
-- CREATE OR REPLACE preserves the existing EXECUTE grants established in V0003.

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
  v_domain text;
  v_domain_label text;
  v_conflict_model text;
  v_conflict_label text;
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

  -- V0037 domain-label consistency: a model that declares a presentation domainLabel must agree,
  -- after normalization, with every other published model in the same domain of this tenant.
  -- Serialized by a per-(tenant,'domain',<domain>) advisory lock so concurrent first-publishers in a
  -- domain cannot both slip past the check. Raised before any write, so no partial side effect.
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

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_request_hash, 'publish-model-version', v_id);
  RETURN v_id;
END
$function$;
