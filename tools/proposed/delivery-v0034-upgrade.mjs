// P3-I3-S3c — populated migration-upgrade oracle for the bounded retention GC schema
// (V0033 -> V0034 + the V0035 cleanup correction + the V0036 obsolete-janitor closure).
//
// Throwaway-postgres phases (style of tools/delivery-v0030-upgrade.mjs):
//
//   PHASE 1 — CLEAN INSTALL V0001..V0035. Confirm the bounded-GC surface exists and is least-privilege:
//     mdm_api.reclaim_one_delivery_snapshot() and mdm_api.cleanup_reclaimed_delivery_payload(integer)
//     are EXECUTE-able by app_worker ONLY (never app_runtime, never PUBLIC); the frozen V0032
//     reclaim_delivery_snapshots(integer) is still present and app_worker-executable (byte-identical,
//     unused by production but kept for the S3a oracles); V0034/V0035 introduced NO new table, column or
//     RLS policy in mdm_delivery (only the functions) — measured as a DELTA across exactly those two
//     migrations rather than as an absolute count (see the note at the check itself).
//
//   PHASE 2 — POPULATED V0033 -> V0034 -> V0035 UPGRADE. Apply V0001..V0033, then SEED state exactly as
//     the pre-V0034 world would have left it: one subscription with FOUR READY snapshots (gen 100..103)
//     finalized two days ago (so the pinned 24h guarantee is already in the past) each carrying a few
//     items+parts, PLUS one HISTORICAL RECLAIMED tombstone with NO residual payload (a generation the
//     old single-transaction janitor already reclaimed AND payload-deleted in one shot). Apply V0034,
//     then SEED the V0034-era STRANDED ORPHAN state (a RECLAIMED tombstone with residual items but NO
//     parts — the state the V0034 cleanup fall-through could commit under concurrency), then apply V0035
//     and prove: (a) the upgrades change NO pre-existing row (snapshot md5 byte-identical across both);
//     (b) the V0035 one-time repair deletes the orphaned items (the stranded tombstone converges to
//     items=parts=0) WITHOUT emitting new audit/outbox; (c) reclaim_one tombstones EXACTLY the oldest
//     eligible (gen 100) with its payload retained (deferred), one audit + one outbox; (d) cleanup
//     drains gen 100's payload to zero items+parts and does NOT re-emit audit/outbox; (e) the HISTORICAL
//     already-clean RECLAIMED tombstone is NOT re-processed and its metadata is intact; (f) the
//     protected newer generations keep their READY payload.
//
// Exit 0 iff all checks pass. Usage: node tools/delivery-v0034-upgrade.mjs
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
const UP_TO_V0033 = ALL.filter((f) => /^V00(0\d|1\d|2\d|3[0-3])__/.test(f)); // V0001..V0033
// The two migrations whose schema delta this probe certifies, and everything after them. Expressed as
// NUMERIC bounds, so a later migration can never silently join either set the way it could a
// "not-V00xx" filter.
const V0034_V0035 = ALL.filter((f) => [34, 35].includes(Number(f.slice(1, 5))));
const AFTER_V0035 = ALL.filter((f) => Number(f.slice(1, 5)) > 35);

// =====================================================================
// Runtime-proof completion receipt (mirrors tools/delivery-v0030-upgrade.mjs). This probe is a MANDATORY
// full-gate stage; a false green (its subprocess deleted/stubbed while a source grep stays satisfied) is
// prevented by having the CHILD write an HMAC receipt the parent independently verifies BEFORE recording
// its stage receipt. The receipt binds: a per-run challenge + secret, the bounded-GC migration-oracle
// digest (a coordinated tamper of V0033/V0034/V0035 changes it), and the EXACT set of mandatory checks.
// =====================================================================
const V34_RECEIPT_PROTOCOL = "datapulse-delivery-v0034-upgrade/1";

// sha256 over the EXACT bytes of the migrations whose upgrade behaviour this probe certifies.
export function deliveryV34UpgradeOracleDigest(root) {
  const dir = join(root, "database", "migrations");
  const files = readdirSync(dir).filter((f) => /^V00(33|34|35|36)__.*\.sql$/u.test(f)).sort();
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(join(dir, f)));
  return h.digest("hex");
}

// The COMPLETE set of check names this probe MUST execute and pass — exactly this set.
const MANDATORY_CHECK_NAMES = [
  "clean install: both bounded-GC functions exist",
  "clean install: reclaim_one/cleanup EXECUTE by app_worker ONLY (never app_runtime)",
  "clean install: PUBLIC has no EXECUTE on cleanup",
  "clean install: obsolete reclaim_delivery_snapshots closed (V0036: grant=f, 42501 under app_worker, body present for oracles)",
  "clean install: V0034/V0035 introduced no new table and no new delivery_snapshot column",
  "upgrade: V0034+V0035 apply cleanly and change NO pre-existing snapshot row (md5 byte-identical)",
  "upgrade: the V0035 repair drains a stranded V0034 orphan (items without parts) to zero, with no new evidence",
  "upgrade: reclaim_one tombstones exactly the oldest eligible generation (payload retained, audit/outbox 1/1)",
  "upgrade: cleanup drains the tombstoned generation to zero payload; audit/outbox not re-emitted",
  "upgrade: the historical already-clean RECLAIMED tombstone is not re-processed (metadata intact, no new evidence)",
  "upgrade: the protected newer generations keep their READY payload",
  "upgrade: populated V0035->V0036 closes the obsolete janitor (grant=f, 42501 under app_worker, zero side effects)",
];

function v34ReceiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [V34_RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
}

// Caller-side verification. Returns { ok, reason, proof } exactly like the sibling child-proof probes.
export function verifyDeliveryV34UpgradeReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — upgrade probe did not run to completion` }; }
  if (receipt.protocol !== V34_RECEIPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = deliveryV34UpgradeOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt migration-oracle digest does not match the on-disk V0033/V0034/V0035/V0036" };
  const executed = Array.isArray(receipt.executedNames) ? [...receipt.executedNames].sort() : [];
  const mandatory = [...MANDATORY_CHECK_NAMES].sort();
  if (executed.length !== mandatory.length || executed.some((n, i) => n !== mandatory[i])) {
    return { ok: false, reason: "receipt executed-check set is not exactly the mandatory set" };
  }
  if (receipt.count !== executed.length) return { ok: false, reason: "receipt count does not match its executed set" };
  const expected = createHmac("sha256", secret)
    .update(v34ReceiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count }))
    .digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok", proof: receipt.hmac };
}

// Primary-observation line the OUTER RUNNER greps out of this child's REAL stdout (C3 root of trust).
const V34_OBSERVE_MARK = "[delivery-v0034-upgrade-observed]";
function emitObservation(checks) {
  const nonce = process.env.DELIVERY_V34_UPGRADE_RECEIPT_OBSERVE_NONCE;
  if (!nonce) return;
  const resultsDigest = createHash("sha256").update(Buffer.from(checks.map((c) => `${c.name}=${c.pass}`).join("|"), "utf8")).digest("hex");
  process.stdout.write(`${V34_OBSERVE_MARK} ${V34_RECEIPT_PROTOCOL} ${nonce} ${resultsDigest}\n`);
}

function writeV34Receipt(checks) {
  const passed = new Set(checks.filter((c) => c.pass).map((c) => c.name));
  const executedNames = [...MANDATORY_CHECK_NAMES].filter((n) => passed.has(n)).sort();
  const allPassed = checks.every((c) => c.pass) && executedNames.length === MANDATORY_CHECK_NAMES.length;
  const rp = process.env.DELIVERY_V34_UPGRADE_RECEIPT_PATH, rc = process.env.DELIVERY_V34_UPGRADE_RECEIPT_CHALLENGE, rs = process.env.DELIVERY_V34_UPGRADE_RECEIPT_SECRET;
  if (!allPassed || !rp || !rc || !rs) return null;
  const oracleDigest = deliveryV34UpgradeOracleDigest(ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", rs).update(v34ReceiptMessage({ challenge: rc, oracleDigest, executedNames, count })).digest("hex");
  writeFileSync(rp, JSON.stringify({ protocol: V34_RECEIPT_PROTOCOL, challenge: rc, oracleDigest, executedNames, count, hmac }));
  return rp;
}

function sh(a, o = {}) { return spawnSync(a[0], a.slice(1), { encoding: "utf8", ...o }); }
function sleep(ms) { const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, ms); }
function psql(cn, sql, { expectFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (expectFail) { if (r.status === 0) throw new Error(`expected failure, succeeded: ${out}`); return out; }
  if (r.status !== 0) throw new Error(`psql failed: ${out}`);
  return out;
}
function apply(cn, file) { const r = sh(["docker", "exec", "-i", cn, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, file), "utf8") }); if (r.status !== 0) throw new Error(`apply ${file}: ${(r.stdout ?? "") + (r.stderr ?? "")}`); }
function startDb() {
  const cn = `${process.env.PROBE_CONTAINER_NAMESPACE ?? ""}delivery-v0034-upgrade-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("run failed");
  let g = 0; for (let i = 0; i < 90; i++) { const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" }); if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++g >= 3) break; } else g = 0; sleep(1000); } if (g < 3) throw new Error("not ready"); return cn;
}

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name} — ${detail}\n`); };

// Seed one subscription with 4 READY generations (gen 100..) each with `items` items across ceil(items/3)
// parts, finalized 2 days ago (lapsed), plus one historical RECLAIMED tombstone with NO payload.
function seed(cn, items) {
  const consumer = randomUUID(), sub = randomUUID(), proj = randomUUID();
  const snaps = []; const parts = Math.max(1, Math.ceil(items / 3)); const perPart = Math.max(1, Math.ceil(items / parts));
  const histReclaimed = randomUUID();
  let dml = `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='seed'; SET session_replication_role=replica;
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by) VALUES ('${consumer}','${TENANT}','iss-u34','sub-u34','U34',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by) VALUES ('${sub}','${TENANT}','${consumer}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by) VALUES ('${proj}','${TENANT}','${sub}',1,1,'[]'::jsonb,1,now(),'seed');
    -- historical RECLAIMED tombstone (no payload) — reclaimed+cleaned by the old single-tx janitor
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,stream_sha256,finalized_at,retained_at_least_until,created_at,created_by)
      VALUES ('${histReclaimed}','${TENANT}','${sub}','${proj}',1,1,'supplier','RECLAIMED',50, now()-interval '10 days','application/x-ndjson',999,9,9990, repeat('c',64), now()-interval '10 days', now()-interval '9 days', now()-interval '10 days','seed');\n`;
  for (let i = 0; i < 4; i++) {
    const snap = randomUUID(); const gen = 100 + i; snaps.push({ snap, gen });
    dml += `INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,stream_sha256,finalized_at,retained_at_least_until,created_at,created_by)
      VALUES ('${snap}','${TENANT}','${sub}','${proj}',1,1,'supplier','READY',${gen}, now()-interval '2 days','application/x-ndjson',${items},${parts},${items * 10}, repeat('a',64), now()-interval '2 days', now()-interval '2 days'+interval '24 hours', now()-interval '2 days','seed');
    INSERT INTO mdm_delivery.delivery_snapshot_item(id,tenant_id,snapshot_id,master_entity_id,golden_record_version_id,golden_version,schema_version,published_at,projected_data)
      SELECT md5('${snap}-i'||g)::uuid,'${TENANT}','${snap}',md5('m-${snap}-'||g)::uuid,md5('gr-${snap}-'||g)::uuid,1,1, now()-interval '2 days', jsonb_build_object('legalName','U ${gen} '||g) FROM generate_series(1,${items}) g;
    INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at)
      SELECT md5('${snap}-p'||p)::uuid,'${TENANT}','${snap}',p,${perPart},${perPart * 10}, repeat('b',64), convert_to('pl-${snap}-'||p,'UTF8'), now()-interval '2 days' FROM generate_series(1,${parts}) p;\n`;
  }
  dml += `SET session_replication_role=DEFAULT;`;
  psql(cn, dml);
  return { consumer, sub, snaps, histReclaimed };
}

// Seed (on a V0034 database) the STRANDED ORPHAN the V0034 fall-through could commit under concurrency:
// a RECLAIMED tombstone with residual ITEMS but NO parts. Trigger-bypassed superuser fixture.
function seedOrphan(cn, sub, proj) {
  const orphan = randomUUID();
  psql(cn, `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='seed'; SET session_replication_role=replica;
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,stream_sha256,finalized_at,retained_at_least_until,created_at,created_by)
      VALUES ('${orphan}','${TENANT}','${sub}','${proj}',1,1,'supplier','RECLAIMED',60, now()-interval '5 days','application/x-ndjson',3,1,30, repeat('d',64), now()-interval '5 days', now()-interval '4 days', now()-interval '5 days','seed');
    INSERT INTO mdm_delivery.delivery_snapshot_item(id,tenant_id,snapshot_id,master_entity_id,golden_record_version_id,golden_version,schema_version,published_at,projected_data)
      SELECT md5('${orphan}-i'||g)::uuid,'${TENANT}','${orphan}',md5('m-${orphan}-'||g)::uuid,md5('gr-${orphan}-'||g)::uuid,1,1, now()-interval '5 days', jsonb_build_object('legalName','Orphan '||g) FROM generate_series(1,3) g;
    SET session_replication_role=DEFAULT;`);
  return orphan;
}
const grant = (cn, role, fn) => psql(cn, `SELECT has_function_privilege('${role}', p.oid, 'EXECUTE') FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='${fn}' LIMIT 1;`);
const snapMd5 = (cn, id) => psql(cn, `SELECT md5(to_jsonb(s)::text) FROM mdm_delivery.delivery_snapshot s WHERE id='${id}';`);
const st = (cn, id) => psql(cn, `SELECT state||'|'||item_count||'|'||(SELECT count(*) FROM mdm_delivery.delivery_snapshot_item i WHERE i.snapshot_id=s.id)||'|'||(SELECT count(*) FROM mdm_delivery.delivery_snapshot_part p WHERE p.snapshot_id=s.id) FROM mdm_delivery.delivery_snapshot s WHERE id='${id}';`);
const evid = (cn, id) => psql(cn, `SELECT (SELECT count(*) FROM mdm_audit.audit_event WHERE object_id='${id}' AND action='delivery-snapshot.reclaimed')||'/'||(SELECT count(*) FROM mdm_delivery.outbox_event WHERE aggregate_id='${id}' AND event_type='delivery-snapshot.reclaimed.v1');`);
// The mdm_delivery schema surface this probe holds V0034/V0035 to. Counted as one string so the check
// reports WHAT moved, not merely that something did. information_schema.tables covers views too, which
// is deliberate: a view is as much new surface as a table.
const deliverySurface = (cn) => psql(cn, `SELECT (SELECT count(*) FROM information_schema.tables WHERE table_schema='mdm_delivery')||' tables/'||(SELECT count(*) FROM information_schema.columns WHERE table_schema='mdm_delivery' AND table_name='delivery_snapshot')||' snapshot-cols';`);

async function run() {
let cleanCn, upgCn;
try {
  // ---------- PHASE 1: clean install ----------
  cleanCn = startDb();
  // The schema invariant is measured as a DELTA across EXACTLY V0034+V0035, then the remaining
  // migrations are applied so every other phase-1 check still runs against a full install.
  //
  // It used to be an ABSOLUTE pin (mdm_delivery == 14 tables, delivery_snapshot == 21 columns) taken
  // after applying every migration. That asserted "mdm_delivery never grows again" — which is not what
  // this check is named for, and not something any probe can promise on behalf of future work. V0040
  // legitimately adds mdm_delivery.delivery_redrive plus the two pipeline-state views, and reddened it.
  // A delta keeps the tripwire exactly as strict for the two migrations this oracle certifies (a stray
  // ALTER TABLE ADD COLUMN slipping into the bounded-GC surface still fails it) while being immune to
  // every later migration, which is the only form of the claim that can stay true.
  for (const f of UP_TO_V0033) apply(cleanCn, f);
  const deliverySurfaceBefore = deliverySurface(cleanCn);
  for (const f of V0034_V0035) apply(cleanCn, f);
  const deliverySurfaceAfter = deliverySurface(cleanCn);
  for (const f of AFTER_V0035) apply(cleanCn, f);
  const fns = psql(cleanCn, `SELECT string_agg(proname, ',' ORDER BY proname) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND proname IN ('reclaim_one_delivery_snapshot','cleanup_reclaimed_delivery_payload');`);
  ok("clean install: both bounded-GC functions exist", fns === "cleanup_reclaimed_delivery_payload,reclaim_one_delivery_snapshot", `functions=${fns}`);
  const r1w = grant(cleanCn, "app_worker", "reclaim_one_delivery_snapshot"), r1r = grant(cleanCn, "app_runtime", "reclaim_one_delivery_snapshot");
  const c1w = grant(cleanCn, "app_worker", "cleanup_reclaimed_delivery_payload"), c1r = grant(cleanCn, "app_runtime", "cleanup_reclaimed_delivery_payload");
  ok("clean install: reclaim_one/cleanup EXECUTE by app_worker ONLY (never app_runtime)", r1w === "t" && r1r === "f" && c1w === "t" && c1r === "f", `reclaim_one worker/runtime=${r1w}/${r1r}; cleanup worker/runtime=${c1w}/${c1r}`);
  const pubR = psql(cleanCn, `SELECT has_function_privilege('public', 'mdm_api.cleanup_reclaimed_delivery_payload(integer)', 'EXECUTE');`);
  ok("clean install: PUBLIC has no EXECUTE on cleanup", pubR === "f", `public exec=${pubR}`);
  // V0036 closed the obsolete single-transaction janitor. The body must still EXIST (the frozen S3a
  // oracles drive it as the database owner), but NO worker pool may EXECUTE it, and a live call under
  // the app_worker role must be denied 42501 BEFORE the body runs (zero side effects by construction).
  const v32w = grant(cleanCn, "app_worker", "reclaim_delivery_snapshots");
  const v32present = psql(cleanCn, `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='reclaim_delivery_snapshots';`);
  const denied = psql(cleanCn, `SET ROLE app_worker; SELECT mdm_api.reclaim_delivery_snapshots(1);`, { expectFail: true });
  ok("clean install: obsolete reclaim_delivery_snapshots closed (V0036: grant=f, 42501 under app_worker, body present for oracles)",
    v32w === "f" && v32present === "1" && /permission denied|42501/i.test(denied),
    `worker-exec=${v32w} (must be f); body present=${v32present}; live app_worker call -> ${denied.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 70)}`);
  ok("clean install: V0034/V0035 introduced no new table and no new delivery_snapshot column",
    deliverySurfaceBefore === deliverySurfaceAfter,
    `mdm_delivery surface across V0034+V0035: ${deliverySurfaceBefore} -> ${deliverySurfaceAfter} (delta must be empty)`);
  process.stdout.write(`[phase1] clean V0001..V0035 verified\n\n`);

  // ---------- PHASE 2: populated V0033 -> V0034 -> V0035 ----------
  upgCn = startDb();
  for (const f of UP_TO_V0033) apply(upgCn, f);
  const f = seed(upgCn, 6);
  const oldest = f.snaps[0], protectedNewer = f.snaps.slice(1);
  const beforeMd5 = snapMd5(upgCn, oldest.snap);
  const histBefore = snapMd5(upgCn, f.histReclaimed);
  process.stdout.write(`[phase2] seeded on V0033: 4 READY gens + 1 historical clean RECLAIMED tombstone\n`);

  apply(upgCn, ALL.find((x) => /^V0034__/.test(x)));
  // Seed the V0034-era stranded orphan (RECLAIMED, items>0, parts=0) BEFORE the V0035 repair.
  const proj = psql(upgCn, `SELECT id FROM mdm_delivery.delivery_projection WHERE subscription_id='${f.sub}' LIMIT 1;`);
  const orphan = seedOrphan(upgCn, f.sub, proj);
  const orphanBefore = st(upgCn, orphan);
  apply(upgCn, ALL.find((x) => /^V0035__/.test(x)));
  process.stdout.write(`[phase2] applied V0034, seeded stranded orphan (${orphanBefore}), applied V0035\n`);
  // (a) byte-identity: the upgrades changed no pre-existing row.
  ok("upgrade: V0034+V0035 apply cleanly and change NO pre-existing snapshot row (md5 byte-identical)", snapMd5(upgCn, oldest.snap) === beforeMd5 && snapMd5(upgCn, f.histReclaimed) === histBefore, `oldest + historical tombstone md5 preserved across V0034+V0035`);
  // (b) the V0035 one-time repair drained the stranded orphan, with no new evidence.
  ok("upgrade: the V0035 repair drains a stranded V0034 orphan (items without parts) to zero, with no new evidence", orphanBefore === "RECLAIMED|3|3|0" && st(upgCn, orphan) === "RECLAIMED|3|0|0" && evid(upgCn, orphan) === "0/0", `orphan ${orphanBefore} -> ${st(upgCn, orphan)}; evidence=${evid(upgCn, orphan)} (repair emits nothing)`);
  // (c) transition tombstones exactly the oldest eligible with payload retained.
  const rid = psql(upgCn, `SELECT coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');`);
  ok("upgrade: reclaim_one tombstones exactly the oldest eligible generation (payload retained, audit/outbox 1/1)", rid === oldest.snap && st(upgCn, oldest.snap) === "RECLAIMED|6|6|2" && evid(upgCn, oldest.snap) === "1/1", `reclaim_one -> ${rid.slice(0, 12)}; oldest state=${st(upgCn, oldest.snap)} evidence=${evid(upgCn, oldest.snap)}`);
  // (d) cleanup drains oldest payload; audit/outbox not re-emitted.
  let calls = 0; for (;;) { const d = Number(psql(upgCn, `SELECT mdm_api.cleanup_reclaimed_delivery_payload(1000);`)); calls++; if (d === 0) break; if (calls > 50) break; }
  ok("upgrade: cleanup drains the tombstoned generation to zero payload; audit/outbox not re-emitted", st(upgCn, oldest.snap) === "RECLAIMED|6|0|0" && evid(upgCn, oldest.snap) === "1/1", `after ${calls} cleanup calls: oldest=${st(upgCn, oldest.snap)}, evidence=${evid(upgCn, oldest.snap)}`);
  // (e) the historical clean RECLAIMED tombstone is untouched.
  ok("upgrade: the historical already-clean RECLAIMED tombstone is not re-processed (metadata intact, no new evidence)", snapMd5(upgCn, f.histReclaimed) === histBefore && evid(upgCn, f.histReclaimed) === "0/0", `historical tombstone md5 intact; evidence=${evid(upgCn, f.histReclaimed)} (never reclaimed by this path)`);
  // (f) protected newer generations keep READY payload.
  const newerOk = protectedNewer.every((s) => st(upgCn, s.snap) === "READY|6|6|2");
  ok("upgrade: the protected newer generations keep their READY payload", newerOk, `newer gens: ${protectedNewer.map((s) => `${s.gen}=${st(upgCn, s.snap)}`).join(" ")}`);
  // (g) populated V0035 -> V0036: the obsolete janitor is closed on an upgraded (not only clean) database.
  // A live call under app_worker is denied 42501 BEFORE the body executes: the RECLAIMED count and the
  // reclaim audit count must be byte-identical across the denied attempt (zero tombstones, zero deletes).
  apply(upgCn, ALL.find((x) => /^V0036__/.test(x)));
  const v36w = grant(upgCn, "app_worker", "reclaim_delivery_snapshots");
  const sideBefore = psql(upgCn, `SELECT (SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE state='RECLAIMED')||'/'||(SELECT count(*) FROM mdm_audit.audit_event WHERE action='delivery-snapshot.reclaimed');`);
  const denied36 = psql(upgCn, `SET ROLE app_worker; SELECT mdm_api.reclaim_delivery_snapshots(1);`, { expectFail: true });
  const sideAfter = psql(upgCn, `SELECT (SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE state='RECLAIMED')||'/'||(SELECT count(*) FROM mdm_audit.audit_event WHERE action='delivery-snapshot.reclaimed');`);
  ok("upgrade: populated V0035->V0036 closes the obsolete janitor (grant=f, 42501 under app_worker, zero side effects)",
    v36w === "f" && /permission denied|42501/i.test(denied36) && sideBefore === sideAfter,
    `worker-exec=${v36w}; denied -> ${denied36.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 60)}; reclaimed/audit ${sideBefore} -> ${sideAfter} (unchanged)`);
  process.stdout.write(`[phase2] populated V0033 -> V0034 -> V0035 -> V0036 upgrade verified\n\n`);
} catch (e) {
  process.stdout.write(`\nFATAL: ${e.message}\n`);
  checks.push({ name: "fatal", pass: false });
} finally {
  // ALWAYS runs (the exit decision is taken OUTSIDE this try/finally — a process.exit inside the try
  // would bypass this block and leak the throwaway containers, the exact C2 defect this fixes).
  if (cleanCn) sh(["docker", "rm", "-f", cleanCn]);
  if (upgCn) sh(["docker", "rm", "-f", upgCn]);
}

const failed = checks.filter((c) => !c.pass);
process.stdout.write(`\n${checks.length - failed.length}/${checks.length} V0034/V0035 upgrade checks passed\n`);
if (!failed.length && checks.length > 0) {
  // Primary-observation echo FIRST (the anchor full-gate greps from real stdout), then the HMAC receipt.
  emitObservation(checks);
  const rp = writeV34Receipt(checks);
  if (rp) process.stdout.write(`[receipt] wrote delivery-v0034-upgrade completion receipt (${MANDATORY_CHECK_NAMES.length} mandatory checks) to ${rp}\n`);
}
process.exit(!failed.length && checks.length > 0 ? 0 : 1);
}

// Run as a script; stay import-safe so full-gate/quality-gate can import verifyDeliveryV34UpgradeReceipt
// without spinning throwaway databases.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) run();
