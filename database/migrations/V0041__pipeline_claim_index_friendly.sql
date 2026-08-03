-- =====================================================================
-- V0041 — the pipeline claim and the observability aggregates stop walking the
-- whole outbox on every tick.
--
-- WHY. V0040 routed claim_pipeline_events, ops_pipeline_backlog and
-- ops_pipeline_quarantine through mdm_delivery.pipeline_event_state. That view is
-- the right SEMANTIC authority — one definition of the state machine, which is
-- what stopped the claim predicate and the backlog gauge from drifting apart —
-- but it is the wrong EXECUTION shape for a hot loop. Its `state` column is a
-- CASE over aggregates from three LATERAL subqueries per (event, consumer), so it
-- is neither sargable nor pushdown-friendly: with ORDER BY occurred_at LIMIT n
-- and an EMPTY queue the planner evaluates the full state machine for EVERY event
-- in the outbox before concluding there is nothing to claim.
--
-- Measured on a 250 340-event certification corpus with backlog = 0:
--     claim_pipeline_events('matching', …, 25)  ->  566 ms, shared hit=576 847
--     five consecutive claims: matching ~726 ms, golden ~1022 ms, publication ~924 ms
-- The worker polls every 2 s and issues three claims per tick, i.e. ~2.7 s of
-- database CPU per 2 s of wall clock. It never catches up, so an IDLE pipeline
-- pins a core indefinitely. That is a product defect, not a benchmark artefact: a
-- single-host pilot is expected to sit idle most of the time.
--
-- WHAT. The three hot functions get index-friendly bodies that are SEMANTICALLY
-- IDENTICAL to the view, expressed as anti-joins the planner can satisfy from the
-- V0001 unique index (tenant_id, event_id, consumer, attempt) plus the partial
-- index added below:
--
--   * "already delivered" and "currently quarantined" become NOT EXISTS probes
--     that eliminate almost every row of a converged corpus immediately — exactly
--     the cost profile the pre-V0040 anti-join had;
--   * the backoff due-time — the only genuinely expensive part — is evaluated
--     ONLY for the few rows that survive those two probes;
--   * ops_pipeline_backlog needs no due-time at all: backlog is "pending OR
--     waiting", i.e. simply "not terminal", so the expensive term disappears.
--
-- mdm_delivery.pipeline_event_state and pipeline_quarantine are UNCHANGED and stay
-- the readable definition of the state machine: the operator inventory and the
-- redrive precondition read them by primary key, where the LATERALs cost nothing.
-- The V0040 oracle asserts the two agree, and it keeps doing so.
--
-- Nothing is mutated: this migration adds one index and replaces three function
-- bodies. No table, column, policy or grant changes.
-- =====================================================================

SET search_path = pg_catalog;

-- Makes "has this consumer already delivered this event?" an index probe instead
-- of a heap filter. On a converged corpus that single test eliminates nearly every
-- candidate row, which is what returns the claim to constant-ish cost.
CREATE INDEX idx_delivery_attempt_delivered
  ON mdm_delivery.delivery_attempt (tenant_id, event_id, consumer)
  WHERE status = 'delivered';

-- =====================================================================
-- 1. claim_pipeline_events — same signature, same guard block (verify-invariants
--    greps this prosrc for 'consumer_event_policy' and 'is not permitted to claim').
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.claim_pipeline_events(p_consumer text, p_event_types text[], p_limit integer)
RETURNS TABLE (event_id uuid, tenant_id uuid, event_type text, aggregate_type text, aggregate_id uuid, aggregate_version bigint, occurred_at timestamptz, correlation_id uuid, causation_id uuid, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
BEGIN
  -- Consumer must be a known, server-registered consumer.
  IF NOT EXISTS (SELECT 1 FROM mdm_delivery.consumer_event_policy WHERE consumer = p_consumer) THEN
    RAISE EXCEPTION 'unknown pipeline consumer %', p_consumer USING ERRCODE = '22023';
  END IF;
  IF p_event_types IS NULL OR array_length(p_event_types, 1) IS NULL THEN
    RAISE EXCEPTION 'event types are required' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'invalid claim request' USING ERRCODE = '22023';
  END IF;
  -- Arbitrary consumer->eventTypes is forbidden: requested types must be a subset of
  -- the server policy for this consumer.
  IF EXISTS (
    SELECT 1 FROM unnest(p_event_types) AS req(t)
     WHERE NOT EXISTS (SELECT 1 FROM mdm_delivery.consumer_event_policy p WHERE p.consumer = p_consumer AND p.event_type = req.t)
  ) THEN
    RAISE EXCEPTION 'consumer % is not permitted to claim the requested event types', p_consumer USING ERRCODE = '42501';
  END IF;

  -- V0041: state='pending' from mdm_delivery.pipeline_event_state, written out as
  -- anti-joins. The three terms are ordered by how much they eliminate and by how
  -- much they cost, cheapest first.
  RETURN QUERY
  SELECT o.event_id, o.tenant_id, o.event_type, o.aggregate_type, o.aggregate_id, o.aggregate_version,
         o.occurred_at, o.correlation_id, o.causation_id, o.payload
    FROM mdm_delivery.outbox_event o
   WHERE o.event_type = ANY (p_event_types)
     -- (1) 'delivered' is absolutely terminal and watermark-independent: no redrive
     -- row can re-open a consumer that already completed the event. Index probe.
     AND NOT EXISTS (
       SELECT 1 FROM mdm_delivery.delivery_attempt a
        WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id
          AND a.consumer = p_consumer AND a.status = 'delivered'
     )
     -- (2) currently quarantined — a dead-lettered attempt that no later redrive
     -- watermark has re-opened. Identical to mdm_delivery.pipeline_quarantine's
     -- predicate, and it needs no max() over the watermark table.
     AND NOT EXISTS (
       SELECT 1 FROM mdm_delivery.delivery_attempt a
        WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id
          AND a.consumer = p_consumer AND a.status = 'dead-lettered'
          AND NOT EXISTS (
            SELECT 1 FROM mdm_delivery.delivery_redrive r
             WHERE r.tenant_id = a.tenant_id AND r.event_id = a.event_id
               AND r.consumer = a.consumer AND r.after_attempt >= a.attempt
          )
     )
     -- (3) serving a backoff interval. The only expensive term, and by construction
     -- it is evaluated only for rows that survived (1) and (2) — on a converged
     -- corpus that is a handful of rows rather than the whole outbox.
     AND NOT EXISTS (
       SELECT 1
         FROM (
           SELECT (array_agg(a.attempted_at ORDER BY a.attempt DESC))[1] AS last_at,
                  count(*) FILTER (WHERE a.status = 'retryable-failure') AS failures
             FROM mdm_delivery.delivery_attempt a
            WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id
              AND a.consumer = p_consumer
              AND a.attempt > coalesce((SELECT max(r.after_attempt) FROM mdm_delivery.delivery_redrive r
                                         WHERE r.tenant_id = o.tenant_id AND r.event_id = o.event_id
                                           AND r.consumer = p_consumer), 0)
         ) h
        WHERE h.last_at IS NOT NULL
          AND h.last_at + mdm_delivery.pipeline_retry_delay(p_consumer, h.failures::integer) > clock_timestamp()
     )
   ORDER BY o.occurred_at, o.event_id
   LIMIT p_limit
     FOR UPDATE OF o SKIP LOCKED;
END
$function$;

-- =====================================================================
-- 2. ops_pipeline_backlog — outstanding work is "not terminal", so the backoff
--    term is not merely cheap here, it is absent. OpsMetrics calls this every
--    15 s on its own scheduler, which made it the second hot loop.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.ops_pipeline_backlog()
RETURNS TABLE(consumer text, backlog_count bigint, oldest_age_seconds double precision)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
  SELECT p.consumer,
         count(o.event_id)::bigint AS backlog_count,
         coalesce(max(extract(epoch FROM (clock_timestamp() - o.occurred_at))), 0)::double precision AS oldest_age_seconds
    FROM (SELECT DISTINCT cep.consumer FROM mdm_delivery.consumer_event_policy cep) p
    LEFT JOIN mdm_delivery.outbox_event o
      ON o.event_type IN (SELECT cep.event_type FROM mdm_delivery.consumer_event_policy cep WHERE cep.consumer = p.consumer)
     AND NOT EXISTS (
           SELECT 1 FROM mdm_delivery.delivery_attempt a
            WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id
              AND a.consumer = p.consumer AND a.status = 'delivered'
         )
     AND NOT EXISTS (
           SELECT 1 FROM mdm_delivery.delivery_attempt a
            WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id
              AND a.consumer = p.consumer AND a.status = 'dead-lettered'
              AND NOT EXISTS (
                SELECT 1 FROM mdm_delivery.delivery_redrive r
                 WHERE r.tenant_id = a.tenant_id AND r.event_id = a.event_id
                   AND r.consumer = a.consumer AND r.after_attempt >= a.attempt
              )
         )
   GROUP BY p.consumer
   ORDER BY p.consumer;
$function$;

-- =====================================================================
-- 3. ops_pipeline_quarantine — driven FROM the attempt log rather than from the
--    outbox. Quarantine and retry counts are properties of a small set of events
--    that have actually failed, so scanning 250k outbox rows to find a handful
--    was the wrong direction of travel.
-- =====================================================================
CREATE OR REPLACE FUNCTION mdm_api.ops_pipeline_quarantine()
RETURNS TABLE(consumer text, quarantined_events bigint, oldest_quarantined_seconds double precision, retrying_events bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
  SELECT p.consumer,
         (SELECT count(*) FROM mdm_delivery.pipeline_quarantine q WHERE q.consumer = p.consumer)::bigint,
         (SELECT coalesce(max(extract(epoch FROM (clock_timestamp() - q.quarantined_at))), 0)
            FROM mdm_delivery.pipeline_quarantine q WHERE q.consumer = p.consumer)::double precision,
         -- Events that have already failed at least once and are still actionable.
         -- Enumerated from the failures themselves (a small set), then filtered by
         -- the same two terminal anti-joins the claim uses.
         (SELECT count(*) FROM (
             SELECT DISTINCT a.tenant_id, a.event_id
              FROM mdm_delivery.delivery_attempt a
             WHERE a.consumer = p.consumer AND a.status = 'retryable-failure'
               AND a.attempt > coalesce((SELECT max(r.after_attempt)
                                           FROM mdm_delivery.delivery_redrive r
                                          WHERE r.tenant_id = a.tenant_id
                                            AND r.event_id = a.event_id
                                            AND r.consumer = a.consumer), 0)
               AND NOT EXISTS (
                 SELECT 1 FROM mdm_delivery.delivery_attempt d
                  WHERE d.tenant_id = a.tenant_id AND d.event_id = a.event_id
                    AND d.consumer = a.consumer AND d.status = 'delivered'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM mdm_delivery.delivery_attempt q
                  WHERE q.tenant_id = a.tenant_id AND q.event_id = a.event_id
                    AND q.consumer = a.consumer AND q.status = 'dead-lettered'
                    AND NOT EXISTS (
                      SELECT 1 FROM mdm_delivery.delivery_redrive r
                       WHERE r.tenant_id = q.tenant_id AND r.event_id = q.event_id
                         AND r.consumer = q.consumer AND r.after_attempt >= q.attempt
                    )
               )
          ) s)::bigint
    FROM (SELECT DISTINCT cep.consumer FROM mdm_delivery.consumer_event_policy cep) p
   ORDER BY p.consumer;
$function$;
