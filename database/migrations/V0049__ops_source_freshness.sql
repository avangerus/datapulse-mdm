-- V0049 — source freshness aggregate for the connector observability contour.
--
-- Like the other V0039/V0040 ops aggregates it is a read-only, cross-tenant, SECURITY DEFINER
-- function that returns only counts and an age: never tenant, source or record identifiers.
-- "Stale" means the operator declared a freshness expectation and the source has either never
-- run or its last successful/any run is older than freshness_expected_seconds.

SET search_path = pg_catalog;

CREATE FUNCTION mdm_api.ops_source_freshness()
RETURNS TABLE(
  sources_total bigint,
  stale_sources bigint,
  oldest_stale_seconds double precision
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
  SELECT
    count(*)::bigint AS sources_total,
    count(*) FILTER (
      WHERE ss.freshness_expected_seconds IS NOT NULL
        AND (
              ss.last_run_at IS NULL
              OR ss.last_run_at + make_interval(secs => ss.freshness_expected_seconds) <= clock_timestamp()
            )
    )::bigint AS stale_sources,
    coalesce(max(
      extract(epoch FROM (clock_timestamp() - coalesce(ss.last_run_at, ss.created_at)))
    ) FILTER (
      WHERE ss.freshness_expected_seconds IS NOT NULL
        AND (
              ss.last_run_at IS NULL
              OR ss.last_run_at + make_interval(secs => ss.freshness_expected_seconds) <= clock_timestamp()
            )
    ), 0)::double precision AS oldest_stale_seconds
    FROM mdm_control.source_system ss
   WHERE ss.connection_type = 'jdbc-pull'
     AND ss.status = 'active';
$function$;

REVOKE ALL ON FUNCTION mdm_api.ops_source_freshness() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.ops_source_freshness() TO app_worker;
