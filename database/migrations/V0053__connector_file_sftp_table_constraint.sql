-- V0053 — widen source_system connection_type to file-sftp.

SET search_path = pg_catalog;

ALTER TABLE mdm_control.source_system
  DROP CONSTRAINT IF EXISTS source_system_connection_type_check;

ALTER TABLE mdm_control.source_system
  ADD CONSTRAINT source_system_connection_type_check
  CHECK (connection_type IN ('csv-file', 'rest-api', 'jdbc-pull', 'file-sftp'));
