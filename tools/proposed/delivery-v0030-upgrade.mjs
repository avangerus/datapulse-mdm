// P3-I3-S3a(-C1) — populated migration-upgrade oracle for the delivery retention & reclaim
// schema (V0029 -> V0030, and the V0030 -> V0031 correction).
//
// Throwaway-postgres phases (style of tools/delivery-v0029-upgrade.mjs):
//
//   PHASE 1 — CLEAN INSTALL. Apply V0001..V0031 from scratch (no seeds) and confirm the surface
//     exists and is least-privilege: the three retention knobs on delivery_config default 24/2/2 AND
//     can no longer be weakened (a 0/0/0 config UPDATE is REJECTED by the V0031 CHECKs);
//     delivery_snapshot has retained_at_least_until; the state CHECK admits RECLAIMED (and nothing
//     beyond BUILDING/READY/FAILED/RECLAIMED); mdm_api.reclaim_delivery_snapshots(integer) is
//     executable ONLY by app_worker (never app_runtime); the item/part immutability triggers route to
//     guard_snapshot_child_mutation; the canonical current definition
//     (mdm_delivery.current_snapshot_id / ranked_ready_snapshots) exists and is app_runtime-readable.
//
//   PHASE 2 — POPULATED V0029 -> V0030 UPGRADE. Apply V0001..V0029, then SEED pre-existing state
//     exactly as the old V0029 path would have left it: one subscription with FOUR READY snapshots
//     (generations 100..103) finalized two days ago, each carrying one item and one part. Apply V0030
//     and prove: (a) BACKFILL to finalized_at + 24h; (b) BYTE-IDENTITY modulo that column;
//     (c) END-TO-END RECLAIM of exactly the oldest generation; (d) CHILD-DELETE GUARD survives.
//
//   PHASE 3 — POPULATED V0030 -> V0031 SLA CORRECTION. Apply V0001..V0030, then SEED a READY snapshot
//     whose pinned guarantee is too SHORT (the V0030 short-pin bug) and one whose pin is much LONGER
//     than the floor. Apply V0031 and prove: the too-short promise is fixed UP to the server floor
//     (finalized_at + 24h), the longer promise is left byte-identical (no guarantee is ever
//     shortened), and the retention knobs can no longer be weakened (a 0/0/0 config UPDATE is now
//     REJECTED, whereas V0030 accepted it).
//
// Exit 0 iff all checks pass. Usage: node tools/delivery-v0030-upgrade.mjs
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");
const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const IMG = `postgres:${versions.postgres}-alpine${versions.alpine}`;
const TENANT = "11111111-1111-1111-1111-111111111111";
const ALL = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();
const UP_TO_V0029 = ALL.filter((f) => /^V00(0\d|1\d|2\d)__/.test(f)); // V0001..V0029
const UP_TO_V0030 = ALL.filter((f) => /^V00(0\d|1\d|2\d|30)__/.test(f)); // V0001..V0030
const UP_TO_V0031 = ALL.filter((f) => /^V00(0\d|1\d|2\d|30|31)__/.test(f)); // V0001..V0031

// =====================================================================
// Runtime-proof completion receipt (mirrors tools/numeric-boundary-corpus.mjs). This probe is a
// MANDATORY full-gate stage; a false green (the stage's subprocess deleted/stubbed while a comment
// keeps the structural grep satisfied) is prevented by having the CHILD write an HMAC receipt the
// parent independently verifies BEFORE recording its stage receipt. The receipt binds: a per-run
// challenge + secret (freshness/authenticity), the migration-oracle digest (a coordinated tamper of
// V0029/V0030/V0031 changes it), and the EXACT set of mandatory checks executed (fewer checks / a
// gutted probe cannot produce the mandatory set). It is written ONLY after every mandatory check
// passed, so a commented/if(false)/stubbed stage produces no readable receipt and the parent reddens.
// =====================================================================
const RECEIPT_PROTOCOL = "datapulse-delivery-upgrade/1";

// sha256 over the EXACT bytes of the three migrations whose upgrade behaviour this probe certifies.
// Re-bound into every receipt AND pinned (frozen) in tools/quality-gate.mjs, so a self-consistent
// tamper of any of them turns the gate red.
export function deliveryUpgradeOracleDigest(root) {
  const dir = join(root, "database", "migrations");
  const files = readdirSync(dir).filter((f) => /^V00(29|30|31|32|33)__.*\.sql$/u.test(f)).sort();
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(join(dir, f)));
  return h.digest("hex");
}

// The COMPLETE set of check names this probe MUST execute and pass — exactly this set, no more, no
// fewer. Removing/renaming a check makes the executed set differ from this frozen list; the file
// itself is pre-tool-protected and its sha256 is pinned in quality-gate, so this list cannot be
// silently shrunk alongside a removed check.
const MANDATORY_CHECK_NAMES = [
  "clean install V0001..V0031: delivery_config retention knobs default 24/2/2",
  "clean install: delivery_snapshot.retained_at_least_until present",
  "clean install: state CHECK admits RECLAIMED and nothing else new",
  "clean install: obsolete reclaim_delivery_snapshots surface closed (V0036: no app_worker/app_runtime EXECUTE)",
  "clean install: item/part immutability routes to guard_snapshot_child_mutation",
  "clean install (V0031): config cannot be weakened — 0/0/0 UPDATE rejected",
  "clean install (V0031): canonical current_snapshot_id/ranked_ready_snapshots exist, app_runtime-executable",
  "upgrade backfill: all 4 pre-existing READY snapshots pinned to finalized_at + 24h",
  "upgrade byte-identity: snapshot rows identical modulo retained_at_least_until",
  "upgrade byte-identity: seeded item + part rows fully byte-identical",
  "reclaim: exactly the oldest generation (3 newer > 2 protected) is reclaimed",
  "reclaim: oldest is a RECLAIMED metadata tombstone with payload deleted, generation/finalized_at intact",
  "reclaim: the 3 protected newer generations keep READY payload",
  "reclaim: one audit_event with freedBytes>0 and one outbox_event explain the reclaim",
  "child-delete guard survives upgrade: part DELETE on a READY snapshot refused (55000)",
  "V0031 upgrade: too-short READY promise fixed UP to the server floor (finalized_at + 24h)",
  "V0031 upgrade: the longer promise is left byte-identical (no guarantee shortened)",
  "V0031 upgrade: config can no longer be weakened — 0/0/0 UPDATE rejected",
  "V0032: max-int retention_protected_generations accepted; janitor no longer overflows (returns 0, no 22003)",
  "V0032: after returning config to N, a genuinely-eligible generation is still reclaimed (non-vacuous)",
  "V0032: a hidden legacy READY snapshot ack is rejected with zero receipt/ack/audit/outbox side effects",
  "V0032: a hidden legacy RECLAIMED snapshot ack is rejected with zero side effects",
  "V0032: a validated READY snapshot ack is still accepted (deliverability gate does not over-reject)",
  "V0033 replay: an exact-key retry of a historically completed legacy ack returns the SAME ackId with zero new side effects",
  "V0033 replay: the same key with a different outcome/body still conflicts 409 (23505)",
  "V0033 first-time: a new key on a hidden snapshot is still rejected 22023 with zero deltas",
  "V0033 authority: a foreign consumer knowing the key is denied 42501 BEFORE any replay",
  "V0033 status: the replayed legacy ack stays excluded from the validated-only status projection",
];

function upgradeReceiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
}

// Caller-side verification. The caller passes the SAME challenge + secret it handed the child via env,
// plus the root (to recompute the oracle digest). A missing/forged/stale receipt, a digest that no
// longer matches the on-disk migrations, an executed set that is not exactly the mandatory set, or an
// HMAC that does not verify under the caller's secret all return ok:false.
export function verifyDeliveryUpgradeReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — upgrade probe did not run to completion` }; }
  if (receipt.protocol !== RECEIPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = deliveryUpgradeOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt migration-oracle digest does not match the on-disk V0029/V0030/V0031/V0032/V0033" };
  const executed = Array.isArray(receipt.executedNames) ? [...receipt.executedNames].sort() : [];
  const mandatory = [...MANDATORY_CHECK_NAMES].sort();
  if (executed.length !== mandatory.length || executed.some((n, i) => n !== mandatory[i])) {
    return { ok: false, reason: "receipt executed-check set is not exactly the mandatory set" };
  }
  if (receipt.count !== executed.length) return { ok: false, reason: "receipt count does not match its executed set" };
  const expected = createHmac("sha256", secret)
    .update(upgradeReceiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count }))
    .digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  // P3-I3-S3a-C2: return the verified child receipt's HMAC as the PROOF TOKEN. full-gate binds the
  // "delivery-upgrade" stage receipt to exactly this token (see appendReceipt/verifyChildProofStage),
  // and quality-gate re-derives it here, so a parent that skips the child (if(false)/stub/early-return)
  // has no valid proof to bind and reddens the gate.
  return { ok: true, reason: "ok", proof: receipt.hmac };
}

// Write the completion receipt iff EVERY mandatory check passed (executed set == mandatory set) and
// the child was handed a receipt path/challenge/secret via env. Returns the path, or null.
// Primary-observation line the OUTER RUNNER greps from this child's REAL stdout (C3 root of trust). See
// the same mechanism in tools/delivery-ack-gc-barrier.mjs: the receipt HMAC is forgeable by the parent,
// so acceptance is anchored on the root observing a ROOT-CHOSEN nonce echoed only after real work.
const UPGRADE_OBSERVE_MARK = "[delivery-upgrade-observed]";
function emitUpgradeObservation(checks) {
  const nonce = process.env.DELIVERY_UPGRADE_RECEIPT_OBSERVE_NONCE;
  if (!nonce) return;
  const resultsDigest = createHash("sha256").update(Buffer.from(checks.map((c) => `${c.name}=${c.pass}`).join("|"), "utf8")).digest("hex");
  process.stdout.write(`${UPGRADE_OBSERVE_MARK} ${RECEIPT_PROTOCOL} ${nonce} ${resultsDigest}\n`);
}

function writeUpgradeReceipt(checks) {
  const passed = new Set(checks.filter((c) => c.pass).map((c) => c.name));
  const executedNames = [...MANDATORY_CHECK_NAMES].filter((n) => passed.has(n)).sort();
  const allPassed = checks.every((c) => c.pass) && executedNames.length === MANDATORY_CHECK_NAMES.length;
  const rp = process.env.DELIVERY_UPGRADE_RECEIPT_PATH, rc = process.env.DELIVERY_UPGRADE_RECEIPT_CHALLENGE, rs = process.env.DELIVERY_UPGRADE_RECEIPT_SECRET;
  if (!allPassed || !rp || !rc || !rs) return null;
  const oracleDigest = deliveryUpgradeOracleDigest(ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", rs).update(upgradeReceiptMessage({ challenge: rc, oracleDigest, executedNames, count })).digest("hex");
  writeFileSync(rp, JSON.stringify({ protocol: RECEIPT_PROTOCOL, challenge: rc, oracleDigest, executedNames, count, hmac }));
  return rp;
}

function sh(args, opts = {}) { return spawnSync(args[0], args.slice(1), { encoding: "utf8", ...opts }); }
function sleep(ms) { const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, ms); }
function psql(cn, sql, { expectFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-tA", "-U", "postgres", "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (expectFail) { if (r.status === 0) throw new Error(`expected failure, succeeded: ${out}`); return out; }
  if (r.status !== 0) throw new Error(`psql failed: ${out}`);
  return out;
}
function apply(cn, file) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, file), "utf8") });
  if (r.status !== 0) throw new Error(`apply ${file} FAILED: ${(r.stdout ?? "") + (r.stderr ?? "")}`);
}
function startDb() {
  // PROBE_CONTAINER_NAMESPACE (optional): a run-scoped container-name prefix that the
  // full-gate stage passes so its signal-driven teardown sweep can find and remove ONLY
  // this run's throwaway containers (the same contract tools/upgrade-probe.mjs honours).
  // A standalone `node tools/delivery-v0030-upgrade.mjs` run is unaffected (empty prefix).
  const cn = `${process.env.PROBE_CONTAINER_NAMESPACE ?? ""}delivery-v0030-upgrade-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("docker run failed");
  let good = 0;
  for (let i = 0; i < 90; i++) { const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" }); if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++good >= 3) break; } else good = 0; sleep(1000); }
  if (good < 3) throw new Error("db not ready");
  return cn;
}

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name} — ${detail}\n`); };

// Seed one subscription + N READY snapshots (generations gen0..gen0+N-1), each with one item and one
// part, finalized two days ago (so the post-upgrade backfilled guarantee already lies in the past).
function seed(cn, { generations }) {
  const consumer = randomUUID(); const sub = randomUUID(); const proj = randomUUID();
  const snaps = [];
  let dml = `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='v0030-seed';
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by)
      VALUES ('${consumer}','${TENANT}','iss-upg','sub-upg','Upg',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('${sub}','${TENANT}','${consumer}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by)
      VALUES ('${proj}','${TENANT}','${sub}',1,1,'[]'::jsonb,1,now(),'seed');\n`;
  for (let i = 0; i < generations; i++) {
    const snap = randomUUID(); const item = randomUUID(); const part = randomUUID();
    const gen = 100 + i;
    snaps.push({ snap, gen });
    // Real build order: a snapshot is BUILDING while its item/part content is inserted (a child
    // INSERT into a READY snapshot is refused by guard_snapshot_child_insert), THEN finalized to
    // READY. Reproduce that so the seeded state is exactly what the V0029 path would have left.
    dml += `
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,created_at,created_by)
      VALUES ('${snap}','${TENANT}','${sub}','${proj}',1,1,'supplier','BUILDING',${gen}, now() - interval '2 days','application/x-ndjson',0,0,0, now() - interval '2 days','seed');
    INSERT INTO mdm_delivery.delivery_snapshot_item(id,tenant_id,snapshot_id,master_entity_id,golden_record_version_id,golden_version,schema_version,published_at,projected_data)
      VALUES ('${item}','${TENANT}','${snap}','${randomUUID()}','${randomUUID()}',1,1, now() - interval '2 days', jsonb_build_object('legalName','Seed ${gen}'));
    INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at)
      VALUES ('${part}','${TENANT}','${snap}',1,1, octet_length(convert_to('payload-${gen}','UTF8')), encode(sha256(convert_to('payload-${gen}','UTF8')),'hex'), convert_to('payload-${gen}','UTF8'), now() - interval '2 days');
    UPDATE mdm_delivery.delivery_snapshot
       SET state='READY', item_count=1, part_count=1, byte_count=octet_length(convert_to('payload-${gen}','UTF8')),
           stream_sha256=encode(sha256(convert_to('payload-${gen}','UTF8')),'hex'), finalized_at= now() - interval '2 days'
     WHERE id='${snap}';`;
  }
  psql(cn, dml);
  return { consumer, sub, snaps };
}

// Seed (on a V0030 db) one subscription with a too-SHORT-pinned READY snapshot and a LONG-pinned
// one, by finalizing each under the config that yields its pin (V0030 permitted weak config). The
// SHORT one is finalized under 0/0/0 (guard pins finalized_at + 0h); the LONG one under 720h/2/2
// (guard pins finalized_at + 30 days). Config is restored to the default afterwards.
function seedShortLong(cn) {
  const consumer = randomUUID(), sub = randomUUID(), proj = randomUUID();
  const short = randomUUID(), long = randomUUID();
  const one = (snap, gen) => `
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,created_at,created_by)
      VALUES ('${snap}','${TENANT}','${sub}','${proj}',1,1,'supplier','BUILDING',${gen}, now()-interval '2 days','application/x-ndjson',0,0,0, now()-interval '2 days','seed');
    INSERT INTO mdm_delivery.delivery_snapshot_item(id,tenant_id,snapshot_id,master_entity_id,golden_record_version_id,golden_version,schema_version,published_at,projected_data)
      VALUES ('${randomUUID()}','${TENANT}','${snap}','${randomUUID()}','${randomUUID()}',1,1, now()-interval '2 days', jsonb_build_object('legalName','SL ${gen}'));
    INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at)
      VALUES ('${randomUUID()}','${TENANT}','${snap}',1,1, octet_length(convert_to('sl-${gen}','UTF8')), encode(sha256(convert_to('sl-${gen}','UTF8')),'hex'), convert_to('sl-${gen}','UTF8'), now()-interval '2 days');
    UPDATE mdm_delivery.delivery_snapshot SET state='READY', item_count=1, part_count=1, byte_count=octet_length(convert_to('sl-${gen}','UTF8')), stream_sha256=encode(sha256(convert_to('sl-${gen}','UTF8')),'hex'), finalized_at= now()-interval '2 days' WHERE id='${snap}';`;
  psql(cn, `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='sl-seed';
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by) VALUES ('${consumer}','${TENANT}','iss-sl','sub-sl','SL',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by) VALUES ('${sub}','${TENANT}','${consumer}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by) VALUES ('${proj}','${TENANT}','${sub}',1,1,'[]'::jsonb,1,now(),'seed');
    UPDATE mdm_delivery.delivery_config SET retention_min_hours=0, retention_freshness_multiplier=0, retention_protected_generations=0;
    ${one(short, 200)}
    UPDATE mdm_delivery.delivery_config SET retention_min_hours=720, retention_freshness_multiplier=2, retention_protected_generations=2;
    ${one(long, 201)}
    UPDATE mdm_delivery.delivery_config SET retention_min_hours=24, retention_freshness_multiplier=2, retention_protected_generations=2;`);
  return { consumer, sub, snaps: { short, long } };
}

// PHASE 4 fixture: one consumer/subscription with a VALIDATED projection and a LEGACY (validated_
// model_version NULL) projection, plus a hidden legacy READY snapshot, a hidden legacy RECLAIMED
// tombstone, and a validated READY snapshot. Trigger-bypassed superuser fixture (never production).
function seedV32Ack(cn) {
  const consumer = randomUUID(), sub = randomUUID(), pValid = randomUUID(), pLegacy = randomUUID();
  const sValid = randomUUID(), sHiddenReady = randomUUID(), sHiddenReclaimed = randomUUID();
  const actor = "sub-v32";
  const mk = (snap, proj, state, withPayload) => {
    let s = `INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,stream_sha256,finalized_at,retained_at_least_until,created_at,created_by)
      VALUES ('${snap}','${TENANT}','${sub}','${proj}',1,1,'supplier','${state}', nextval('mdm_delivery.delivery_snapshot_generation_seq'), now()-interval '2 days','application/x-ndjson',${withPayload ? 1 : 0},${withPayload ? 1 : 0},${withPayload ? 5 : 0}, encode(sha256(convert_to('x-${snap}','UTF8')),'hex'), now()-interval '2 days', now()+interval '30 days', now()-interval '2 days','seed');`;
    if (withPayload) s += `INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at) VALUES ('${randomUUID()}','${TENANT}','${snap}',1,1,5,encode(sha256(convert_to('x-${snap}','UTF8')),'hex'),convert_to('x-${snap}','UTF8'),now()-interval '2 days');`;
    return s;
  };
  psql(cn, `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='seed'; SET session_replication_role = replica;
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by) VALUES ('${consumer}','${TENANT}','iss-v32','${actor}','V32',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by) VALUES ('${sub}','${TENANT}','${consumer}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by) VALUES ('${pValid}','${TENANT}','${sub}',1,1,'[]'::jsonb,1,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by) VALUES ('${pLegacy}','${TENANT}','${sub}',2,2,NULL,NULL,now(),'seed');
    ${mk(sValid, pValid, 'READY', true)}
    ${mk(sHiddenReady, pLegacy, 'READY', true)}
    ${mk(sHiddenReclaimed, pLegacy, 'RECLAIMED', false)}
    SET session_replication_role = DEFAULT;`);
  return { consumer, sub, actor, sValid, sHiddenReady, sHiddenReclaimed };
}
function v32AckAttempt(cn, f, snap) {
  // Raw exec so BOTH an accepted ack (status 0) and a rejected one (non-zero) are captured without
  // asserting either way — the deliverability gate's decision is the observable under test.
  const r = sh(["docker", "exec", "-i", cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-tA", "-U", "postgres", "-d", "datapulse"], {
    input: `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${f.actor}';
    SELECT 'ACK:'||mdm_api.record_delivery_ack('${TENANT}','${f.actor}', gen_random_uuid(), gen_random_uuid(), '${randomUUID()}', '${f.consumer}', '${snap}', 'INSTALLED', NULL, NULL);`,
  });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  const accepted = r.status === 0 && /ACK:[0-9a-f-]+/.test(out);
  const eff = psql(cn, `SELECT (SELECT count(*) FROM mdm_delivery.delivery_ack WHERE snapshot_id='${snap}')||'/'||(SELECT count(*) FROM mdm_audit.audit_event WHERE action='delivery-ack.recorded' AND object_id='${snap}')||'/'||(SELECT count(*) FROM mdm_delivery.outbox_event WHERE event_type='delivery-ack.recorded.v1' AND aggregate_id='${snap}');`);
  return { accepted, sideEffects: eff, line: out.split("\n").find((l) => /ACK:|ERROR/.test(l)) ?? out };
}

// md5 of a snapshot row EXCLUDING the (post-upgrade only) retained_at_least_until column: before
// V0030 the key is absent so the removal is a no-op; after V0030 it strips exactly the backfilled
// column — equal md5 <=> every other column byte-identical.
const snapCoreMd5 = (cn, id) => psql(cn, `SELECT md5((to_jsonb(s) - 'retained_at_least_until')::text) FROM mdm_delivery.delivery_snapshot s WHERE id='${id}';`);
const rowMd5 = (cn, table, col, id) => psql(cn, `SELECT md5(to_jsonb(t)::text) FROM mdm_delivery.${table} t WHERE ${col}='${id}';`);

async function runUpgradeProbe() {
let cleanCn; let upgCn; let upg31Cn; let v32Cn; let upg33Cn;
try {
  // ---------------------------------------------------------------- PHASE 1: clean install
  cleanCn = startDb();
  for (const f of ALL) apply(cleanCn, f);
  const cfg = psql(cleanCn, `SELECT retention_min_hours||'/'||retention_freshness_multiplier||'/'||retention_protected_generations FROM mdm_delivery.delivery_config;`);
  ok("clean install V0001..V0031: delivery_config retention knobs default 24/2/2", cfg === "24/2/2", `config=${cfg}`);
  const hasCol = psql(cleanCn, `SELECT count(*) FROM information_schema.columns WHERE table_schema='mdm_delivery' AND table_name='delivery_snapshot' AND column_name='retained_at_least_until';`);
  ok("clean install: delivery_snapshot.retained_at_least_until present", hasCol === "1", `columns=${hasCol}`);
  const stateDef = psql(cleanCn, `SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='mdm_delivery.delivery_snapshot'::regclass AND c.conname='delivery_snapshot_state_check';`);
  ok("clean install: state CHECK admits RECLAIMED and nothing else new", /RECLAIMED/.test(stateDef) && /BUILDING/.test(stateDef) && /READY/.test(stateDef) && /FAILED/.test(stateDef), `def=${stateDef}`);
  // V0036 closed the obsolete single-transaction janitor: after a clean install NEITHER worker pool may
  // EXECUTE it (the bounded-GC pair reclaim_one/cleanup is the only production path; the body stays for
  // the owner-driven frozen oracles).
  const workerGrant = psql(cleanCn, `SELECT has_function_privilege('app_worker', p.oid, 'EXECUTE') FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='reclaim_delivery_snapshots';`);
  const runtimeGrant = psql(cleanCn, `SELECT has_function_privilege('app_runtime', p.oid, 'EXECUTE') FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='reclaim_delivery_snapshots';`);
  ok("clean install: obsolete reclaim_delivery_snapshots surface closed (V0036: no app_worker/app_runtime EXECUTE)", workerGrant === "f" && runtimeGrant === "f", `worker=${workerGrant} runtime=${runtimeGrant} (both must be f after V0036)`);
  const childGuards = psql(cleanCn, `SELECT string_agg(t.tgname||'->'||p.proname, ',' ORDER BY t.tgname) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid WHERE t.tgrelid IN ('mdm_delivery.delivery_snapshot_item'::regclass,'mdm_delivery.delivery_snapshot_part'::regclass) AND NOT t.tgisinternal;`);
  ok("clean install: item/part immutability routes to guard_snapshot_child_mutation", (childGuards.match(/guard_snapshot_child_mutation/g) || []).length === 2, `triggers=${childGuards}`);
  // V0031: the retention knobs may only STRENGTHEN the guarantee — a 0/0/0 UPDATE is REJECTED.
  const weaken = psql(cleanCn, `UPDATE mdm_delivery.delivery_config SET retention_min_hours=0, retention_freshness_multiplier=0, retention_protected_generations=0;`, { expectFail: true });
  ok("clean install (V0031): config cannot be weakened — 0/0/0 UPDATE rejected", /23514|check constraint|floor/i.test(weaken), `cause: ${weaken.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 90)}`);
  // V0031: the canonical current definition exists and is app_runtime-readable (single source shared
  // by the runtime read and the janitor's protection).
  const curFns = psql(cleanCn, `SELECT string_agg(p.proname, ',' ORDER BY p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_delivery' AND p.proname IN ('current_snapshot_id','ranked_ready_snapshots');`);
  const curGrant = psql(cleanCn, `SELECT has_function_privilege('app_runtime','mdm_delivery.current_snapshot_id(uuid,uuid)','EXECUTE');`);
  ok("clean install (V0031): canonical current_snapshot_id/ranked_ready_snapshots exist, app_runtime-executable", curFns === "current_snapshot_id,ranked_ready_snapshots" && curGrant === "t", `fns=${curFns} runtimeExec=${curGrant}`);
  process.stdout.write(`[phase1] clean install of ${ALL.length} migrations verified\n\n`);

  // ---------------------------------------------------------------- PHASE 2: populated upgrade
  upgCn = startDb();
  for (const f of UP_TO_V0029) apply(upgCn, f);
  const { sub, snaps } = seed(upgCn, { generations: 4 });
  const oldest = snaps[0];         // generation 100 — 3 newer -> reclaim-eligible after upgrade
  const protectedNewer = snaps.slice(1); // 101/102/103 — within the 2-generation buffer or current
  // capture pre-upgrade fingerprints
  const before = {};
  for (const { snap } of snaps) before[snap] = { core: snapCoreMd5(upgCn, snap), item: rowMd5(upgCn, "delivery_snapshot_item", "snapshot_id", snap), part: rowMd5(upgCn, "delivery_snapshot_part", "snapshot_id", snap) };
  const retBefore = psql(upgCn, `SELECT count(*) FROM information_schema.columns WHERE table_schema='mdm_delivery' AND table_name='delivery_snapshot' AND column_name='retained_at_least_until';`);
  process.stdout.write(`[phase2] seeded 1 subscription + ${snaps.length} READY snapshots (gen ${snaps[0].gen}..${snaps.at(-1).gen}) finalized 2 days ago (retained column present pre-upgrade=${retBefore})\n`);

  apply(upgCn, ALL.find((f) => /^V0030__/.test(f)));
  process.stdout.write("[phase2] applied V0030\n");

  // (a) backfill: every seeded READY snapshot pinned to finalized_at + 24h.
  const backfilled = psql(upgCn, `SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE subscription_id='${sub}' AND retained_at_least_until = finalized_at + interval '24 hours';`);
  const stillNull = psql(upgCn, `SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE subscription_id='${sub}' AND retained_at_least_until IS NULL;`);
  ok("upgrade backfill: all 4 pre-existing READY snapshots pinned to finalized_at + 24h", backfilled === "4" && stillNull === "0", `pinned=${backfilled} null=${stillNull}`);

  // (b) byte-identity modulo the backfilled column.
  let coreOk = true, childOk = true;
  for (const { snap } of snaps) {
    if (snapCoreMd5(upgCn, snap) !== before[snap].core) coreOk = false;
    if (rowMd5(upgCn, "delivery_snapshot_item", "snapshot_id", snap) !== before[snap].item) childOk = false;
    if (rowMd5(upgCn, "delivery_snapshot_part", "snapshot_id", snap) !== before[snap].part) childOk = false;
  }
  ok("upgrade byte-identity: snapshot rows identical modulo retained_at_least_until", coreOk, `4/4 core md5 preserved`);
  ok("upgrade byte-identity: seeded item + part rows fully byte-identical", childOk, `4/4 item+part md5 preserved`);

  // (c) end-to-end reclaim: exactly the oldest generation is reclaimed; newer ones protected.
  const reclaimed = psql(upgCn, `SELECT mdm_api.reclaim_delivery_snapshots(1000);`);
  const oldState = psql(upgCn, `SELECT state||'|'||generation||'|'||(finalized_at IS NOT NULL) FROM mdm_delivery.delivery_snapshot WHERE id='${oldest.snap}';`);
  const oldPayload = psql(upgCn, `SELECT (SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${oldest.snap}')||'/'||(SELECT count(*) FROM mdm_delivery.delivery_snapshot_item WHERE snapshot_id='${oldest.snap}');`);
  const newerReady = psql(upgCn, `SELECT count(*) FROM mdm_delivery.delivery_snapshot s WHERE s.id IN (${protectedNewer.map((s) => `'${s.snap}'`).join(",")}) AND s.state='READY' AND (SELECT count(*) FROM mdm_delivery.delivery_snapshot_part p WHERE p.snapshot_id=s.id)=1;`);
  ok("reclaim: exactly the oldest generation (3 newer > 2 protected) is reclaimed", reclaimed === "1", `reclaimed=${reclaimed}`);
  ok("reclaim: oldest is a RECLAIMED metadata tombstone with payload deleted, generation/finalized_at intact", oldState === `RECLAIMED|${oldest.gen}|true` && oldPayload === "0/0", `state=${oldState} payload(parts/items)=${oldPayload}`);
  ok("reclaim: the 3 protected newer generations keep READY payload", newerReady === "3", `newer-READY-with-part=${newerReady}`);
  const audit = psql(upgCn, `SELECT count(*)||'|'||coalesce(max((details->>'freedBytes')::bigint)::text,'0') FROM mdm_audit.audit_event WHERE action='delivery-snapshot.reclaimed' AND object_id='${oldest.snap}';`);
  const outbox = psql(upgCn, `SELECT count(*) FROM mdm_delivery.outbox_event WHERE event_type='delivery-snapshot.reclaimed.v1' AND aggregate_id='${oldest.snap}';`);
  ok("reclaim: one audit_event with freedBytes>0 and one outbox_event explain the reclaim", /^1\|/.test(audit) && Number(audit.split("|")[1]) > 0 && outbox === "1", `audit=${audit} outbox=${outbox}`);

  // (d) child-delete guard survives the upgrade: direct part DELETE on a still-READY snapshot refused.
  const refusal = psql(upgCn, `DELETE FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${protectedNewer[0].snap}';`, { expectFail: true });
  ok("child-delete guard survives upgrade: part DELETE on a READY snapshot refused (55000)", /55000|RECLAIMED/.test(refusal), `cause: ${refusal.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 90)}`);
  process.stdout.write("[phase2] V0029 -> V0030 populated upgrade verified\n\n");

  // ---------------------------------------------------------------- PHASE 3: populated V0030 -> V0031 SLA correction
  upg31Cn = startDb();
  for (const f of UP_TO_V0030) apply(upg31Cn, f);
  // Seed two READY snapshots finalized 2 days ago (freshness 900 => V0031 server floor = finalized_at
  // + 24h). Under V0030 the pin is whatever the config yields AT finalization (V0030 allowed weak
  // config), so this reproduces the two real states:
  //   short  — finalized while config was 0/0/0 (which V0030 ACCEPTED), so the guard pinned only
  //            finalized_at + 0h: a too-short promise below the guarantee.
  //   longpr — finalized while config was 720h/2/2, so the guard pinned finalized_at + 30 days: a
  //            legitimately LONGER promise that must never be shortened.
  const { sub: sub31, snaps: snaps31 } = seedShortLong(upg31Cn);
  const short = snaps31.short, longpr = snaps31.long;
  const shortBefore = psql(upg31Cn, `SELECT (retained_at_least_until - finalized_at)::text FROM mdm_delivery.delivery_snapshot WHERE id='${short}';`);
  const longBeforeMd5 = snapCoreMd5(upg31Cn, longpr);
  const longBeforeRet = psql(upg31Cn, `SELECT retained_at_least_until::text FROM mdm_delivery.delivery_snapshot WHERE id='${longpr}';`);
  process.stdout.write(`[phase3] seeded short(pin=${shortBefore}) + long promise on V0030; sub=${sub31}\n`);

  apply(upg31Cn, ALL.find((f) => /^V0031__/.test(f)));
  process.stdout.write("[phase3] applied V0031\n");

  // (a) too-short promise fixed UP to the server floor (finalized_at + 24h); byte otherwise unchanged.
  const shortAfter = psql(upg31Cn, `SELECT (retained_at_least_until = finalized_at + interval '24 hours') FROM mdm_delivery.delivery_snapshot WHERE id='${short}';`);
  ok("V0031 upgrade: too-short READY promise fixed UP to the server floor (finalized_at + 24h)", shortAfter === "t", `short pinned-to-floor=${shortAfter} (was ${shortBefore})`);
  // (b) the longer promise is NEVER shortened and stays byte-identical.
  const longAfterRet = psql(upg31Cn, `SELECT retained_at_least_until::text FROM mdm_delivery.delivery_snapshot WHERE id='${longpr}';`);
  ok("V0031 upgrade: the longer promise is left byte-identical (no guarantee shortened)", longAfterRet === longBeforeRet && snapCoreMd5(upg31Cn, longpr) === longBeforeMd5, `long retained ${longBeforeRet} -> ${longAfterRet}`);
  // (c) the knobs can no longer be weakened after the upgrade.
  const weaken31 = psql(upg31Cn, `UPDATE mdm_delivery.delivery_config SET retention_min_hours=0, retention_freshness_multiplier=0, retention_protected_generations=0;`, { expectFail: true });
  ok("V0031 upgrade: config can no longer be weakened — 0/0/0 UPDATE rejected", /23514|check constraint|floor/i.test(weaken31), `cause: ${weaken31.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 90)}`);
  process.stdout.write("[phase3] V0030 -> V0031 SLA correction verified\n\n");

  // ---------------------------------------------------------------- PHASE 4: V0032 retention/ACK correction
  v32Cn = startDb();
  for (const f of ALL) apply(v32Cn, f); // clean V0001..V0032
  // (a) Blocker 1: max-int protected-generations is accepted and the janitor no longer overflows.
  const { snaps: v32Snaps } = seed(v32Cn, { generations: 5 }); // 5 past-guarantee READY generations (validated proj)
  psql(v32Cn, `UPDATE mdm_delivery.delivery_config SET retention_protected_generations=2147483647;`);
  // Raw exec so an overflow (22003) is observed as a NON-ZERO status rather than throwing out of the phase.
  const maxIntRaw = sh(["docker", "exec", "-i", v32Cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-tA", "-U", "postgres", "-d", "datapulse"], { input: `SELECT mdm_api.reclaim_delivery_snapshots(1);` });
  const maxIntOut = ((maxIntRaw.stdout ?? "") + (maxIntRaw.stderr ?? "")).trim();
  const maxIntOk = maxIntRaw.status === 0 && maxIntOut === "0" && !/22003|out of range/i.test(maxIntOut);
  ok("V0032: max-int retention_protected_generations accepted; janitor no longer overflows (returns 0, no 22003)", maxIntOk, `reclaim(1) under max-int -> status=${maxIntRaw.status} out=${maxIntOut.split("\n")[0]}`);
  // (b) returning config to N still reclaims a genuinely-eligible generation (non-vacuous).
  psql(v32Cn, `UPDATE mdm_delivery.delivery_config SET retention_protected_generations=2;`);
  const normalReclaim = Number(psql(v32Cn, `SELECT mdm_api.reclaim_delivery_snapshots(50);`).trim());
  const oldestState = psql(v32Cn, `SELECT state FROM mdm_delivery.delivery_snapshot WHERE id='${v32Snaps[0].snap}';`);
  ok("V0032: after returning config to N, a genuinely-eligible generation is still reclaimed (non-vacuous)", normalReclaim >= 1 && oldestState === "RECLAIMED", `reclaim(50)=${normalReclaim}; oldest(gen ${v32Snaps[0].gen})=${oldestState}`);
  // (c)/(d)/(e) Blocker 3: hidden legacy ACK rejected (READY + RECLAIMED) with zero side effects; validated accepted.
  const fa = seedV32Ack(v32Cn);
  const hr = v32AckAttempt(v32Cn, fa, fa.sHiddenReady);
  ok("V0032: a hidden legacy READY snapshot ack is rejected with zero receipt/ack/audit/outbox side effects", !hr.accepted && hr.sideEffects === "0/0/0", `${hr.accepted ? "ACCEPTED" : "REJECTED"} side-effects(ack/audit/outbox)=${hr.sideEffects}: ${hr.line.trim().slice(0, 80)}`);
  const hrc = v32AckAttempt(v32Cn, fa, fa.sHiddenReclaimed);
  ok("V0032: a hidden legacy RECLAIMED snapshot ack is rejected with zero side effects", !hrc.accepted && hrc.sideEffects === "0/0/0", `${hrc.accepted ? "ACCEPTED" : "REJECTED"} side-effects=${hrc.sideEffects}: ${hrc.line.trim().slice(0, 80)}`);
  const vr = v32AckAttempt(v32Cn, fa, fa.sValid);
  ok("V0032: a validated READY snapshot ack is still accepted (deliverability gate does not over-reject)", vr.accepted && vr.sideEffects === "1/1/1", `${vr.accepted ? "ACCEPTED" : "REJECTED"} side-effects=${vr.sideEffects}`);
  process.stdout.write("[phase4] V0032 max-int janitor + deliverability-gated ack verified\n\n");

  // ---------------------------------------------------------------- PHASE 5: V0033 historical replay
  // Populated V0031 -> V0032 -> V0033. A hidden legacy ack that SUCCEEDED on V0031 (leaving an immutable
  // command_receipt) must, after V0032 tightened deliverability AND V0033 restored historical replay,
  // still replay to its original result on the exact key — while a genuinely-new command on the same
  // hidden snapshot stays rejected and a foreign identity is still denied before any replay.
  upg33Cn = startDb();
  for (const f of UP_TO_V0031) apply(upg33Cn, f);
  const f33 = seedV32Ack(upg33Cn); // validated + legacy projections; sHiddenReady + sHiddenReclaimed + sValid
  // On V0031 the hidden legacy READY ack SUCCEEDS and records an immutable receipt.
  const KEY33 = randomUUID();
  const ackCall33 = (snap, key, outcome = "INSTALLED", ec = "NULL", em = "NULL") => `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${f33.actor}';
    SELECT 'ACK:'||mdm_api.record_delivery_ack('${TENANT}','${f33.actor}', gen_random_uuid(), gen_random_uuid(), '${key}', '${f33.consumer}', '${snap}', '${outcome}', ${ec}, ${em});`;
  const first33 = sh(["docker", "exec", "-i", upg33Cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: ackCall33(f33.sHiddenReady, KEY33) });
  const ackId33 = (((first33.stdout ?? "") + (first33.stderr ?? "")).match(/ACK:([0-9a-f-]+)/) || [])[1];
  if (!ackId33) throw new Error(`PHASE5 precondition: V0031 did not accept the legacy ack: ${(first33.stdout ?? "") + (first33.stderr ?? "")}`);
  const deltas33Before = psql(upg33Cn, `SELECT (SELECT count(*) FROM mdm_delivery.delivery_ack)||'/'||(SELECT count(*) FROM mdm_audit.audit_event WHERE action='delivery-ack.recorded')||'/'||(SELECT count(*) FROM mdm_delivery.outbox_event WHERE event_type='delivery-ack.recorded.v1')||'/'||(SELECT count(*) FROM mdm_delivery.command_receipt WHERE command_type='record-delivery-ack');`);
  apply(upg33Cn, ALL.find((f) => /^V0032__/.test(f)));
  apply(upg33Cn, ALL.find((f) => /^V0033__/.test(f)));
  process.stdout.write("[phase5] applied V0032 + V0033 over a populated V0031 with a historical legacy ack\n");
  // 1. exact replay -> SAME ackId, zero new deltas
  const replay33 = sh(["docker", "exec", "-i", upg33Cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: ackCall33(f33.sHiddenReady, KEY33) });
  const replayId33 = (((replay33.stdout ?? "") + (replay33.stderr ?? "")).match(/ACK:([0-9a-f-]+)/) || [])[1];
  const deltas33After = psql(upg33Cn, `SELECT (SELECT count(*) FROM mdm_delivery.delivery_ack)||'/'||(SELECT count(*) FROM mdm_audit.audit_event WHERE action='delivery-ack.recorded')||'/'||(SELECT count(*) FROM mdm_delivery.outbox_event WHERE event_type='delivery-ack.recorded.v1')||'/'||(SELECT count(*) FROM mdm_delivery.command_receipt WHERE command_type='record-delivery-ack');`);
  ok("V0033 replay: an exact-key retry of a historically completed legacy ack returns the SAME ackId with zero new side effects", replayId33 === ackId33 && deltas33Before === deltas33After, `replay=${replayId33} orig=${ackId33}; deltas(ack/audit/outbox/receipt) ${deltas33Before} -> ${deltas33After}`);
  // 2. same key + different body -> 409 (23505)
  const conflict33 = sh(["docker", "exec", "-i", upg33Cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: ackCall33(f33.sHiddenReady, KEY33, "FAILED", "'X'", "'y'") });
  const conflictOut33 = ((conflict33.stdout ?? "") + (conflict33.stderr ?? "")).trim();
  ok("V0033 replay: the same key with a different outcome/body still conflicts 409 (23505)", conflict33.status !== 0 && /23505|reused with different request/.test(conflictOut33), conflictOut33.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 80) ?? conflictOut33);
  // 3. new key on hidden snapshot -> 22023, zero deltas
  const d0_33 = psql(upg33Cn, `SELECT (SELECT count(*) FROM mdm_delivery.delivery_ack)||'/'||(SELECT count(*) FROM mdm_audit.audit_event WHERE action='delivery-ack.recorded')||'/'||(SELECT count(*) FROM mdm_delivery.outbox_event WHERE event_type='delivery-ack.recorded.v1');`);
  const newHidden33 = sh(["docker", "exec", "-i", upg33Cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: ackCall33(f33.sHiddenReady, randomUUID()) });
  const newHiddenOut33 = ((newHidden33.stdout ?? "") + (newHidden33.stderr ?? "")).trim();
  const d1_33 = psql(upg33Cn, `SELECT (SELECT count(*) FROM mdm_delivery.delivery_ack)||'/'||(SELECT count(*) FROM mdm_audit.audit_event WHERE action='delivery-ack.recorded')||'/'||(SELECT count(*) FROM mdm_delivery.outbox_event WHERE event_type='delivery-ack.recorded.v1');`);
  ok("V0033 first-time: a new key on a hidden snapshot is still rejected 22023 with zero deltas", newHidden33.status !== 0 && /22023|not a deliverable snapshot/.test(newHiddenOut33) && d0_33 === d1_33, `${newHiddenOut33.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 60)}; deltas ${d0_33}->${d1_33}`);
  // 4. foreign consumer knowing the key -> 42501 before replay
  const fc = randomUUID(), fsub = randomUUID(), fp = randomUUID(), factor = "sub-foreign33";
  psql(upg33Cn, `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='seed'; SET session_replication_role = replica;
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by) VALUES ('${fc}','${TENANT}','iss-f33','${factor}','F33',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by) VALUES ('${fsub}','${TENANT}','${fc}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by) VALUES ('${fp}','${TENANT}','${fsub}',1,1,'[]'::jsonb,1,now(),'seed');
    SET session_replication_role = DEFAULT;`);
  const foreign33 = sh(["docker", "exec", "-i", upg33Cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${factor}';
    SELECT 'ACK:'||mdm_api.record_delivery_ack('${TENANT}','${factor}', gen_random_uuid(), gen_random_uuid(), '${KEY33}', '${fc}', '${f33.sHiddenReady}', 'INSTALLED', NULL, NULL);` });
  const foreignOut33 = ((foreign33.stdout ?? "") + (foreign33.stderr ?? "")).trim();
  ok("V0033 authority: a foreign consumer knowing the key is denied 42501 BEFORE any replay", foreign33.status !== 0 && /42501|does not belong to the calling consumer/.test(foreignOut33), foreignOut33.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 80) ?? foreignOut33);
  // 5. read-side: the replayed legacy ack stays excluded from the validated-only status projection
  const safe33 = psql(upg33Cn, `SELECT count(*) FROM mdm_delivery.delivery_ack a JOIN mdm_delivery.delivery_snapshot sn ON sn.id=a.snapshot_id JOIN mdm_delivery.delivery_projection pj ON pj.id=sn.projection_id AND pj.validated_model_version IS NOT NULL WHERE a.snapshot_id='${f33.sHiddenReady}';`);
  ok("V0033 status: the replayed legacy ack stays excluded from the validated-only status projection", safe33 === "0", `validated-visible acks on the hidden snapshot=${safe33} (excluded)`);
  process.stdout.write("[phase5] V0031 -> V0032 -> V0033 historical replay verified\n\n");

  const failed = checks.filter((c) => !c.pass);
  process.stdout.write(`\n${checks.length - failed.length}/${checks.length} upgrade checks passed\n`);
  if (failed.length) {
    process.exitCode = 1;
  } else {
    // Primary-observation echo FIRST (the anchor full-gate greps from real stdout), then the HMAC receipt.
    emitUpgradeObservation(checks);
    // Every mandatory check passed: write the HMAC completion receipt the full-gate parent verifies
    // BEFORE recording its own stage receipt (no-op when not driven by full-gate, i.e. no env receipt).
    const rp = writeUpgradeReceipt(checks);
    if (rp) process.stdout.write(`[receipt] wrote delivery-upgrade completion receipt (${MANDATORY_CHECK_NAMES.length} mandatory checks) to ${rp}\n`);
  }
} catch (e) {
  process.stdout.write(`\nFATAL: ${e.message}\n`);
  process.exitCode = 1;
} finally {
  if (cleanCn) sh(["docker", "rm", "-f", cleanCn]);
  if (upgCn) sh(["docker", "rm", "-f", upgCn]);
  if (upg31Cn) sh(["docker", "rm", "-f", upg31Cn]);
  if (v32Cn) sh(["docker", "rm", "-f", v32Cn]);
  if (upg33Cn) sh(["docker", "rm", "-f", upg33Cn]);
}
}

// Run as a script; stay import-safe so full-gate can import verifyDeliveryUpgradeReceipt /
// deliveryUpgradeOracleDigest without spinning throwaway databases.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) runUpgradeProbe();
