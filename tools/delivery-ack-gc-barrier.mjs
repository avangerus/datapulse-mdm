// P3-I3-S3a-C1 — DETERMINISTIC-BARRIER serialization proof for ACK <-> GC (defect family B).
//
// Three evidence groups against a THROWAWAY postgres (V0001..V0031 from this tree), each using
// STATE-BASED barriers (pg_locks wait observation, sentinel completion markers, explicit commit
// ordering) — never Promise.all timing and never synthetic locks. All calls are the REAL
// production entry points: mdm_api.record_delivery_ack and mdm_api.reclaim_delivery_snapshots.
//
//   B1 — THE CODD COUNTEREXAMPLE (three interleaved sessions, the reproduced 40P01):
//        session A opens a transaction and acks the CURRENT generation (holds SNAP, uncommitted);
//        session D acks an OLD eligible generation -> observed QUEUED on the SNAP advisory lock
//        (pg_locks barrier); session B runs the janitor -> observed QUEUED on SNAP (pg_locks
//        barrier); A commits. A janitor that had taken FOR UPDATE row locks BEFORE SNAP now
//        deadlocks with D (D holds SNAP, needs the FK KEY SHARE row lock B holds; B waits for
//        SNAP): SQLSTATE 40P01 — this probe FAILS LOUD on any 40P01, timeout or ack error, so it
//        is RED on the defective ordering and GREEN on the corrected one (SNAP before any row
//        lock). On success: D's late ack is recorded, the janitor then reclaims the eligible old
//        generations, and the current generation keeps its READY payload.
//
//   B2 — ACK WINS (in-flight, barrier-proven): a consumer's ack of the only-eligible generation
//        holds SNAP in an open transaction; the janitor is observed QUEUED on that SNAP
//        (pg_locks barrier — proof both sides serialize on the SAME existing lock); the ack
//        commits; the janitor proceeds and its under-lock re-check sees the generation as
//        latest-INSTALLED: it stays READY with payload, reclaim reports 0.
//
//   B3 — GC WINS (in-flight, barrier-proven): the janitor tombstones the eligible generation and
//        holds SNAP in an open transaction; the consumer's ack is observed QUEUED on that SNAP
//        (pg_locks barrier); the janitor commits; the ack proceeds, re-reads state UNDER the
//        lock and is ACCEPTED against the retained RECLAIMED tombstone (the DB core of the
//        HTTP 202-on-tombstone contract); a same-key idempotent retry converges to the same ack
//        id; the tombstone's generation/finalized_at stay intact and no payload reappears.
//
// Exit 0 iff every group passes. Usage: node tools/delivery-ack-gc-barrier.mjs
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");

// =====================================================================
// Runtime-proof completion receipt (mirrors tools/delivery-v0030-upgrade.mjs). The ACK<->GC barrier is
// a MANDATORY proposed-bundle stage; a false green (the stage's child deleted / stubbed / reduced to
// fewer checks while a source grep stays satisfied) is prevented by having the CHILD write an HMAC
// receipt the parent independently verifies BEFORE recording its stage receipt, and by BINDING the
// parent's stage receipt to this receipt's HMAC (the proof token). The receipt binds: a per-run
// challenge + secret (freshness/authenticity), the ack/retention migration-oracle digest (a
// coordinated tamper changes it), and the EXACT set of mandatory barrier checks executed (a gutted
// probe cannot produce the mandatory set). Written ONLY after every mandatory check passed.
// =====================================================================
const BARRIER_RECEIPT_PROTOCOL = "datapulse-delivery-ack-gc-barrier/1";

// sha256 over the EXACT bytes of the delivery ack/retention migrations this barrier exercises
// (record_delivery_ack + reclaim_delivery_snapshots and their guards). A self-consistent tamper of
// any of them changes the digest and reddens the gate; the value is also re-derived by quality-gate.
export function barrierOracleDigest(root) {
  const dir = join(root, "database", "migrations");
  const files = readdirSync(dir).filter((f) => /^V00(28|29|30|31|32|33)__.*\.sql$/u.test(f)).sort();
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(join(dir, f)));
  return h.digest("hex");
}

// The COMPLETE set of check names this barrier MUST execute and pass — exactly this set, no more, no
// fewer. Removing/renaming/adding a check makes the executed set differ from this frozen list; the
// file itself is pre-tool-protected (bundle) and sha-pinned in quality-gate, so this list cannot be
// silently shrunk alongside a removed check.
const MANDATORY_CHECK_NAMES = [
  "B1: no 40P01 in any session",
  "B1: both queued waiters completed (no timeout, no starvation)",
  "B1: the late ack landed and the janitor then reclaimed the eligible old generation",
  "B1: the current generation kept its READY payload throughout",
  "B1: both INSTALLED acks are recorded (current + late-old)",
  "B2: no 40P01 in any session",
  "B2: ACK wins -> the latest-INSTALLED generation stays READY with payload; janitor skips it",
  "B3: no 40P01 in any session",
  "B3: GC wins -> the late owned ack is ACCEPTED against the retained RECLAIMED tombstone",
  "B3: a same-key idempotent retry converges to the SAME ack id (safe retry)",
];

function barrierReceiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [BARRIER_RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
}

// Caller-side verification. Returns { ok, reason, proof } — proof is the verified receipt's HMAC, the
// token full-gate binds its "barrier" stage receipt to (a parent that skips the child cannot obtain it).
export function verifyBarrierReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — barrier did not run to completion` }; }
  if (receipt.protocol !== BARRIER_RECEIPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = barrierOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt migration-oracle digest does not match the on-disk ack/retention migrations" };
  const executed = Array.isArray(receipt.executedNames) ? [...receipt.executedNames].sort() : [];
  const mandatory = [...MANDATORY_CHECK_NAMES].sort();
  if (executed.length !== mandatory.length || executed.some((n, i) => n !== mandatory[i])) {
    return { ok: false, reason: "receipt executed-check set is not exactly the mandatory set" };
  }
  if (receipt.count !== executed.length) return { ok: false, reason: "receipt count does not match its executed set" };
  const expected = createHmac("sha256", secret)
    .update(barrierReceiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count }))
    .digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok", proof: receipt.hmac };
}

// The primary-observation line the OUTER RUNNER greps out of this child's REAL stdout (C3 root of
// trust). A symmetric HMAC over parent-known inputs is forgeable by the parent, so the receipt alone is
// NOT the anchor: after every mandatory check passes on a real throwaway database, this child echoes a
// ROOT-CHOSEN nonce (DELIVERY_BARRIER_RECEIPT_OBSERVE_NONCE) into its real stdout, bound to a digest of
// the real per-check results. full-gate captures that real stdout and requires the nonce line before
// recording the stage — a receipt computed WITHOUT a real spawn has no such observed line.
const BARRIER_OBSERVE_MARK = "[ack-gc-barrier-observed]";
function emitObservation(checks) {
  const nonce = process.env.DELIVERY_BARRIER_RECEIPT_OBSERVE_NONCE;
  if (!nonce) return;
  const resultsDigest = createHash("sha256").update(Buffer.from(checks.map((c) => `${c.name}=${c.pass}`).join("|"), "utf8")).digest("hex");
  process.stdout.write(`${BARRIER_OBSERVE_MARK} ${BARRIER_RECEIPT_PROTOCOL} ${nonce} ${resultsDigest}\n`);
}

function writeBarrierReceipt(checks) {
  const passed = new Set(checks.filter((c) => c.pass).map((c) => c.name));
  const executedNames = [...MANDATORY_CHECK_NAMES].filter((n) => passed.has(n)).sort();
  const allPassed = checks.every((c) => c.pass) && executedNames.length === MANDATORY_CHECK_NAMES.length;
  const rp = process.env.DELIVERY_BARRIER_RECEIPT_PATH, rc = process.env.DELIVERY_BARRIER_RECEIPT_CHALLENGE, rs = process.env.DELIVERY_BARRIER_RECEIPT_SECRET;
  if (!allPassed || !rp || !rc || !rs) return null;
  const oracleDigest = barrierOracleDigest(ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", rs).update(barrierReceiptMessage({ challenge: rc, oracleDigest, executedNames, count })).digest("hex");
  writeFileSync(rp, JSON.stringify({ protocol: BARRIER_RECEIPT_PROTOCOL, challenge: rc, oracleDigest, executedNames, count, hmac }));
  return rp;
}
const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const IMG = `postgres:${versions.postgres}-alpine${versions.alpine}`;
const TENANT = "11111111-1111-1111-1111-111111111111";
const ALL = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();

function sh(args, opts = {}) { return spawnSync(args[0], args.slice(1), { encoding: "utf8", ...opts }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function psql(cn, sql) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (r.status !== 0) throw new Error(`psql failed: ${out}`);
  return out;
}
function apply(cn, file) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, file), "utf8") });
  if (r.status !== 0) throw new Error(`apply ${file} FAILED: ${(r.stdout ?? "") + (r.stderr ?? "")}`);
}
function startDb() {
  const cn = `${process.env.PROBE_CONTAINER_NAMESPACE ?? ""}delivery-ack-gc-barrier-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("docker run failed");
  let good = 0;
  for (let i = 0; i < 90; i++) {
    const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" });
    if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++good >= 3) break; } else good = 0;
    sh(["sleep", "0"]); // yield
    const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, 1000);
  }
  if (good < 3) throw new Error("db not ready");
  return cn;
}

// ---- persistent interactive psql session (one backend, statements run strictly in order) ----
class Session {
  constructor(cn, name) {
    this.name = name;
    this.out = "";
    this.err = "";
    this.child = spawn("docker", ["exec", "-i", cn, "psql", "-U", "postgres", "-d", "datapulse", "-v", "ON_ERROR_STOP=0", "-tA"], { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (d) => { this.out += d.toString(); });
    this.child.stderr.on("data", (d) => { this.err += d.toString(); });
    // tag the backend so pg_locks/pg_stat_activity barriers can identify it deterministically
    this.send(`SET application_name = '${name}';`);
  }
  send(sql) { this.child.stdin.write(sql.trim() + "\n"); }
  mark(m) { this.send(`\\echo ${m}`); }
  // completion barrier: the marker is emitted by psql ONLY after every preceding statement in
  // this session has finished (successfully or with an error) — a blocked statement delays it.
  async waitFor(marker, ms = 60000) {
    const t0 = Date.now();
    while (!this.out.includes(marker)) {
      if (this.err.includes("deadlock detected")) return; // let the caller assert loudly
      if (Date.now() - t0 > ms) throw new Error(`${this.name}: TIMEOUT (${ms}ms) waiting for ${marker}\n  stdout: ${this.out}\n  stderr: ${this.err}`);
      await sleep(50);
    }
  }
  all() { return this.out + this.err; }
  close() { try { this.child.stdin.end("\\q\n"); } catch { /* already gone */ } }
}

// blocked-state barrier: the named backend is genuinely WAITING (granted=false) on an advisory
// lock — direct pg_locks observation, not a sleep.
async function waitQueuedOnAdvisory(cn, appName, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    const n = psql(cn, `SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE l.locktype = 'advisory' AND NOT l.granted AND a.application_name = '${appName}';`);
    if (n === "1") return;
    if (Date.now() - t0 > ms) throw new Error(`barrier: ${appName} never queued on the SNAP advisory lock (${ms}ms) — ACK and GC are NOT serializing on the same lock`);
    await sleep(50);
  }
}

// Seed one consumer/subscription/projection with N READY generations (gen genBase..genBase+N-1;
// generations are TENANT-global, so each group gets its own base), each one item + one part,
// finalized TWO DAYS ago — under the default 24/2/2 config the guard pins the guarantee to
// finalized_at + 24h, which already lies in the past: genuinely lapsed with NO fixture
// backdating and NO config weakening.
function seed(cn, tag, generations, genBase) {
  const consumer = randomUUID(), sub = randomUUID(), proj = randomUUID();
  const actor = `sub-${tag}`;
  const snaps = [];
  let dml = `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='seed';
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by)
      VALUES ('${consumer}','${TENANT}','iss-${tag}','${actor}','Barrier ${tag}',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('${sub}','${TENANT}','${consumer}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by)
      VALUES ('${proj}','${TENANT}','${sub}',1,1,'[]'::jsonb,1,now(),'seed');\n`;
  for (let i = 0; i < generations; i++) {
    const snap = randomUUID(); const gen = genBase + i;
    snaps.push({ snap, gen });
    dml += `
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,created_at,created_by)
      VALUES ('${snap}','${TENANT}','${sub}','${proj}',1,1,'supplier','BUILDING',${gen}, now()-interval '2 days','application/x-ndjson',0,0,0, now()-interval '2 days','seed');
    INSERT INTO mdm_delivery.delivery_snapshot_item(id,tenant_id,snapshot_id,master_entity_id,golden_record_version_id,golden_version,schema_version,published_at,projected_data)
      VALUES ('${randomUUID()}','${TENANT}','${snap}','${randomUUID()}','${randomUUID()}',1,1, now()-interval '2 days', jsonb_build_object('legalName','B ${gen}'));
    INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at)
      VALUES ('${randomUUID()}','${TENANT}','${snap}',1,1, octet_length(convert_to('pl-${gen}','UTF8')), encode(sha256(convert_to('pl-${gen}','UTF8')),'hex'), convert_to('pl-${gen}','UTF8'), now()-interval '2 days');
    UPDATE mdm_delivery.delivery_snapshot
       SET state='READY', item_count=1, part_count=1, byte_count=octet_length(convert_to('pl-${gen}','UTF8')),
           stream_sha256=encode(sha256(convert_to('pl-${gen}','UTF8')),'hex'), finalized_at= now()-interval '2 days'
     WHERE id='${snap}';`;
  }
  psql(cn, dml);
  return { consumer, sub, actor, snaps };
}

const ackSql = (f, snap, idem = randomUUID()) => `
  SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${f.actor}';
  SELECT 'ACK:' || mdm_api.record_delivery_ack('${TENANT}','${f.actor}', gen_random_uuid(), gen_random_uuid(), '${idem}', '${f.consumer}', '${snap}', 'INSTALLED', NULL, NULL);`;
const snapState = (cn, id) => psql(cn, `SELECT state || '|' || part_count || '|' || (SELECT count(*) FROM mdm_delivery.delivery_snapshot_part p WHERE p.snapshot_id = s.id) || '|' || generation || '|' || (finalized_at IS NOT NULL) FROM mdm_delivery.delivery_snapshot s WHERE id = '${id}';`);

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name}\n      ${detail}\n`); };
const noDeadlock = (label, ...sessions) => {
  const bad = sessions.filter((s) => /deadlock detected|40P01/.test(s.all()));
  ok(`${label}: no 40P01 in any session`, bad.length === 0,
    bad.length === 0 ? "no session observed a deadlock" : `DEADLOCK: ${bad.map((s) => `${s.name}: ${s.all().split("\n").filter((l) => /deadlock|DETAIL|Process/.test(l)).join(" / ")}`).join(" ;; ")}`);
};

// Import-safe: the probe (which spins a throwaway postgres) runs ONLY when this file is the entry
// point, so full-gate/quality-gate can import verifyBarrierReceipt/barrierOracleDigest cheaply.
async function runBarrier() {
let cn;
try {
  process.stdout.write(`[setup] throwaway ${IMG}; applying ${ALL.length} migrations V0001..V0032\n`);
  cn = startDb();
  for (const f of ALL) apply(cn, f);

  // ================= B1 — the Codd three-session counterexample =================
  {
    const f = seed(cn, "codd", 5, 100); // gen 100..104; current = 104; 100 & 101 eligible (rank > 3)
    const cur = f.snaps[4], old = f.snaps[0];
    const A = new Session(cn, "sessA"), D = new Session(cn, "sessD"), B = new Session(cn, "sessB");
    // A: ack the CURRENT generation in an OPEN transaction -> holds SNAP.
    A.send("BEGIN;"); A.send(ackSql(f, cur.snap)); A.mark("A_ACKED");
    await A.waitFor("A_ACKED");
    // D: ack the OLD eligible generation -> must QUEUE on the SAME SNAP (pg_locks barrier).
    D.send("BEGIN;"); D.send(ackSql(f, old.snap)); D.mark("D_DONE");
    await waitQueuedOnAdvisory(cn, "sessD");
    // B: the janitor -> must also QUEUE on SNAP (pg_locks barrier), holding NO snapshot row locks.
    B.send("BEGIN;"); B.send("SELECT 'RECLAIMED_N:' || mdm_api.reclaim_delivery_snapshots(1000);"); B.mark("B_DONE");
    await waitQueuedOnAdvisory(cn, "sessB");
    // Release A: FIFO grants SNAP to D (queued first). The defective ordering deadlocks here.
    A.send("COMMIT;"); A.mark("A_COMMITTED");
    await A.waitFor("A_COMMITTED");
    await D.waitFor("D_DONE");           // ack of the old generation completes (or 40P01 surfaces)
    D.send("COMMIT;"); D.mark("D_COMMITTED");
    await D.waitFor("D_COMMITTED");
    await B.waitFor("B_DONE");           // the janitor completes (or 40P01 surfaces)
    B.send("COMMIT;"); B.mark("B_COMMITTED");
    await B.waitFor("B_COMMITTED");

    noDeadlock("B1", A, D, B);
    ok("B1: both queued waiters completed (no timeout, no starvation)",
      D.all().includes("ACK:") && /RECLAIMED_N:\d+/.test(B.all()),
      `D ack -> ${D.all().match(/ACK:[0-9a-f-]+/)?.[0] ?? "MISSING"}; janitor -> ${B.all().match(/RECLAIMED_N:\d+/)?.[0] ?? "MISSING"}`);
    const oldSt = snapState(cn, old.snap), curSt = snapState(cn, cur.snap);
    ok("B1: the late ack landed and the janitor then reclaimed the eligible old generation",
      oldSt.startsWith("RECLAIMED|") && oldSt.split("|")[2] === "0" && parseInt(B.all().match(/RECLAIMED_N:(\d+)/)?.[1] ?? "0", 10) >= 1,
      `old gen ${old.gen}: ${oldSt} (tombstone, payload deleted); janitor reclaimed ${B.all().match(/RECLAIMED_N:(\d+)/)?.[1]} generation(s)`);
    ok("B1: the current generation kept its READY payload throughout",
      curSt.startsWith("READY|1|1|"), `current gen ${cur.gen}: ${curSt}`);
    const acks = psql(cn, `SELECT count(*) FROM mdm_delivery.delivery_ack WHERE subscription_id='${f.sub}' AND outcome='INSTALLED' AND snapshot_id IN ('${cur.snap}','${old.snap}');`);
    ok("B1: both INSTALLED acks are recorded (current + late-old)", acks === "2", `delivery_ack rows: ${acks}/2`);
    [A, D, B].forEach((s) => s.close());
  }

  // ================= B2 — ACK WINS (in-flight, barrier-proven) =================
  {
    const f = seed(cn, "ackwin", 4, 200); // only gen 200 (rank 4) is eligible
    const g1 = f.snaps[0];
    const A = new Session(cn, "ackwinA"), B = new Session(cn, "ackwinB");
    A.send("BEGIN;"); A.send(ackSql(f, g1.snap)); A.mark("A_ACKED");
    await A.waitFor("A_ACKED");
    B.send("BEGIN;"); B.send("SELECT 'RECLAIMED_N:' || mdm_api.reclaim_delivery_snapshots(1000);"); B.mark("B_DONE");
    await waitQueuedOnAdvisory(cn, "ackwinB"); // the janitor genuinely queues on the ack's SNAP
    A.send("COMMIT;"); A.mark("A_COMMITTED");
    await A.waitFor("A_COMMITTED");
    await B.waitFor("B_DONE");
    B.send("COMMIT;"); B.mark("B_COMMITTED");
    await B.waitFor("B_COMMITTED");
    noDeadlock("B2", A, B);
    const st = snapState(cn, g1.snap);
    ok("B2: ACK wins -> the latest-INSTALLED generation stays READY with payload; janitor skips it",
      st.startsWith("READY|1|1|") && B.all().includes("RECLAIMED_N:0"),
      `gen ${g1.gen}: ${st}; janitor observed QUEUED on SNAP then reported ${B.all().match(/RECLAIMED_N:\d+/)?.[0]}`);
    [A, B].forEach((s) => s.close());
  }

  // ================= B3 — GC WINS (in-flight, barrier-proven) + tombstone ack + idempotent retry =================
  {
    const f = seed(cn, "gcwin", 4, 300);
    const g1 = f.snaps[0];
    const B = new Session(cn, "gcwinB"), D = new Session(cn, "gcwinD");
    B.send("BEGIN;"); B.send("SELECT 'RECLAIMED_N:' || mdm_api.reclaim_delivery_snapshots(1000);"); B.mark("B_DONE");
    await B.waitFor("B_DONE"); // janitor tombstoned g1, transaction still OPEN -> holds SNAP
    const idem = randomUUID();
    D.send("BEGIN;"); D.send(ackSql(f, g1.snap, idem)); D.mark("D_DONE");
    await waitQueuedOnAdvisory(cn, "gcwinD"); // the ack genuinely queues on the janitor's SNAP
    B.send("COMMIT;"); B.mark("B_COMMITTED");
    await B.waitFor("B_COMMITTED");
    await D.waitFor("D_DONE");
    D.send("COMMIT;"); D.mark("D_COMMITTED");
    await D.waitFor("D_COMMITTED");
    noDeadlock("B3", B, D);
    const st = snapState(cn, g1.snap);
    const ackId = D.all().match(/ACK:([0-9a-f-]+)/)?.[1];
    ok("B3: GC wins -> the late owned ack is ACCEPTED against the retained RECLAIMED tombstone",
      Boolean(ackId) && st.startsWith("RECLAIMED|") && st.split("|")[2] === "0" && st.split("|")[3] === String(g1.gen) && st.split("|")[4] === "true",
      `janitor reclaimed ${B.all().match(/RECLAIMED_N:(\d+)/)?.[1]} gen(s); late ack -> ${ackId ?? "MISSING"}; gen ${g1.gen}: ${st} (generation/finalized_at intact, no payload reappeared)`);
    const retry = psql(cn, ackSql(f, g1.snap, idem).replaceAll("\n", " "));
    ok("B3: a same-key idempotent retry converges to the SAME ack id (safe retry)",
      retry.includes(`ACK:${ackId}`), `retry -> ${retry}`);
    [B, D].forEach((s) => s.close());
  }
} catch (error) {
  process.stdout.write(`\nFATAL: ${error.message}\n`);
  checks.push({ name: "fatal", pass: false });
} finally {
  if (cn) sh(["docker", "rm", "-f", cn]);
}

const passed = checks.filter((c) => c.pass).length;
process.stdout.write(`\n${passed}/${checks.length} ACK<->GC deterministic-barrier checks passed\n`);
if (passed === checks.length && checks.length > 0) {
  // Primary-observation echo FIRST (the anchor full-gate greps from real stdout), then the HMAC receipt.
  emitObservation(checks);
  // Every mandatory check passed: write the HMAC completion receipt the full-gate parent verifies
  // AND binds its "barrier" stage receipt to (no-op when not driven by full-gate, i.e. no env receipt).
  const rp = writeBarrierReceipt(checks);
  if (rp) process.stdout.write(`[receipt] wrote ack-gc-barrier completion receipt (${MANDATORY_CHECK_NAMES.length} mandatory checks) to ${rp}\n`);
}
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
}

// Run as a script; stay import-safe so full-gate/quality-gate can import verifyBarrierReceipt /
// barrierOracleDigest without spinning a throwaway database.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) runBarrier();
