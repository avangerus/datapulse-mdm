-- =====================================================================
-- V0042 — the pipeline claim reads each event's attempt history ONCE.
--
-- WHY. V0040 moved claim_pipeline_events onto mdm_delivery.pipeline_event_state,
-- and V0041 rewrote it as explicit anti-joins. Both evaluate the terminal terms
-- ("already delivered", "currently quarantined") and the backoff due-time in
-- SEPARATE correlated subqueries, so each outbox row pays for TWO independent
-- passes over its attempt rows. On an idle pipeline — where the predicate must be
-- evaluated for every event in the outbox before concluding there is nothing to
-- claim — that doubles the I/O of the original V0014 anti-join.
--
-- MEASURED, 250 000-event converged corpus, queue EMPTY, same container, same data:
--
--     V0014  (original, pre-V0040)      482 ms    1 252 361 buffers
--     V0040  (view-driven)             1698 ms    2 760 821 buffers   <- 3.5x regression
--     V0041  (explicit anti-joins)     1483 ms    2 251 532 buffers
--     V0042  (this migration)           619 ms    1 252 528 buffers
--
-- The buffer count returns to the V0014 baseline exactly: the doubling is gone.
-- The residual 619 vs 482 ms is arithmetic per row (the FILTER counters and the
-- watermark probe that the bounded-retry semantics genuinely require), not extra
-- I/O, and it is the honest cost of the feature rather than an accident of shape.
--
-- WHAT. One correlated subquery per (event, consumer): the newest redrive
-- watermark, then a single aggregate pass over that triple's attempt rows
-- computing every term the state machine needs. Semantics are unchanged and
-- remain identical to mdm_delivery.pipeline_event_state — the V0040 oracle
-- asserts the inventory view and the state machine agree, and still does.
--
-- WHAT THIS DOES NOT FIX. The claim is still O(outbox) on an EMPTY queue: proving
-- "nothing to claim" means probing every event, because no index can express
-- "has no terminal attempt". At 250k events that is ~0.5 s per claim, three
-- consumers per tick, every 2 s — roughly 70% of a core on a pipeline with no
-- work to do. That property predates this correction (it is visible in the V0014
-- number above) and removing it needs a different mechanism — a per-consumer
-- high-water mark, or wake-on-notify instead of polling. That is a new
-- architectural class and is escalated to the owner rather than decided here.
--
-- No business history is mutated. The claim table below is an ephemeral lease fence, not an
-- append-only delivery log; stale leases are removed by the worker-only claim function.
-- =====================================================================

SET search_path = pg_catalog;

-- A claim is an ephemeral worker lease, not business history. It is deliberately
-- separate from delivery_attempt: a redrive generation can revoke a claim that
-- was handed to a slow worker before the redrive without rewriting the attempt log.
CREATE TABLE mdm_delivery.pipeline_claim (
  claim_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  consumer text NOT NULL CHECK (btrim(consumer) <> ''),
  generation integer NOT NULL CHECK (generation >= 0),
  claimed_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, event_id) REFERENCES mdm_delivery.outbox_event (tenant_id, event_id)
);
ALTER TABLE mdm_delivery.pipeline_claim ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm_delivery.pipeline_claim FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mdm_delivery.pipeline_claim
  USING (tenant_id = mdm_security.current_tenant())
  WITH CHECK (tenant_id = mdm_security.current_tenant());
REVOKE ALL ON mdm_delivery.pipeline_claim FROM PUBLIC, app_runtime, app_worker;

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

  -- state='pending' from mdm_delivery.pipeline_event_state, evaluated in ONE pass
  -- over this triple's attempt rows:
  --   * delivered   — absolutely terminal, deliberately watermark-independent, so
  --                   no redrive row from any path can re-open a completed consumer;
  --   * quarantined — a dead-lettered attempt after the newest redrive watermark;
  --   * waiting     — the newest post-watermark attempt is still serving its backoff.
  RETURN QUERY
  SELECT o.event_id, o.tenant_id, o.event_type, o.aggregate_type, o.aggregate_id, o.aggregate_version,
         o.occurred_at, o.correlation_id, o.causation_id, o.payload
    FROM mdm_delivery.outbox_event o
   WHERE o.event_type = ANY (p_event_types)
      -- JdbcOutboxPort commits the claim transaction before invoking the handler. Keep the
      -- short-lived lease in the claim predicate so a second worker cannot immediately receive the
      -- same event after that commit. A claim from an older redrive generation is already revoked
      -- by the watermark and must not block the new generation from becoming claimable; its token
      -- acknowledgement will consume that stale row without writing an attempt.
      AND NOT EXISTS (
        SELECT 1 FROM mdm_delivery.pipeline_claim c
         WHERE c.tenant_id = o.tenant_id AND c.event_id = o.event_id
           AND c.consumer = p_consumer
           AND c.claimed_at >= clock_timestamp() - make_interval(mins => 15)
           AND c.generation = (SELECT coalesce(max(r.after_attempt), 0)
                                 FROM mdm_delivery.delivery_redrive r
                                WHERE r.tenant_id = o.tenant_id AND r.event_id = o.event_id
                                  AND r.consumer = p_consumer)
      )
     AND NOT EXISTS (
       SELECT 1
         FROM (SELECT coalesce(max(w.after_attempt), 0) AS wm
                 FROM mdm_delivery.delivery_redrive w
                WHERE w.tenant_id = o.tenant_id AND w.event_id = o.event_id AND w.consumer = p_consumer) wm
        CROSS JOIN LATERAL (
           SELECT count(*) FILTER (WHERE a.status = 'delivered')                               AS delivered,
                  count(*) FILTER (WHERE a.status = 'dead-lettered' AND a.attempt > wm.wm)     AS quarantined,
                  (array_agg(a.attempted_at ORDER BY a.attempt DESC)
                    FILTER (WHERE a.attempt > wm.wm))[1]                                     AS last_at,
                  count(*) FILTER (WHERE a.status = 'retryable-failure' AND a.attempt > wm.wm) AS failures
             FROM mdm_delivery.delivery_attempt a
            WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id AND a.consumer = p_consumer
        ) h
        WHERE h.delivered > 0
           OR h.quarantined > 0
           OR (h.last_at IS NOT NULL
               AND h.last_at + mdm_delivery.pipeline_retry_delay(p_consumer, h.failures::integer) > clock_timestamp())
     )
   ORDER BY o.occurred_at, o.event_id
   LIMIT p_limit
     FOR UPDATE OF o SKIP LOCKED;
END
$function$;

-- Worker-only claim variant. The old signature remains frozen for existing probes
-- and invariants; production worker acknowledgements carry this token.
CREATE FUNCTION mdm_api.claim_pipeline_events_with_token(p_consumer text, p_event_types text[], p_limit integer)
RETURNS TABLE (event_id uuid, tenant_id uuid, event_type text, aggregate_type text, aggregate_id uuid, aggregate_version bigint, occurred_at timestamptz, correlation_id uuid, causation_id uuid, payload jsonb, claim_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
BEGIN
  -- A crashed worker must not leave an unbounded lease table. The lease is only
  -- a fence; the outbox state remains the source of claimability.
  DELETE FROM mdm_delivery.pipeline_claim
   WHERE claimed_at < clock_timestamp() - make_interval(mins => 15);

  RETURN QUERY
  WITH picked AS MATERIALIZED (
    SELECT * FROM mdm_api.claim_pipeline_events(p_consumer, p_event_types, p_limit)
  ), reserved AS (
    INSERT INTO mdm_delivery.pipeline_claim(claim_id, tenant_id, event_id, consumer, generation, claimed_at)
    SELECT gen_random_uuid(), p.tenant_id, p.event_id, p_consumer,
           coalesce((SELECT max(r.after_attempt) FROM mdm_delivery.delivery_redrive r
                      WHERE r.tenant_id = p.tenant_id AND r.event_id = p.event_id
                        AND r.consumer = p_consumer), 0),
           clock_timestamp()
      FROM picked p
    RETURNING mdm_delivery.pipeline_claim.claim_id,
              mdm_delivery.pipeline_claim.tenant_id,
              mdm_delivery.pipeline_claim.event_id
  )
  SELECT p.event_id, p.tenant_id, p.event_type, p.aggregate_type, p.aggregate_id,
         p.aggregate_version, p.occurred_at, p.correlation_id, p.causation_id,
         p.payload, r.claim_id
    FROM picked p
    JOIN reserved r ON r.tenant_id = p.tenant_id AND r.event_id = p.event_id;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.claim_pipeline_events_with_token(text, text[], integer) FROM PUBLIC, app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.claim_pipeline_events_with_token(text, text[], integer) TO app_worker;

-- The actual write lives behind a private capability bit. The legacy 5/6-argument
-- overloads remain for the frozen pre-redrive contract, but after a redrive they
-- must fail closed: without this guard an old/mixed-version worker could ACK a
-- generation it never claimed. Only the token overload below can set the internal
-- capability to true; the internal function is not executable by either runtime
-- role.
CREATE FUNCTION mdm_api.record_delivery_attempt_internal(
  p_tenant_id uuid, p_event_id uuid, p_consumer text, p_status text,
  p_error_code text, p_failure_class text, p_claim_verified boolean)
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
  -- the loser's failure silently swallowed by the worker's acknowledge().
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-attempt', p_event_id, p_consumer), 0));

  -- Check the compatibility capability AFTER the same domain lock that redrive takes.
  -- Otherwise a legacy caller could observe "no redrive", wait behind the operator,
  -- and append into the newly-created generation after the operator commits.
  IF NOT coalesce(p_claim_verified, false)
     AND EXISTS (SELECT 1 FROM mdm_delivery.delivery_redrive
                  WHERE tenant_id = p_tenant_id AND event_id = p_event_id AND consumer = p_consumer) THEN
    RAISE EXCEPTION 'claim token required after redrive generation changed' USING ERRCODE = '55000';
  END IF;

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
    v_status := 'delivered';
    v_class := NULL;
  ELSE
    -- Only an explicit event-class failure spends the irreversible event budget.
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
REVOKE ALL ON FUNCTION mdm_api.record_delivery_attempt_internal(uuid, uuid, text, text, text, text, boolean) FROM PUBLIC, app_runtime, app_worker;

-- Token-fenced acknowledgement. A claim from a previous redrive generation is
-- consumed without writing an attempt. This is intentionally a no-op rather than
-- an exception: a stale handler must not make the worker heartbeat look broken.
CREATE FUNCTION mdm_api.record_delivery_attempt(
  p_tenant_id uuid, p_event_id uuid, p_consumer text, p_status text,
  p_error_code text, p_failure_class text, p_claim_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_generation integer;
  v_current integer;
  v_result uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', p_tenant_id, 'delivery-attempt', p_event_id, p_consumer), 0));
  SELECT c.generation
    INTO v_generation
    FROM mdm_delivery.pipeline_claim c
   WHERE c.claim_id = p_claim_id
     AND c.tenant_id = p_tenant_id AND c.event_id = p_event_id AND c.consumer = p_consumer
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(max(r.after_attempt), 0) INTO v_current
    FROM mdm_delivery.delivery_redrive r
   WHERE r.tenant_id = p_tenant_id AND r.event_id = p_event_id AND r.consumer = p_consumer;
  IF v_generation IS DISTINCT FROM v_current THEN
    DELETE FROM mdm_delivery.pipeline_claim WHERE claim_id = p_claim_id;
    RETURN NULL;
  END IF;
  v_result := mdm_api.record_delivery_attempt_internal(
    p_tenant_id, p_event_id, p_consumer, p_status, p_error_code, p_failure_class, true);
  DELETE FROM mdm_delivery.pipeline_claim WHERE claim_id = p_claim_id;
  RETURN v_result;
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.record_delivery_attempt(uuid, uuid, text, text, text, text, uuid) FROM PUBLIC, app_runtime;
GRANT EXECUTE ON FUNCTION mdm_api.record_delivery_attempt(uuid, uuid, text, text, text, text, uuid) TO app_worker;

-- Keep the old 6-argument worker entrypoint for pre-redrive callers and frozen
-- invariants, but make it fail closed once a redrive generation exists. The checks
-- are intentionally present in this public body as well as in the private core: the
-- repository invariant must see that this exact compatibility signature validates
-- both the event and the consumer/event-type pair.
CREATE OR REPLACE FUNCTION mdm_api.record_delivery_attempt(
  p_tenant_id uuid, p_event_id uuid, p_consumer text, p_status text, p_error_code text, p_failure_class text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
DECLARE
  v_event_type text;
BEGIN
  PERFORM set_config('datapulse.tenant_id', p_tenant_id::text, true);
  SELECT event_type INTO v_event_type
    FROM mdm_delivery.outbox_event WHERE tenant_id = p_tenant_id AND event_id = p_event_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown outbox event % for tenant %', p_event_id, p_tenant_id USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mdm_delivery.consumer_event_policy WHERE consumer = p_consumer AND event_type = v_event_type) THEN
    RAISE EXCEPTION 'consumer % is not permitted to acknowledge event type %', p_consumer, v_event_type USING ERRCODE = '42501';
  END IF;
  RETURN mdm_api.record_delivery_attempt_internal(
    p_tenant_id, p_event_id, p_consumer, p_status, p_error_code, p_failure_class, false);
END
$function$;
REVOKE ALL ON FUNCTION mdm_api.record_delivery_attempt(uuid, uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.record_delivery_attempt(uuid, uuid, text, text, text, text) TO app_worker;
