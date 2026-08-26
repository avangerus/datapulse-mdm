-- Consumer-owned local MS SQL replica used by tools/delivery-push-acceptance.mjs. The
-- reference JDBC-write contract: entity_id is the stable master key (uniqueidentifier),
-- payload is the already-projected JSON object (nvarchar(max)), delivered_at is the write
-- timestamp. DataPulse only ever writes through its managed push worker.

CREATE LOGIN replica_writer WITH PASSWORD = 'replica_pw', CHECK_POLICY = OFF, CHECK_EXPIRATION = OFF;
GO

CREATE DATABASE replica;
GO

USE replica;
GO

CREATE TABLE consumer_supplier (
  entity_id uniqueidentifier PRIMARY KEY,
  payload nvarchar(max) NOT NULL,
  delivered_at datetime2 NOT NULL
);
GO

CREATE USER replica_writer FOR LOGIN replica_writer;
GO

GRANT SELECT, INSERT, UPDATE, DELETE ON consumer_supplier TO replica_writer;
GO
