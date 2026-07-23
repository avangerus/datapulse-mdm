-- =====================================================================
-- V0039 — P2-I4 Operations readiness: read-only observability aggregates.
--
-- WHY. Fleet-wide operational signals (pipeline backlog per consumer, delivery
-- freshness violations, stuck snapshot builds, dirty GC tombstones, dead-letter
-- volume) live across ALL tenants, but the least-privilege model intentionally
-- gives app_worker zero table privileges and app_runtime only RLS-scoped reads
-- under a mandatory tenant GUC. The ONLY path compatible with that model is the
-- one claim_pipeline_events / reclaim_one_delivery_snapshot already use: a
-- SECURITY DEFINER function in mdm_api, EXECUTE-able ONLY by app_worker.
--
-- WHAT. Two functions, both strictly read-only (no lock, no FOR UPDATE, no
-- INSERT/UPDATE/DELETE, no advisory lock):
--   * mdm_api.ops_pipeline_backlog()  — one row per consumer from
--     mdm_delivery.consumer_event_policy, counting outbox events that are
--     neither delivered nor dead-lettered for that consumer. The anti-join
--     predicate is BYTE-IDENTICAL to the canonical claim_pipeline_events scan
--     (V0014), so the metric can never disagree with what the worker would
--     actually claim.
--   * mdm_api.ops_delivery_summary() — single-row fleet aggregate of Consumer
--     Delivery health. The effective-ack lateral replicates the deliverability
--     semantics of the stewardship status read (highest snapshot_generation,
--     ties by acknowledged_at then id, only acks of snapshots whose projection
--     carries validated_model_version) so STALE here means exactly what the
--     product API reports as STALE. The dirty-GC signal reuses the V0034
--     definition verbatim (state='RECLAIMED' with residual parts).
--
-- PRIVACY / CARDINALITY INVARIANT. Neither function returns tenant IDs,
-- consumer IDs, subscription IDs, entity IDs or any payload — only counts,
-- ages in seconds and a database size. They are safe to export as Prometheus
-- gauges without high-cardinality or cross-tenant leakage risk.
--
-- UPGRADE SAFETY. No table, column, index, RLS or grant on existing objects
-- changes; a populated V0038 -> V0039 upgrade only adds two functions, so
-- existing data and behaviour are untouched.
-- =====================================================================

SET search_path = pg_catalog;

-- =====================================================================
-- 1. Pipeline backlog per consumer. LEFT JOIN keeps a zero row for every
--    consumer known to the policy table, so a healthy system reports an
--    explicit 0 (a disappearing series cannot be mistaken for "no backlog").
-- =====================================================================
CREATE FUNCTION mdm_api.ops_pipeline_backlog()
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
      ON o.event_type IN (SELECT cep.event_type
                            FROM mdm_delivery.consumer_event_policy cep
                           WHERE cep.consumer = p.consumer)
     AND NOT EXISTS (
           SELECT 1 FROM mdm_delivery.delivery_attempt a
            WHERE a.tenant_id = o.tenant_id AND a.event_id = o.event_id AND a.consumer = p.consumer
              AND a.status IN ('delivered', 'dead-lettered')
         )
   GROUP BY p.consumer
   ORDER BY p.consumer;
$function$;

REVOKE ALL ON FUNCTION mdm_api.ops_pipeline_backlog() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.ops_pipeline_backlog() TO app_worker;

-- =====================================================================
-- 2. Fleet delivery summary. One row of counts/ages:
--    * subscriptions_active        — active delivery subscriptions;
--    * freshness_stale             — active subscriptions whose EFFECTIVE ack is
--                                    INSTALLED and whose installed snapshot's
--                                    finalized_at is older than the subscription's
--                                    target_freshness_seconds (== product STALE);
--    * ack_failed                  — active subscriptions whose effective ack is FAILED;
--    * never_installed             — active subscriptions with no deliverable ack at all;
--    * snapshots_building(+oldest) — BUILDING snapshots (a stuck build shows as a
--                                    growing oldest age);
--    * snapshots_failed            — snapshots whose build failed (state='FAILED');
--    * reclaimed_pending_cleanup   — V0034 dirty tombstones: RECLAIMED with residual
--                                    parts (bounded-GC work queue depth);
--    * dead_letter_events          — distinct (tenant, event, consumer) triples that
--                                    have been dead-lettered (terminal, excluded from
--                                    backlog by the anti-join above);
--    * db_size_bytes               — pg_database_size of the application database.
-- =====================================================================
CREATE FUNCTION mdm_api.ops_delivery_summary()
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
    (SELECT count(*) FROM (SELECT DISTINCT a.tenant_id, a.event_id, a.consumer
                             FROM mdm_delivery.delivery_attempt a
                            WHERE a.status = 'dead-lettered') d)::bigint AS dead_letter_events,
    pg_database_size(current_database())::bigint AS db_size_bytes;
$function$;

REVOKE ALL ON FUNCTION mdm_api.ops_delivery_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.ops_delivery_summary() TO app_worker;
