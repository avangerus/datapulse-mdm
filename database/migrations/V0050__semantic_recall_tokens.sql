-- V0050 — local, deterministic semantic recall index (P3-C1 AI-ready layer).
--
-- The matching worker tokenizes matching-significant text with a versioned local n-gram model
-- (no external calls) and stores the current tokens per source record in an inverted index.
-- Candidate recall then includes records sharing at least one token even when blocking keys miss
-- (typos, transliteration, word order). The token model is versioned as a rule; replacing tokens
-- for a model version is a managed operation, never a silent drift.

SET search_path = pg_catalog;

CREATE TABLE mdm_data.source_semantic_token (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_record_id uuid NOT NULL,
  token text NOT NULL CHECK (btrim(token) <> ''),
  model_version text NOT NULL CHECK (model_version ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  created_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_record_id, token, model_version),
  FOREIGN KEY (tenant_id, source_record_id) REFERENCES mdm_data.source_record (tenant_id, id)
);

ALTER TABLE mdm_data.source_semantic_token ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.source_semantic_token FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.source_semantic_token
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE INDEX idx_source_semantic_token_lookup
  ON mdm_data.source_semantic_token (tenant_id, token, source_record_id);

GRANT SELECT, INSERT, DELETE ON mdm_data.source_semantic_token TO app_owner;
GRANT SELECT ON mdm_data.source_semantic_token TO app_runtime;

-- ---------------------------------------------------------------------------
-- Replace semantic tokens for one source record + model version (worker-called).
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.replace_semantic_tokens(
  p_tenant_id uuid, p_actor_id text, p_source_record_id uuid, p_model_version text, p_tokens text[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_model_version !~ '^[a-z0-9][a-z0-9-]{0,63}$' THEN
    RAISE EXCEPTION 'actor and model version are required' USING ERRCODE = '22023';
  END IF;
  IF p_tokens IS NULL OR array_length(p_tokens, 1) IS NULL THEN
    RAISE EXCEPTION 'token list is required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);

  IF NOT EXISTS (
    SELECT 1 FROM mdm_data.source_record
     WHERE tenant_id = p_tenant_id AND id = p_source_record_id
  ) THEN
    RAISE EXCEPTION 'source record % does not exist', p_source_record_id USING ERRCODE = '22023';
  END IF;

  DELETE FROM mdm_data.source_semantic_token
   WHERE tenant_id = p_tenant_id AND source_record_id = p_source_record_id AND model_version = p_model_version;

  INSERT INTO mdm_data.source_semantic_token(id, tenant_id, source_record_id, token, model_version, created_at)
  SELECT gen_random_uuid(), p_tenant_id, p_source_record_id, token, p_model_version, transaction_timestamp()
    FROM unnest(p_tokens) AS token
   WHERE btrim(token) <> '';

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, p_actor_id, 'service', 'semantic-tokens.replaced', 'source-record', p_source_record_id, 1, 'semantic recall tokens replaced', transaction_timestamp(), gen_random_uuid(), gen_random_uuid(),
          jsonb_build_object('modelVersion', p_model_version, 'tokenCount', cardinality(p_tokens)));

  INSERT INTO mdm_delivery.outbox_event(event_id, tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, causation_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'semantic-tokens.replaced.v1', 'source-record', p_source_record_id, 1, transaction_timestamp(), gen_random_uuid(), gen_random_uuid(),
          jsonb_build_object('sourceRecordId', p_source_record_id, 'modelVersion', p_model_version));
END
$function$;

-- ---------------------------------------------------------------------------
-- Candidate recall: records of the same canonical type sharing any current token.
-- ---------------------------------------------------------------------------
CREATE FUNCTION mdm_api.semantic_candidates(
  p_tenant_id uuid, p_source_record_id uuid, p_entity_type text, p_tokens text[], p_limit integer)
RETURNS TABLE(source_record_id uuid, shared_tokens bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
  SELECT t.source_record_id, count(DISTINCT t.token)::bigint AS shared_tokens
    FROM mdm_data.source_semantic_token t
    JOIN mdm_data.source_record r
      ON r.tenant_id = t.tenant_id AND r.id = t.source_record_id
   WHERE t.tenant_id = p_tenant_id
     AND r.canonical_entity_type = p_entity_type
     AND t.token = ANY(p_tokens)
     AND t.source_record_id <> p_source_record_id
   GROUP BY t.source_record_id
   ORDER BY shared_tokens DESC
   LIMIT p_limit;
$function$;

REVOKE ALL ON FUNCTION mdm_api.replace_semantic_tokens(uuid, text, uuid, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.replace_semantic_tokens(uuid, text, uuid, text, text[]) TO app_runtime;
REVOKE ALL ON FUNCTION mdm_api.semantic_candidates(uuid, uuid, text, text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.semantic_candidates(uuid, uuid, text, text[], integer) TO app_runtime;

ALTER FUNCTION mdm_api.replace_semantic_tokens(uuid, text, uuid, text, text[]) OWNER TO app_owner;
ALTER FUNCTION mdm_api.semantic_candidates(uuid, uuid, text, text[], integer) OWNER TO app_owner;
