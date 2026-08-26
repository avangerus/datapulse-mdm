-- PROPOSED W5 migration (not installed in the default stack until the owner
-- authorizes the pgvector database image change, T24). The acceptance stack
-- mounts this file after database/migrations and runs the pgvector-enabled image.

SET search_path = pg_catalog;

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE mdm_control.embedding_model (
  id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{1,62}$'),
  tenant_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  dims integer NOT NULL CHECK (dims > 0),
  status text NOT NULL CHECK (status IN ('active', 'deprecated')),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE (tenant_id, id, version)
);

ALTER TABLE mdm_control.embedding_model ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_control.embedding_model FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_control.embedding_model
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE TABLE mdm_data.embedding (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_record_id uuid NOT NULL,
  source_record_version_id uuid NOT NULL,
  model_id text NOT NULL,
  model_version bigint NOT NULL,
  vector vector(384) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE (tenant_id, source_record_id, model_id, model_version)
);

ALTER TABLE mdm_data.embedding ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_data.embedding FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_data.embedding
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());

CREATE INDEX idx_embedding_ann ON mdm_data.embedding
  USING hnsw (vector vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX idx_embedding_lookup ON mdm_data.embedding (tenant_id, model_id, model_version);

GRANT SELECT ON mdm_data.embedding TO app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON mdm_data.embedding TO app_owner;
GRANT SELECT, INSERT, UPDATE ON mdm_control.embedding_model TO app_owner;

-- Upsert the current embedding for a source record (idempotent by natural key).
CREATE FUNCTION mdm_api.upsert_embedding(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_source_record_id uuid, p_source_record_version_id uuid, p_model_id text, p_model_version bigint, p_vector jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data
AS $function$
DECLARE
  v_id uuid;
BEGIN
  IF p_actor_id IS NULL OR p_source_record_id IS NULL OR p_model_id IS NULL
     OR p_vector IS NULL OR jsonb_array_length(p_vector) = 0 THEN
    RAISE EXCEPTION 'embedding arguments are required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  PERFORM set_config('datapulse.actor_id', p_actor_id, true);
  SELECT id INTO v_id FROM mdm_data.embedding
   WHERE tenant_id = p_tenant_id AND source_record_id = p_source_record_id
     AND model_id = p_model_id AND model_version = p_model_version;
  IF v_id IS NULL THEN
    v_id := gen_random_uuid();
    INSERT INTO mdm_data.embedding(
      id, tenant_id, source_record_id, source_record_version_id,
      model_id, model_version, vector, created_at)
    VALUES (
      v_id, p_tenant_id, p_source_record_id, p_source_record_version_id,
      p_model_id, p_model_version,
      (SELECT array_agg((elem #>> '{}')::real) FROM jsonb_array_elements(p_vector) elem)::vector,
      transaction_timestamp());
  ELSE
    UPDATE mdm_data.embedding
       SET source_record_version_id = p_source_record_version_id, vector = p_vector::vector
     WHERE id = v_id;
  END IF;
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION mdm_api.upsert_embedding(uuid, text, uuid, uuid, uuid, uuid, uuid, text, bigint, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.upsert_embedding(uuid, text, uuid, uuid, uuid, uuid, uuid, text, bigint, jsonb) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.upsert_embedding(uuid, text, uuid, uuid, uuid, uuid, uuid, text, bigint, jsonb) TO app_owner;
ALTER FUNCTION mdm_api.upsert_embedding(uuid, text, uuid, uuid, uuid, uuid, uuid, text, bigint, jsonb) OWNER TO app_owner;

-- ANN candidates: nearest source records by cosine distance for one model version.
CREATE FUNCTION mdm_api.semantic_candidates(
  p_tenant_id uuid, p_entity_type text, p_model_id text, p_model_version bigint, p_vector jsonb, p_limit integer)
RETURNS TABLE(
  source_record_id uuid,
  source_record_version_id uuid,
  source_system text,
  normalized_payload jsonb,
  distance double precision)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data
AS $function$
  SELECT e.source_record_id, srv.id, r.source_system, srv.normalized_payload,
         (e.vector <=> (SELECT array_agg((elem #>> '{}')::real) FROM jsonb_array_elements(p_vector) elem)::vector) AS distance
    FROM mdm_data.embedding e
    JOIN mdm_data.source_record r
      ON r.tenant_id = e.tenant_id AND r.id = e.source_record_id
    JOIN mdm_data.source_record_version srv
      ON srv.tenant_id = r.tenant_id AND srv.source_record_id = r.id
     AND srv.version = (
           SELECT max(v2.version) FROM mdm_data.source_record_version v2
            WHERE v2.tenant_id = r.tenant_id AND v2.source_record_id = r.id)
   WHERE e.tenant_id = p_tenant_id
     AND e.model_id = p_model_id AND e.model_version = p_model_version
     AND r.canonical_entity_type = p_entity_type
   ORDER BY e.vector <=>
     (SELECT array_agg((elem #>> '{}')::real) FROM jsonb_array_elements(p_vector) elem)::vector
   LIMIT p_limit;
$function$;

REVOKE ALL ON FUNCTION mdm_api.semantic_candidates(uuid, text, text, bigint, jsonb, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.semantic_candidates(uuid, text, text, bigint, jsonb, integer) TO app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.semantic_candidates(uuid, text, text, bigint, jsonb, integer) TO app_worker;
GRANT EXECUTE ON FUNCTION mdm_api.semantic_candidates(uuid, text, text, bigint, jsonb, integer) TO app_admin;
GRANT EXECUTE ON FUNCTION mdm_api.semantic_candidates(uuid, text, text, bigint, jsonb, integer) TO app_owner;
ALTER FUNCTION mdm_api.semantic_candidates(uuid, text, text, bigint, jsonb, integer) OWNER TO app_owner;
