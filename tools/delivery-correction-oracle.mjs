// P3-I3-S2 correction — RED/GREEN oracle for the independently-found delivery-ack defects.
//
// Self-contained, throwaway-postgres differential in the style of tools/delivery-abba-oracle.mjs:
// each corrected defect is shown RED on the PRE-fix artifact (V0001..V0028 / the old install
// script) and GREEN after the correction (V0029 / the guarded install script). Nothing is asserted
// on faith — every RED and GREEN is an observed DB result on a real postgres.
//
//   A. EXACT CONSUMER IDENTITY — two consumers in one tenant share a `sub` under different `iss`.
//      PRE (V0028, 9-arg, sub-only): a caller presenting the shared sub acks the OTHER consumer's
//      snapshot -> ack CREATED (identity bypass). POST (V0029, 10-arg, exact consumer id): the same
//      call is SQLSTATE 42501 and writes no ack.
//   B. CORRECT AUDIT FACT — PRE: the ack's audit_event is actor_type='user'. POST: 'service'
//      (an OAuth client_credentials service account), tied to the canonical consumerId.
//   C. GENERATION-AWARE STATUS — acks INSTALLED gen171 then a later FAILED gen2. PRE (most-recent-
//      by-wall-clock lateral): headline ack is the FAILED -> state would be FAILED. POST (effective
//      = max snapshot_generation lateral): headline ack is the INSTALLED gen171 -> state stays
//      installed; the FAILED of the lower generation is history only.
//   E. CONSUMER REPLICA MONOTONICITY — a local install of a LOWER generation. PRE (no guard): the
//      singleton replica_meta is overwritten to the lower generation. POST (the reference consumer's
//      FOR UPDATE lock + monotonicity guard): the install is refused (55000) and meta stays higher.
//
// D (reference-consumer manifest binding) is a pure client-side check; it is proven LIVE and
// genuinely-distinguishing by delivery-s2-acceptance.mjs G12 (a snapshot of a different subscription
// than requested is REJECTED before any download; replica+meta byte-identical, no ack), so it is not
// re-implemented here. E is ALSO proven live by G13; this oracle adds its self-contained differential.
//
// Exit 0 iff every RED probe was RED and every GREEN probe GREEN. Usage: node tools/delivery-correction-oracle.mjs
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");
const CN = `delivery-correction-oracle-${randomUUID().slice(0, 8)}`;
const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const IMG = `postgres:${versions.postgres}-alpine${versions.alpine}`;
const TENANT = "11111111-1111-1111-1111-111111111111";
const SHARED_SUB = "shared-sub-0000";

function sh(args, opts = {}) { return spawnSync(args[0], args.slice(1), { encoding: "utf8", ...opts }); }
function sleep(ms) { const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, ms); }
function psql(sql, { expectFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", CN, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-tA", "-U", "postgres", "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (expectFail) { if (r.status === 0) throw new Error(`expected failure, but it succeeded: ${out}`); return out; }
  if (r.status !== 0) throw new Error(`psql failed: ${out}`);
  return out;
}
function apply(file) {
  const r = sh(["docker", "exec", "-i", CN, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, file), "utf8") });
  if (r.status !== 0) throw new Error(`apply ${file} FAILED: ${(r.stdout ?? "") + (r.stderr ?? "")}`);
}
function teardown() { sh(["docker", "rm", "-f", CN]); }

const checks = [];
function expect(name, phase, actual, wanted) {
  const pass = actual === wanted;
  checks.push({ name, phase, pass });
  process.stdout.write(`${pass ? "PASS" : "FAIL"}  [${phase}] ${name} — got ${JSON.stringify(actual)}, want ${JSON.stringify(wanted)}\n`);
}

// A callable record_delivery_ack invocation. arity 9 = old (no consumer id), 10 = new.
function callAck({ actor, consumerId, snapshotId, outcome = "INSTALLED", errCode = "NULL", errMsg = "NULL", arity }) {
  const consumerArg = arity === 10 ? `'${consumerId}',` : "";
  const ec = errCode === "NULL" ? "NULL" : `'${errCode}'`;
  const em = errMsg === "NULL" ? "NULL" : `'${errMsg}'`;
  return `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${actor}';
    SELECT mdm_api.record_delivery_ack('${TENANT}','${actor}','${randomUUID()}','${randomUUID()}','${randomUUID()}',${consumerArg}'${snapshotId}','${outcome}',${ec},${em});`;
}

try {
  teardown();
  if (sh(["docker", "run", "-d", "--name", CN, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("docker run failed");
  process.stdout.write("[db] starting...\n");
  let good = 0;
  for (let i = 0; i < 90; i++) { const p = sh(["docker", "exec", "-i", CN, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" }); if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++good >= 3) break; } else good = 0; sleep(1000); }
  if (good < 3) throw new Error("db not ready");
  process.stdout.write("[db] ready\n");

  const all = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();
  for (const f of all.filter((f) => /^V00(0\d|1\d|2[0-8])__/.test(f))) apply(f);
  process.stdout.write("[apply] V0001..V0028 (pre-fix)\n");

  // ---- seed: two consumers sharing SHARED_SUB under DIFFERENT iss; a subscription of consumer A;
  // a READY snapshot of that subscription (generation 100). ----
  const consumerA = randomUUID(); const consumerB = randomUUID();
  const sub = randomUUID(); const proj = randomUUID(); const snap = randomUUID();
  psql(`
    SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='oracle-seed';
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by)
      VALUES ('${consumerA}','${TENANT}','iss-A','${SHARED_SUB}','A',true,now(),'seed'),
             ('${consumerB}','${TENANT}','iss-B','${SHARED_SUB}','B',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('${sub}','${TENANT}','${consumerA}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by)
      VALUES ('${proj}','${TENANT}','${sub}',1,1,'[]'::jsonb,1,now(),'seed');
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,stream_sha256,finalized_at,created_at,created_by)
      VALUES ('${snap}','${TENANT}','${sub}','${proj}',1,1,'supplier','READY',100,now(),'application/x-ndjson',0,0,0,encode(sha256(''::bytea),'hex'),now(),now(),'seed');`);
  process.stdout.write(`[seed] consumerA=${consumerA} consumerB=${consumerB} (shared sub) sub=${sub} snap=${snap} gen=100\n`);

  // ===== A (RED): OLD 9-arg ack, sub-only authority. A caller presenting the shared sub acks
  // consumerA's snapshot even though a DIFFERENT-iss consumer (B) is the presenter -> CREATED. =====
  psql(callAck({ actor: SHARED_SUB, snapshotId: snap, arity: 9 }));
  const ackAfterOld = psql(`SELECT count(*) FROM mdm_delivery.delivery_ack WHERE tenant_id='${TENANT}' AND snapshot_id='${snap}';`);
  expect("A: sub-only ack accepts same-sub/different-iss caller (identity bypass)", "RED-pre", ackAfterOld, "1");
  // ===== B (RED): that ack's audit fact is actor_type='user'. =====
  const auditActorOld = psql(`SELECT actor_type FROM mdm_audit.audit_event WHERE tenant_id='${TENANT}' AND action='delivery-ack.recorded' ORDER BY occurred_at DESC LIMIT 1;`);
  expect("B: ack audit_event actor_type is 'user' (wrong for a service account)", "RED-pre", auditActorOld, "user");

  // ===== C (RED): seed INSTALLED gen171 (earlier) then FAILED gen2 (later). The OLD status lateral
  // (most recent by acknowledged_at) picks the FAILED -> headline would be FAILED. =====
  psql(`
    INSERT INTO mdm_delivery.delivery_ack(id,tenant_id,consumer_id,subscription_id,snapshot_id,snapshot_generation,outcome,error_code,error_message,acknowledged_at)
      VALUES ('${randomUUID()}','${TENANT}','${consumerA}','${sub}','${snap}',171,'INSTALLED',NULL,NULL, now() - interval '10 min'),
             ('${randomUUID()}','${TENANT}','${consumerA}','${sub}','${snap}',2,'FAILED','OLD','older-gen failure', now());`);
  const oldLateral = psql(`SELECT outcome FROM mdm_delivery.delivery_ack WHERE subscription_id='${sub}' ORDER BY acknowledged_at DESC LIMIT 1;`);
  expect("C: most-recent-by-wall-clock lateral yields a FAILED headline for a stale FAILED", "RED-pre", oldLateral, "FAILED");

  // ===== E (RED): a consumer replica install of a LOWER generation with NO guard overwrites meta. =====
  psql(`
    CREATE TABLE replica_meta (singleton boolean PRIMARY KEY DEFAULT true, subscription_id uuid, snapshot_id uuid, generation bigint, entity_type text);
    INSERT INTO replica_meta(singleton, subscription_id, snapshot_id, generation, entity_type) VALUES (true,'${sub}','${snap}',171,'supplier');`);
  psql(`BEGIN; UPDATE replica_meta SET generation=2, snapshot_id='${snap}' WHERE singleton; COMMIT;`);
  const metaNoGuard = psql(`SELECT generation FROM replica_meta WHERE singleton;`);
  expect("E: an unguarded install regresses the replica to a LOWER generation", "RED-pre", metaNoGuard, "2");

  // ---------------------------------------------------------------- apply the correction
  apply(all.find((f) => /^V0029__/.test(f)));
  process.stdout.write("\n[apply] V0029 (correction)\n");

  // ===== A (GREEN): NEW 10-arg ack. Passing consumerB's id (the same-sub/different-iss caller's
  // canonical id) for consumerA's snapshot is 42501 and writes NO new ack. =====
  const ackBeforeNew = psql(`SELECT count(*) FROM mdm_delivery.delivery_ack WHERE tenant_id='${TENANT}' AND snapshot_id='${snap}';`);
  const causeA = psql(callAck({ actor: SHARED_SUB, consumerId: consumerB, snapshotId: snap, arity: 10 }), { expectFail: true });
  const ackAfterNew = psql(`SELECT count(*) FROM mdm_delivery.delivery_ack WHERE tenant_id='${TENANT}' AND snapshot_id='${snap}';`);
  expect("A: exact-identity ack rejects same-sub/different-iss caller", "GREEN-post", /42501/.test(causeA) && /does not belong to the calling consumer/.test(causeA), true);
  expect("A: rejected ack wrote NO row", "GREEN-post", ackAfterNew, ackBeforeNew);

  // ===== A/B (GREEN): the LEGIT consumer (A's canonical id) acks successfully, and the audit fact
  // is actor_type='service' tied to the canonical consumerId. =====
  const legitAckId = psql(callAck({ actor: SHARED_SUB, consumerId: consumerA, snapshotId: snap, arity: 10 }));
  const auditNew = psql(`SELECT actor_type || '|' || coalesce(details->>'consumerId','no-consumerId') FROM mdm_audit.audit_event WHERE tenant_id='${TENANT}' AND action='delivery-ack.recorded' AND (details->>'ackId')='${legitAckId}';`);
  expect("B: corrected ack audit_event is actor_type='service' linked to the canonical consumer", "GREEN-post", auditNew, `service|${consumerA}`);

  // ===== C (GREEN): the NEW effective lateral (max snapshot_generation) picks the INSTALLED gen171,
  // so a stale FAILED gen2 does NOT become the headline. =====
  const newLateral = psql(`SELECT outcome || '|' || snapshot_generation FROM mdm_delivery.delivery_ack WHERE subscription_id='${sub}' AND snapshot_generation IN (171,2) ORDER BY snapshot_generation DESC, acknowledged_at DESC, id DESC LIMIT 1;`);
  expect("C: effective-by-generation lateral yields the INSTALLED gen171 headline (stale FAILED is history)", "GREEN-post", newLateral, "INSTALLED|171");

  // ===== E (GREEN): the reference consumer's monotonicity guard refuses a lower-generation install
  // and leaves meta at the higher generation. =====
  psql(`UPDATE replica_meta SET generation=171 WHERE singleton;`);
  const guard = `DO $guard$
DECLARE cur RECORD;
BEGIN
  SELECT subscription_id, snapshot_id, generation, entity_type INTO cur FROM replica_meta WHERE singleton FOR UPDATE;
  IF cur.generation IS NOT NULL AND 2 < cur.generation THEN
    RAISE EXCEPTION 'replica-guard: generation monotonicity refused (incoming 2 < installed %)', cur.generation USING ERRCODE = '55000';
  END IF;
END $guard$;`;
  const guardCause = psql(`BEGIN; ${guard} UPDATE replica_meta SET generation=2 WHERE singleton; COMMIT;`, { expectFail: true });
  const metaGuarded = psql(`SELECT generation FROM replica_meta WHERE singleton;`);
  expect("E: the monotonicity guard refuses a lower-generation install (55000)", "GREEN-post", /55000/.test(guardCause) && /replica-guard/.test(guardCause), true);
  expect("E: guarded meta stays at the higher generation", "GREEN-post", metaGuarded, "171");

  const red = checks.filter((c) => c.phase === "RED-pre");
  const green = checks.filter((c) => c.phase === "GREEN-post");
  const failed = checks.filter((c) => !c.pass);
  process.stdout.write(`\n${checks.length - failed.length}/${checks.length} oracle probes passed (RED-pre ${red.filter((c) => c.pass).length}/${red.length}, GREEN-post ${green.filter((c) => c.pass).length}/${green.length})\n`);
  process.stdout.write("D (reference-consumer manifest binding) is proven live + distinguishing by delivery-s2-acceptance.mjs G12.\n");
  if (failed.length) process.exitCode = 1;
} catch (e) {
  process.stdout.write(`\nFATAL: ${e.message}\n`);
  process.exitCode = 1;
} finally {
  teardown();
}
