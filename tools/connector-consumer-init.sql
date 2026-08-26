-- Consumer-owned local replica used by tools/delivery-push-acceptance.mjs.
-- The reference JDBC-write contract: entity_id is the stable master key, payload is the
-- already-projected JSON object, delivered_at is the write timestamp. DataPulse only ever
-- writes through its managed push worker with the credentials below.

CREATE TABLE consumer_supplier (
  entity_id uuid PRIMARY KEY,
  payload jsonb NOT NULL,
  delivered_at timestamptz NOT NULL
);

CREATE ROLE replica_writer LOGIN PASSWORD 'replica_pw';
GRANT CONNECT ON DATABASE replica TO replica_writer;
GRANT USAGE ON SCHEMA public TO replica_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON consumer_supplier TO replica_writer;
