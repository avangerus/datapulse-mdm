DO $verify$
DECLARE
  violation text;
BEGIN
  SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ')
    INTO violation
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname IN ('mdm_control', 'mdm_data', 'mdm_audit', 'mdm_delivery')
     AND c.relkind = 'r'
     AND EXISTS (
       SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
     )
     AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity);
  IF violation IS NOT NULL THEN RAISE EXCEPTION 'tenant tables without forced RLS: %', violation; END IF;

  SELECT string_agg(table_schema || '.' || table_name || ':' || privilege_type, ', ')
    INTO violation
    FROM information_schema.role_table_grants
   WHERE grantee = 'app_runtime' AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');
  IF violation IS NOT NULL THEN RAISE EXCEPTION 'runtime has direct DML: %', violation; END IF;

  SELECT string_agg(required.name, ', ')
    INTO violation
    FROM (VALUES
      ('mdm_control.model_version'), ('mdm_data.source_record_version'),
      ('mdm_data.golden_record_version'), ('mdm_data.attribute_provenance'),
      ('mdm_audit.audit_event'), ('mdm_delivery.outbox_event')
    ) AS required(name)
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname || '.' || c.relname = required.name AND NOT t.tgisinternal
   );
  IF violation IS NOT NULL THEN RAISE EXCEPTION 'append-only triggers missing: %', violation; END IF;
END
$verify$;

