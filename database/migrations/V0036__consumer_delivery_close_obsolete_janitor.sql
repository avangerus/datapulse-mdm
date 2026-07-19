-- =====================================================================
-- V0036 — Consumer Delivery V1: close the obsolete single-transaction janitor (P3-I3-S3c-C1, item D)
-- =====================================================================
-- Append-only over V0001..V0035 (no prior migration is edited byte-for-byte).
-- The V0034/V0035 bounded GC replaced the single-transaction retention janitor
-- mdm_api.reclaim_delivery_snapshots(integer) in the production worker path
-- (reclaim_one_delivery_snapshot + cleanup_reclaimed_delivery_payload), but the
-- obsolete function remained EXECUTE-able by app_worker — a live, unmonitored
-- path back to the ~1.47 s SNAP-hold behaviour the whole slice exists to
-- remediate (any residual/rolled-back/misconfigured worker JAR could still call
-- it). This migration CLOSES that path with a single REVOKE. The function BODY
-- is deliberately NOT touched (byte-identical, still owner-executable): the
-- frozen S3a oracles (delivery-s3a-acceptance / s3a-mutation-battery /
-- v0030-upgrade / ack-gc-barrier) exercise it under the database owner, and an
-- owner/superuser is not gated by EXECUTE grants.
--
--   QUIESCENCE (old JAR during a rolling upgrade). A still-running pre-S3c
--   application JAR calls reclaim_delivery_snapshots from its poll tick; after
--   this REVOKE that call fails with SQLSTATE 42501 BEFORE the function body
--   executes (zero tombstones, zero deletes, zero side effects). The 3adfeed
--   PipelineWorker wraps the sweep in try/catch and logs log.warn once per tick,
--   then continues its poll (override expiry, outbox drains are unaffected), so
--   the old JAR degrades to "retention paused + one warn per tick", never a
--   crash-loop. Retention resumes when the S3c JAR (which calls only the
--   bounded-GC functions) is deployed; the bounded janitor then drains any
--   backlog accumulated during the pause. This is the same grant-flip idiom as
--   V0014/V0015/V0025 (least-privilege corrections by REVOKE, body untouched).
--
-- No schema/data/RLS change; app_runtime and PUBLIC already had nothing.
-- =====================================================================

SET search_path = pg_catalog;

REVOKE EXECUTE ON FUNCTION mdm_api.reclaim_delivery_snapshots(integer) FROM app_worker;
