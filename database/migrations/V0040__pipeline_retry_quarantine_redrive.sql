-- =====================================================================
-- V0040 — bounded event retry, terminal quarantine and explicit redrive for the
-- pipeline outbox.
--
-- WHY. V0014's claim predicate excludes an event only when a 'delivered' or
-- 'dead-lettered' attempt exists, and the worker's generic drain path writes
-- 'retryable-failure' for EVERY RuntimeException. Two of the three consumers
-- (matching, golden) therefore have no terminal path at all: an event whose
-- handler fails DETERMINISTICALLY is re-claimed every tick for ever. Backlog
-- never converges, the oldest-age alert stays pinned by one bad record, and the
-- only way out is a hand-written 'dead-lettered' row in psql — an operator
-- applying by hand exactly the quarantine the product knows how to express but
-- never applies by itself.
--
-- WHAT.
--   1. An append-only failure CLASS on delivery_attempt, so a database outage
--      cannot spend the budget that belongs to a bad event. Unknown and
--      infrastructure failures remain retryable and observable.
--   2. ONE semantic authority — mdm_delivery.pipeline_event_state — for the
--      per (tenant, event, consumer) state machine. V0039 tried to keep the
--      claim predicate and the backlog predicate "byte-identical" and said so
--      in a comment; comments do not survive refactors, a shared view does.
--   3. Budget, backoff and event terminality enforced INSIDE record_delivery_attempt,
--      the sole write path. The caller reports what happened; the database
--      decides whether that is terminal. A caller asking for 'dead-lettered'
--      before the budget is spent is DOWNGRADED — that is what makes a redrive
--      safe against a stale in-flight worker, and what stops a buggy worker
--      from burying a healthy event.
--   4. An append-only, authority-bound, audited redrive watermark.
--
-- No business history is mutated: no UPDATE, no backfill. Every state is DERIVED
-- from the append-only log, so V0001..V0039 rows are untouched and a populated
-- V0039 -> V0040 upgrade changes zero rows. V0042 adds only an ephemeral claim
-- fence; it is not delivery history.
--
-- UPGRADE SAFETY / FROZEN-PROBE NOTE. tools/ops-v0039-upgrade.mjs:37 computes
-- its "everything before V0039" set as ALL.filter(f => !/^V0039__/) — which
-- excludes ONLY V0039 rather than everything after V0038. That probe's phase 2
-- therefore applies this file BEFORE V0039 and then applies V0039 on top, where
-- V0039's plain CREATE FUNCTION would collide (42723) with a function this file
-- had already replaced. The probe and its sha pin are frozen artifacts, so the
-- two V0039-owned replacements below are guarded on the function already
-- existing. In every real ordering (fresh install and production upgrade alike)
-- V0039 runs first and the replacement always happens; only the probe's
-- artificial ordering skips it, and there it certifies V0039's own bodies, which
-- is what that probe is for. The ordering defect itself is corrected out of band
-- through tools/proposed/, not by weakening this migration.
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. Failure classification on the append-only attempt log.
--    NOT VALID: new rows are enforced, the existing immutable log is neither
--    rewritten nor long-locked.
-- =====================================================================
ALTER TABLE mdm_delivery.delivery_attempt
  ADD COLUMN failure_class text;

ALTER TABLE mdm_delivery.delivery_attempt
  ADD CONSTRAINT delivery_attempt_failure_class
  CHECK (
    (status = 'delivered' AND failure_class IS NULL)
    OR (status <> 'delivered' AND (failure_class IS NULL OR failure_class IN ('event', 'infrastructure')))
  ) NOT VALID;

-- The quarantine inventory is driven from this tiny set instead of a scan of
-- outbox_event.
CREATE INDEX idx_delivery_attempt_quarantine
  ON mdm_delivery.delivery_attempt (tenant_id, consumer, attempted_at DESC)
  WHERE status = 'dead-lettered';

-- =====================================================================
-- 2. Retry policy. Deliberately functions and not a configuration table: a
--    budget that can only be changed by a migration cannot be weakened at
--    runtime (the V0030/V0031 retention-floor precedent).
--
--    publication keeps its V0014-era budget of 8 AND a zero delay. Its retry
--    schedule is part of already-certified P3-I3 delivery evidence; giving it
--    real backoff here would silently re-time that evidence, which is a
--    separate change requiring its own certification.
-- =====================================================================
CREATE FUNCTION mdm_delivery.pipeline_retry_budget(p_consumer text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $function$
  SELECT CASE p_consumer WHEN 'publication' THEN 8 ELSE 6 END;
$function$;

CREATE FUNCTION mdm_delivery.pipeline_retry_delay(p_consumer text, p_failures integer)
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $function$
  SELECT CASE
           WHEN p_consumer = 'publication' THEN make_interval(secs => 0)
           ELSE make_interval(secs => least(30.0,
                  2.0 * power(2.0, least(greatest(coalesce(p_failures, 0), 1), 20) - 1))::double precision)
         END;
$function$;

REVOKE ALL ON FUNCTION mdm_delivery.pipeline_retry_budget(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mdm_delivery.pipeline_retry_delay(text, integer) FROM PUBLIC;

-- =====================================================================
-- 3. Redrive watermark: append-only, tenant-scoped, audited by its command.
--    The watermark is an ATTEMPT NUMBER, never a timestamp — attempt is
--    monotone per triple and unique, so "after this attempt" is unambiguous
--    under any clock behaviour.
-- =====================================================================
CREATE TABLE mdm_delivery.delivery_redrive (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  consumer text NOT NULL CHECK (btrim(consumer) <> ''),
  after_attempt integer NOT NULL CHECK (after_attempt > 0),
  requested_by text NOT NULL CHECK (btrim(requested_by) <> ''),
  requested_role text NOT NULL CHECK (btrim(requested_role) <> ''),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  requested_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, event_id, consumer, after_attempt),
  FOREIGN KEY (tenant_id, event_id) REFERENCES mdm_delivery.outbox_event (tenant_id, event_id)
);
ALTER TABLE mdm_delivery.delivery_redrive ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.delivery_redrive FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.delivery_redrive
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());
CREATE TRIGGER immutable_delivery_redrive
  BEFORE UPDATE OR DELETE ON mdm_delivery.delivery_redrive
  FOR EACH ROW EXECUTE FUNCTION mdm_security.reject_mutation();

-- "delivered is absolutely terminal" enforced at the table, independent of any
-- function: no writer — including a restore script or a future migration that
-- never read this design — can re-open a consumer that already completed.
CREATE FUNCTION mdm_delivery.reject_redrive_of_delivered()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_delivery
AS $function$
BEGIN
  IF EXISTS (SELECT 1 FROM mdm_delivery.delivery_attempt a
              WHERE a.tenant_id = NEW.tenant_id AND a.event_id = NEW.event_id
                AND a.consumer = NEW.consumer AND a.status = 'delivered') THEN
    RAISE EXCEPTION 'consumer % already delivered event %; a redrive would re-run a completed delivery',
      NEW.consumer, NEW.event_id USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$function$;
CREATE TRIGGER delivery_redrive_never_reruns_delivered
  BEFORE INSERT ON mdm_delivery.delivery_redrive
  FOR EACH ROW EXECUTE FUNCTION mdm_delivery.reject_redrive_of_delivered();

GRANT SELECT ON mdm_delivery.delivery_redrive TO app_runtime;

-- =====================================================================
-- 4. The one state machine.
--
--    security_invoker: inside the SECURITY DEFINER worker functions this runs
--    as the owner (cross-tenant, RLS bypassed — identical to what V0014 and
--    V0039 do today); read directly by app_runtime it is tenant-scoped by the
--    existing tenant_isolation policies on the base tables. One definition,
--    two correct scopes, no SECURITY DEFINER body that can forget a tenant
--    check.
-- =====================================================================
CREATE VIEW mdm_delivery.pipeline_event_state
WITH (security_invoker = true) AS
SELECT o.tenant_id,
       o.event_id,
       o.event_type,
       o.occurred_at,
       p.consumer,
       coalesce(w.after_attempt, 0)  AS redriven_after_attempt,
       coalesce(h.attempts, 0)       AS attempts,
       coalesce(h.failures, 0)       AS failures,
       coalesce(h.event_failures, 0) AS event_failures,
       h.last_attempt_at,
       h.last_error_code,
       h.last_failure_class,
       d.delivered_at,
       CASE
         WHEN d.delivered_at IS NOT NULL      THEN 'delivered'
         WHEN coalesce(h.dead_letters, 0) > 0 THEN 'quarantined'
         WHEN h.last_attempt_at IS NULL       THEN 'pending'
         WHEN h.last_attempt_at
              + mdm_delivery.pipeline_retry_delay(p.consumer, h.failures::integer) > clock_timestamp()
                                              THEN 'waiting'
         ELSE 'pending'
       END AS state,
       CASE
         WHEN h.last_attempt_at IS NULL THEN o.occurred_at
         ELSE h.last_attempt_at + mdm_delivery.pipeline_retry_delay(p.consumer, h.failures::integer)
       END AS due_at
  FROM mdm_delivery.outbox_event o
  JOIN (SELECT DISTINCT cep.consumer, cep.event_type FROM mdm_delivery.consumer_event_policy cep) p
    ON p.event_type = o.event_type
  LEFT JOIN LATERAL (
        SELECT max(r.after_attempt) AS after_attempt
          FROM mdm_delivery.delivery_redrive r
         WHERE r.tenant_id = o.tenant_id AND r.event_id = o.event_id AND r.consumer = p.consumer
  ) w ON true
  -- 'delivered' is evaluated over the WHOLE history, deliberately IGNORING the
  -- watermark, so no redrive row from any path can make a completed consumer
  -- claimable again. This branch dominates every other one.
  LEFT JOIN LATERAL (
        SELECT min(a.attempted_at) AS delivered_at
          FROM mdm_delivery.delivery_attempt a
         WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id
           AND a.consumer = p.consumer AND a.status = 'delivered'
  ) d ON true
  LEFT JOIN LATERAL (
        SELECT count(*)                                                          AS attempts,
               count(*) FILTER (WHERE a.status = 'retryable-failure')            AS failures,
               count(*) FILTER (WHERE a.status = 'retryable-failure'
                                  AND a.failure_class = 'event') AS event_failures,
               count(*) FILTER (WHERE a.status = 'dead-lettered')                AS dead_letters,
               (array_agg(a.attempted_at  ORDER BY a.attempt DESC))[1]           AS last_attempt_at,
               (array_agg(a.error_code    ORDER BY a.attempt DESC))[1]           AS last_error_code,
               (array_agg(a.failure_class ORDER BY a.attempt DESC))[1]           AS last_failure_class
          FROM mdm_delivery.delivery_attempt a
         WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id
           AND a.consumer = p.consumer
           AND a.attempt > coalesce(w.after_attempt, 0)
  ) h ON true;

-- Index-driven operator inventory: semantically identical to
-- pipeline_event_state WHERE state = 'quarantined', but driven from the
-- dead-lettered set through idx_delivery_attempt_quarantine.
CREATE VIEW mdm_delivery.pipeline_quarantine
WITH (security_invoker = true) AS
SELECT DISTINCT ON (a.tenant_id, a.event_id, a.consumer)
       a.tenant_id,
       a.event_id,
       a.consumer,
       o.event_type,
       o.aggregate_type,
       o.aggregate_id,
       o.correlation_id,
       o.occurred_at,
       a.attempt      AS quarantined_at_attempt,
       a.attempted_at AS quarantined_at,
       a.error_code   AS last_error_code,
       a.failure_class AS failure_class,
       (SELECT count(*) FROM mdm_delivery.delivery_redrive r
         WHERE r.tenant_id = a.tenant_id AND r.event_id = a.event_id
           AND r.consumer = a.consumer)::integer AS redrive_count
  FROM mdm_delivery.delivery_attempt a
  JOIN mdm_delivery.outbox_event o
    ON o.tenant_id = a.tenant_id AND o.event_id = a.event_id
 WHERE a.status = 'dead-lettered'
   -- Delivery is absorbing. A stale worker may append a late failure after a
   -- success, but that failure is not an operator-actionable quarantine.
   AND NOT EXISTS (SELECT 1 FROM mdm_delivery.delivery_attempt d
                    WHERE d.tenant_id = a.tenant_id AND d.event_id = a.event_id
                      AND d.consumer = a.consumer AND d.status = 'delivered')
   AND NOT EXISTS (SELECT 1 FROM mdm_delivery.delivery_redrive r
                    WHERE r.tenant_id = a.tenant_id AND r.event_id = a.event_id
                      AND r.consumer = a.consumer AND r.after_attempt >= a.attempt)
 ORDER BY a.tenant_id, a.event_id, a.consumer, a.attempt DESC;

GRANT SELECT ON mdm_delivery.pipeline_quarantine TO app_runtime;

-- =====================================================================
-- 5. claim_pipeline_events — same signature, so CREATE OR REPLACE preserves the
--    worker-only grants that verify-invariants.sql pins. The guard block is
--    carried over verbatim: verify-invariants.sql greps this prosrc for both
--    'consumer_event_policy' and 'is not permitted to claim'.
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

  -- V0040: claimability is no longer an inline predicate. It is state='pending' in
  -- mdm_delivery.pipeline_event_state — the same view ops_pipeline_backlog and the
  -- operator inventory read, so the worker and the metric cannot drift apart. The
  -- view sits in a correlated EXISTS, so FOR UPDATE OF o still locks the outbox row
  -- and only that row.
  RETURN QUERY
  SELECT o.event_id, o.tenant_id, o.event_type, o.aggregate_type, o.aggregate_id, o.aggregate_version,
         o.occurred_at, o.correlation_id, o.causation_id, o.payload
    FROM mdm_delivery.outbox_event o
   WHERE o.event_type = ANY (p_event_types)
     AND EXISTS (
       SELECT 1 FROM mdm_delivery.pipeline_event_state s
        WHERE s.tenant_id = o.tenant_id AND s.event_id = o.event_id
          AND s.consumer = p_consumer AND s.state = 'pending'
     )
   ORDER BY o.occurred_at, o.event_id
   LIMIT p_limit
     FOR UPDATE OF o SKIP LOCKED;
END
$function$;

-- =====================================================================
-- 6. record_delivery_attempt — the sole write path, and now the place where
--    terminality is DERIVED.
--
--    The 6-argument form is a new overload WITHOUT a default: a defaulted sixth
--    argument would break verify-invariants.sql's regprocedure lookup of the
--    5-argument signature and make every existing 5-argument call ambiguous.
-- =====================================================================
CREATE FUNCTION mdm_api.record_delivery_attempt(
  p_tenant_id uuid, p_event_id uuid, p_consumer text, p_status text, p_error_code text, p_failure_class text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_id uuid;
  v_attempt integer;
  v_event_type text;
  v_correlation uuid;
  v_watermark integer;
  v_event_failures integer;
  v_budget integer;
  v_class text;
  v_status text;
BEGIN
  IF p_consumer IS NULL OR btrim(p_consumer) = '' OR p_status NOT IN ('delivered', 'retryable-failure', 'dead-lettered') THEN
    RAISE EXCEPTION 'invalid delivery attempt' USING ERRCODE = '22023';
  END IF;
  IF p_failure_class IS NOT NULL AND p_failure_class NOT IN ('event', 'infrastructure') THEN
    RAISE EXCEPTION 'unknown delivery failure class %', p_failure_class USING ERRCODE = '22023';
  END IF;
  -- Worker function (no actor identity): keeps self-setting the tenant GUC from its arg.
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  SELECT event_type, correlation_id INTO v_event_type, v_correlation
    FROM mdm_delivery.outbox_event WHERE tenant_id = p_tenant_id AND event_id = p_event_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown outbox event % for tenant %', p_event_id, p_tenant_id USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_delivery.consumer_event_policy WHERE consumer = p_consumer AND event_type = v_event_type) THEN
    RAISE EXCEPTION 'consumer % is not permitted to acknowledge event type %', p_consumer, v_event_type USING ERRCODE = '42501';
  END IF;

  -- Serial lock for this (tenant, event, consumer). SKIP LOCKED in the claim is NOT a
  -- lease — JdbcOutboxPort commits the claim transaction before the handler runs — so
  -- two workers could both compute max(attempt)+1, collide on the UNIQUE key, and have
  -- the loser's failure silently swallowed by the worker's acknowledge(). Harmless
  -- while retries were unbounded; fatal once the budget is derived from this log.
  -- Lock order (V0027 convention): this domain lock FIRST, begin_idempotent's per-key
  -- lock SECOND. This function takes only the first, so no cycle is constructible.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-attempt', p_event_id, p_consumer), 0));

  -- Delivery is absorbing. A late failure from a stale handler must not create a
  -- second terminal row or a quarantine that the canonical state can never redrive.
  IF EXISTS (SELECT 1 FROM mdm_delivery.delivery_attempt
              WHERE tenant_id = p_tenant_id AND event_id = p_event_id
                AND consumer = p_consumer AND status = 'delivered') THEN
    RETURN NULL;
  END IF;

  SELECT coalesce(max(after_attempt), 0) INTO v_watermark
    FROM mdm_delivery.delivery_redrive
   WHERE tenant_id = p_tenant_id AND event_id = p_event_id AND consumer = p_consumer;

  SELECT coalesce(max(attempt), 0) + 1 INTO v_attempt
    FROM mdm_delivery.delivery_attempt
   WHERE tenant_id = p_tenant_id AND event_id = p_event_id AND consumer = p_consumer;

  IF p_status = 'delivered' THEN
    -- Success is the one thing only the consumer can know; it is never derived and
    -- never downgraded.
    v_status := 'delivered';
    v_class := NULL;
  ELSE
    -- Fail open on an unclassified failure: only an explicit event-class failure spends the
    -- irreversible event budget. The worker's unclassified counter and backlog-age alert make
    -- classifier drift visible without burying business work.
    v_class := coalesce(p_failure_class, 'infrastructure');
    SELECT count(*) FILTER (WHERE status = 'retryable-failure' AND failure_class = 'event')
      INTO v_event_failures
      FROM mdm_delivery.delivery_attempt
     WHERE tenant_id = p_tenant_id AND event_id = p_event_id AND consumer = p_consumer
       AND attempt > v_watermark;
    v_budget := mdm_delivery.pipeline_retry_budget(p_consumer);
    IF v_class = 'event' AND v_event_failures + 1 >= v_budget THEN
      v_status := 'dead-lettered';
    ELSE
      v_status := 'retryable-failure';
    END IF;
  END IF;

  v_id := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_attempt(id, tenant_id, event_id, consumer, attempt, status, attempted_at, error_code, failure_class)
  VALUES (v_id, p_tenant_id, p_event_id, p_consumer, v_attempt, v_status, clock_timestamp(), p_error_code, v_class);

  IF v_status = 'dead-lettered' THEN
    -- Quarantine is a system act with no authenticated actor (the worker pool never
    -- sets datapulse.actor_id), so the audit row carries the literal system identity.
    INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id,
                                      previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
    VALUES (gen_random_uuid(), p_tenant_id, 'pipeline-worker', 'system', 'pipeline-event.quarantined', 'outbox-event', p_event_id,
            NULL, NULL,
            format('retry budget exhausted for consumer %s after %s event-class failures', p_consumer, coalesce(v_event_failures, 0) + 1),
            transaction_timestamp(), v_id, v_correlation,
            jsonb_build_object('eventId', p_event_id, 'eventType', v_event_type, 'consumer', p_consumer,
                               'attemptId', v_id, 'attempt', v_attempt, 'errorCode', p_error_code, 'failureClass', v_class,
                               'redrivenAfterAttempt', v_watermark));
  END IF;
  RETURN v_id;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.record_delivery_attempt(uuid, uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_delivery_attempt(uuid, uuid, text, text, text, text) TO app_worker;

-- The 5-argument entrypoint stays as a signature: verify-invariants.sql resolves it as
-- a regprocedure and probes-v15.sql calls it. CREATE OR REPLACE preserves its grants.
CREATE OR REPLACE FUNCTION mdm_api.record_delivery_attempt(
  p_tenant_id uuid, p_event_id uuid, p_consumer text, p_status text, p_error_code text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
BEGIN
  RETURN mdm_api.record_delivery_attempt(p_tenant_id, p_event_id, p_consumer, p_status, p_error_code, NULL);
END
$function$;

-- =====================================================================
-- 7. redrive_pipeline_event — explicit, authority-bound, audited, one consumer.
-- =====================================================================
CREATE FUNCTION mdm_api.redrive_pipeline_event(
  p_tenant_id uuid, p_actor_id text, p_request_id uuid, p_correlation_id uuid, p_idempotency_key uuid,
  p_event_id uuid, p_consumer text, p_actor_role text, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_hash text;
  v_existing uuid;
  v_id uuid;
  v_event_type text;
  v_max integer;
  v_state text;
BEGIN
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'actor and reason are required' USING ERRCODE = '22023';
  END IF;
  PERFORM mdm_api.assert_caller_identity(p_tenant_id, p_actor_id);

  -- Authority is DB-authoritative, not merely a web-layer scope: app_runtime can call
  -- this function directly, so the role is verified against the protected binding that
  -- app_runtime cannot write.
  IF p_actor_role IS NULL OR p_actor_role <> 'platform_operator' THEN
    RAISE EXCEPTION 'role % may not redrive pipeline events', coalesce(p_actor_role, '<none>') USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_security.actor_role_binding b
                  WHERE b.tenant_id = p_tenant_id AND b.actor_id = mdm_security.current_actor()
                    AND b.role = p_actor_role) THEN
    RAISE EXCEPTION 'actor % does not hold role %', mdm_security.current_actor(), p_actor_role USING ERRCODE = '42501';
  END IF;

  SELECT event_type INTO v_event_type
    FROM mdm_delivery.outbox_event WHERE tenant_id = p_tenant_id AND event_id = p_event_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown outbox event % for tenant %', p_event_id, p_tenant_id USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_delivery.consumer_event_policy
                  WHERE consumer = p_consumer AND event_type = v_event_type) THEN
    RAISE EXCEPTION 'consumer % is not permitted to process event type %', p_consumer, v_event_type USING ERRCODE = '42501';
  END IF;

  -- Lock order: domain serial lock FIRST (the same key record_delivery_attempt takes),
  -- begin_idempotent's per-key lock SECOND — the V0027 ABBA convention, so a redrive
  -- racing a worker acknowledgement on the same triple cannot deadlock.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-attempt', p_event_id, p_consumer), 0));

  v_hash := mdm_api.idem_hash('redrive-pipeline-event', jsonb_build_object(
      'eventId', p_event_id, 'consumer', p_consumer, 'role', p_actor_role, 'reason', p_reason));
  v_existing := mdm_api.begin_idempotent(p_tenant_id, p_idempotency_key, 'redrive-pipeline-event', v_hash);
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  -- Only a QUARANTINED triple may be redriven: there is no path that re-queues a live,
  -- retrying or already delivered event. 'delivered' is additionally rejected by the
  -- BEFORE INSERT trigger on delivery_redrive.
  SELECT s.state INTO v_state FROM mdm_delivery.pipeline_event_state s
   WHERE s.tenant_id = p_tenant_id AND s.event_id = p_event_id AND s.consumer = p_consumer;
  IF v_state IS DISTINCT FROM 'quarantined' THEN
    RAISE EXCEPTION 'event % is % for consumer %, not quarantined; nothing to redrive',
      p_event_id, coalesce(v_state, 'unknown'), p_consumer USING ERRCODE = '55000';
  END IF;

  SELECT coalesce(max(attempt), 0) INTO v_max
    FROM mdm_delivery.delivery_attempt
   WHERE tenant_id = p_tenant_id AND event_id = p_event_id AND consumer = p_consumer;

  v_id := gen_random_uuid();
  INSERT INTO mdm_delivery.delivery_redrive(id, tenant_id, event_id, consumer, after_attempt,
                                            requested_by, requested_role, reason, requested_at)
  VALUES (v_id, p_tenant_id, p_event_id, p_consumer, v_max,
          mdm_security.current_actor(), p_actor_role, p_reason, transaction_timestamp());

  INSERT INTO mdm_audit.audit_event(event_id, tenant_id, actor, actor_type, action, object_type, object_id,
                                    previous_version, new_version, reason, occurred_at, request_id, correlation_id, details)
  VALUES (gen_random_uuid(), p_tenant_id, mdm_security.current_actor(), 'user', 'pipeline-event.redriven',
          'outbox-event', p_event_id, NULL, NULL, p_reason, transaction_timestamp(), p_request_id, p_correlation_id,
          jsonb_build_object('consumer', p_consumer, 'eventType', v_event_type,
                             'afterAttempt', v_max, 'role', p_actor_role, 'redriveId', v_id));

  PERFORM mdm_api.finish_idempotent(p_tenant_id, p_idempotency_key, v_hash, 'redrive-pipeline-event', v_id);
  RETURN v_id;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.redrive_pipeline_event(uuid, text, uuid, uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.redrive_pipeline_event(uuid, text, uuid, uuid, uuid, uuid, text, text, text) TO app_runtime;

-- =====================================================================
-- 8. Quarantine observability aggregate. Counts and ages only — the V0039
--    privacy invariant (no identifier ever becomes a metric label).
-- =====================================================================
CREATE FUNCTION mdm_api.ops_pipeline_quarantine()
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
         (SELECT count(*) FROM mdm_delivery.pipeline_event_state s
           WHERE s.consumer = p.consumer AND s.state IN ('pending', 'waiting') AND s.failures > 0)::bigint
    FROM (SELECT DISTINCT cep.consumer FROM mdm_delivery.consumer_event_policy cep) p
   ORDER BY p.consumer;
$function$;
REVOKE ALL ON FUNCTION mdm_api.ops_pipeline_quarantine() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.ops_pipeline_quarantine() TO app_worker;

-- =====================================================================
-- 9. Tenant-scoped operator inventory read. No SECURITY DEFINER body: the view
--    is security_invoker and the existing tenant_isolation policies do the
--    scoping, so there is no privileged body that can forget a tenant check.
--    (Reads go straight to mdm_delivery.pipeline_quarantine, granted above.)
--
-- 10. Replacements of the two V0039-owned functions. Guarded on prior existence
--     for the frozen-probe ordering reason documented in the file header.
-- =====================================================================
DO $guard$
BEGIN
  IF to_regprocedure('mdm_api.ops_pipeline_backlog()') IS NULL THEN
    RAISE NOTICE 'V0040: ops_pipeline_backlog absent (pre-V0039 ordering) — leaving it to V0039';
  ELSE
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION mdm_api.ops_pipeline_backlog()
      RETURNS TABLE(consumer text, backlog_count bigint, oldest_age_seconds double precision)
      LANGUAGE sql
      STABLE
      SECURITY DEFINER
      SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
      AS $function$
        -- Backlog is OUTSTANDING WORK, not DUE work: 'waiting' (serving a backoff
        -- interval) is counted, 'quarantined' and 'delivered' are not. That keeps the
        -- gauge set-identical to the pre-V0040 anti-join for every event that has never
        -- been redriven, and correct instead of permanently blind for one that has.
        SELECT p.consumer,
               count(s.event_id)::bigint AS backlog_count,
               coalesce(max(extract(epoch FROM (clock_timestamp() - s.occurred_at))), 0)::double precision AS oldest_age_seconds
          FROM (SELECT DISTINCT cep.consumer FROM mdm_delivery.consumer_event_policy cep) p
          LEFT JOIN mdm_delivery.pipeline_event_state s
            ON s.consumer = p.consumer AND s.state IN ('pending', 'waiting')
         GROUP BY p.consumer
         ORDER BY p.consumer;
      $function$;
    $sql$;
    EXECUTE 'REVOKE ALL ON FUNCTION mdm_api.ops_pipeline_backlog() FROM PUBLIC';
    EXECUTE 'GRANT EXECUTE ON FUNCTION mdm_api.ops_pipeline_backlog() TO app_worker';
  END IF;

  IF to_regprocedure('mdm_api.ops_delivery_summary()') IS NULL THEN
    RAISE NOTICE 'V0040: ops_delivery_summary absent (pre-V0039 ordering) — leaving it to V0039';
  ELSE
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION mdm_api.ops_delivery_summary()
      RETURNS TABLE(
        subscriptions_active bigint,
        freshness_stale bigint,
        ack_failed bigint,
        never_installed bigint,
        snapshots_building bigint,
        building_oldest_age_seconds double precision,
        snapshots_failed bigint,
        reclaimed_pending_cleanup bigint,
        dead_letter_events bigint,
        db_size_bytes bigint)
      LANGUAGE sql
      STABLE
      SECURITY DEFINER
      SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
      AS $function$
        WITH eff AS (
          SELECT s.id,
                 s.target_freshness_seconds,
                 a.outcome,
                 a.finalized_at
            FROM mdm_delivery.delivery_subscription s
            LEFT JOIN LATERAL (
                  SELECT a.outcome, sn.finalized_at
                    FROM mdm_delivery.delivery_ack a
                    JOIN mdm_delivery.delivery_snapshot sn
                      ON sn.tenant_id = a.tenant_id AND sn.id = a.snapshot_id
                    JOIN mdm_delivery.delivery_projection pj
                      ON pj.tenant_id = sn.tenant_id AND pj.id = sn.projection_id
                     AND pj.validated_model_version IS NOT NULL
                   WHERE a.tenant_id = s.tenant_id AND a.subscription_id = s.id
                   ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC
                   LIMIT 1
            ) a ON true
           WHERE s.active
        )
        SELECT
          (SELECT count(*) FROM eff)::bigint AS subscriptions_active,
          (SELECT count(*) FROM eff e
            WHERE e.outcome = 'INSTALLED' AND e.finalized_at IS NOT NULL
              AND extract(epoch FROM (clock_timestamp() - e.finalized_at)) > e.target_freshness_seconds)::bigint AS freshness_stale,
          (SELECT count(*) FROM eff e WHERE e.outcome = 'FAILED')::bigint AS ack_failed,
          (SELECT count(*) FROM eff e WHERE e.outcome IS NULL)::bigint AS never_installed,
          (SELECT count(*) FROM mdm_delivery.delivery_snapshot sn WHERE sn.state = 'BUILDING')::bigint AS snapshots_building,
          (SELECT coalesce(max(extract(epoch FROM (clock_timestamp() - sn.cut_at))), 0)
             FROM mdm_delivery.delivery_snapshot sn WHERE sn.state = 'BUILDING')::double precision AS building_oldest_age_seconds,
          (SELECT count(*) FROM mdm_delivery.delivery_snapshot sn WHERE sn.state = 'FAILED')::bigint AS snapshots_failed,
          (SELECT count(*) FROM mdm_delivery.delivery_snapshot s
            WHERE s.state = 'RECLAIMED'
              AND EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot_part p
                           WHERE p.tenant_id = s.tenant_id AND p.snapshot_id = s.id))::bigint AS reclaimed_pending_cleanup,
          -- The legacy publication gauge remains publication-only. Pipeline quarantine for
          -- matching/golden has its own fixed-cardinality metric and alert; conflating the two
          -- would make a non-publication failure page the publication SLO.
          (SELECT count(*) FROM (SELECT DISTINCT q.tenant_id, q.event_id, q.consumer
                                   FROM mdm_delivery.pipeline_quarantine q
                                  WHERE q.consumer = 'publication') d)::bigint AS dead_letter_events,
          pg_database_size(current_database())::bigint AS db_size_bytes;
      $function$;
    $sql$;
    EXECUTE 'REVOKE ALL ON FUNCTION mdm_api.ops_delivery_summary() FROM PUBLIC';
    EXECUTE 'GRANT EXECUTE ON FUNCTION mdm_api.ops_delivery_summary() TO app_worker';
  END IF;
END
$guard$;
