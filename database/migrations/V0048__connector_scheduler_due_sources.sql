-- V0048 — connector scheduler: due-source inventory for the in-process scheduler.
--
-- The scheduler is a single cross-tenant worker call (like claim_pipeline_events):
-- it returns only source objects that are due by schedule_seconds AND have no
-- unfinished/quarantined connector.run.due.v1 event. The application then enqueues
-- each due source through the normal idempotent command path, so retries of a
-- scheduler tick cannot double-enqueue.

SET search_path = pg_catalog;

CREATE FUNCTION mdm_api.list_due_connector_sources()
RETURNS TABLE(
  tenant_id uuid,
  source_system_id uuid,
  source_object_id uuid,
  source_system_code text,
  target_entity_type text,
  schedule_seconds integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, mdm_security, mdm_control, mdm_data, mdm_audit, mdm_delivery
AS $function$
  SELECT so.tenant_id,
         ss.id AS source_system_id,
         so.id AS source_object_id,
         ss.code AS source_system_code,
         md.target_entity_type,
         ss.schedule_seconds
    FROM mdm_control.source_object so
    JOIN mdm_control.source_system ss
      ON ss.tenant_id = so.tenant_id AND ss.id = so.source_system_id
    JOIN mdm_control.mapping_definition md
      ON md.tenant_id = so.tenant_id AND md.source_object_id = so.id
   WHERE ss.connection_type = 'jdbc-pull'
     AND ss.status = 'active'
     AND ss.schedule_seconds IS NOT NULL
     AND ss.schedule_seconds BETWEEN 1 AND 604800
     AND md.active_version IS NOT NULL
     AND (
           ss.last_run_at IS NULL
           OR ss.last_run_at + make_interval(secs => ss.schedule_seconds) <= clock_timestamp()
         )
     AND NOT EXISTS (
           SELECT 1
             FROM mdm_delivery.outbox_event o
             JOIN mdm_delivery.pipeline_event_state s
               ON s.tenant_id = o.tenant_id AND s.event_id = o.event_id
              AND s.consumer = 'connector-pull'
            WHERE o.tenant_id = so.tenant_id
              AND o.event_type = 'connector.run.due.v1'
              AND o.aggregate_id = so.id
              AND s.state IN ('pending', 'waiting', 'quarantined')
         )
   ORDER BY so.tenant_id, ss.code, so.id;
$function$;

REVOKE ALL ON FUNCTION mdm_api.list_due_connector_sources() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mdm_api.list_due_connector_sources() TO app_worker;
