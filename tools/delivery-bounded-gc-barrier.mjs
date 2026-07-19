// P3-I3-S3c — DETERMINISTIC-BARRIER proof for the BOUNDED retention GC split (V0034).
//
// Proves the two-unit reclaim (mdm_api.reclaim_one_delivery_snapshot / cleanup_reclaimed_delivery_payload)
// keeps the per-subscription SNAP advisory lock held only for a units-of-ms metadata tombstone while the
// heavy payload DELETE runs OUTSIDE any advisory lock, chunked and resumable — WITHOUT any 40P01, without
// weakening protection/exactly-once/late-ACK semantics, and without the single-transaction SNAP hold that
// S3b measured at ~1.47 s. Seven evidence groups against a THROWAWAY postgres (V0001..V0034 from this
// tree), each using STATE-BASED barriers (pg_locks wait-observation, sentinel completion markers, explicit
// commit ordering) — never Promise.all timing, never synthetic locks. Every lock-taking call is a REAL
// production entry point: mdm_api.reclaim_one_delivery_snapshot, mdm_api.cleanup_reclaimed_delivery_payload
// and mdm_api.record_delivery_ack.
//
//   G1 — TOMBSTONE HOLDS SNAP BRIEFLY, SAME LOCK: session A opens a transaction and reclaim_one()
//        tombstones the eligible oldest generation (holds SNAP, uncommitted); session D acks the CURRENT
//        generation and is observed QUEUED on the SAME SNAP advisory lock (pg_locks barrier); A commits;
//        D's ack then completes. No 40P01. The oldest is a RECLAIMED tombstone (payload retained until
//        cleanup); the current stays READY.
//
//   G2 — CLEANUP DOES NOT HOLD SNAP (the core of the fix): the oldest is tombstoned and committed; session
//        B opens a transaction and cleanup() deletes a chunk of its payload but stays OPEN — and is
//        observed to hold ZERO advisory locks (pg_locks barrier); a concurrent same-subscription ack of
//        the current generation COMPLETES while B's cleanup transaction is still open (cleanup never
//        serialises on SNAP). No 40P01.
//
//   G3 — ONE GENERATION PER TRANSACTION: with two eligible generations, a single reclaim_one() tombstones
//        EXACTLY one (the other stays READY); an ack queued on SNAP during the call acquires it immediately
//        after that one-generation commit (SNAP released per tombstone, not per sweep).
//
//   G4 — EXACTLY-ONCE UNDER TWO JANITORS: two sessions call reclaim_one() on the only eligible generation;
//        they serialise on SNAP, exactly one tombstones it (audit=1, outbox=1) and the loser's under-lock
//        re-check returns NULL. No 40P01, no double evidence.
//
//   G5 — PROTECTION RE-CHECK UNDER SNAP: a janitor nominates the oldest, then queues on SNAP while a
//        consumer's ack of that same generation (making it latest-INSTALLED) holds SNAP and commits; the
//        janitor acquires SNAP, its under-lock re-check now sees the generation as latest-INSTALLED and
//        skips it (RETURN NULL) — it stays READY with its payload intact.
//
//   G6 — CRASH-SAFE RESUMABLE CLEANUP: a committed tombstone whose payload was never cleaned (crash
//        simulation) is drained to zero items+parts by a fresh cleanup loop; audit/outbox are NOT
//        re-emitted (still 1/1); an ABORTED cleanup chunk leaves the payload intact and the next call
//        converges.
//
//   G7 — LATE TOMBSTONE-ACK + NO DEADLOCK: a RECLAIMED-but-uncleaned tombstone still accepts a late owned
//        record_delivery_ack (the 202-on-tombstone contract, V0033), a same-key retry is idempotent, and
//        the ack runs CONCURRENTLY with cleanup of that tombstone with no 40P01.
//
//   G8 — NO INVISIBLE ORPHAN UNDER CONCURRENT CLEANUP + ABORT (the exact Codd counterexample against the
//        V0034 fall-through, fixed in V0035): worker B (open transaction) deletes ALL items of a dirty
//        tombstone (uncommitted, holding their row locks); a concurrent cleanup call C finds 0 deletable
//        items (all locked) and must return 0 WITHOUT touching the parts (the discovery signal); B ROLLS
//        BACK; the tombstone must still be fully discoverable (items restored, parts intact) and a fresh
//        cleanup loop must drain it to items=parts=0 with audit/outbox still exactly 1/1. On the V0034
//        code C deletes the parts, so after B's rollback the committed state is items>0/parts=0 —
//        invisible to discovery forever — and the drain-to-zero assertion here fails loudly.
//
// Exit 0 iff every group passes. Usage: node tools/delivery-bounded-gc-barrier.mjs
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");

// =====================================================================
// Runtime-proof completion receipt (mirrors tools/delivery-ack-gc-barrier.mjs). The bounded-GC barrier is
// a MANDATORY proposed-bundle stage; a false green (its child deleted / stubbed / reduced to fewer checks
// while a source grep stays satisfied) is prevented by having the CHILD write an HMAC receipt the parent
// independently verifies BEFORE recording its stage receipt, and by BINDING the parent's stage receipt to
// this receipt's HMAC. The receipt binds: a per-run challenge + secret, the delivery migration-oracle
// digest (a coordinated tamper — including V0034 — changes it), and the EXACT set of mandatory checks.
// =====================================================================
const BARRIER_RECEIPT_PROTOCOL = "datapulse-delivery-bounded-gc-barrier/1";

// sha256 over the EXACT bytes of the delivery ack/retention/bounded-GC migrations this barrier exercises
// (record_delivery_ack + reclaim_one_delivery_snapshot + cleanup_reclaimed_delivery_payload and their
// guards). A self-consistent tamper of any of them changes the digest and reddens the gate.
export function boundedGcOracleDigest(root) {
  const dir = join(root, "database", "migrations");
  const files = readdirSync(dir).filter((f) => /^V00(28|29|30|31|32|33|34|35)__.*\.sql$/u.test(f)).sort();
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(join(dir, f)));
  return h.digest("hex");
}

// The COMPLETE set of check names this barrier MUST execute and pass — exactly this set, no more, no fewer.
const MANDATORY_CHECK_NAMES = [
  "G1: no 40P01 in any session",
  "G1: a concurrent ack queues on the SAME SNAP the tombstone holds, then completes after commit",
  "G1: exactly the eligible oldest generation is tombstoned (RECLAIMED, payload retained); current stays READY",
  "G2: no 40P01 in any session",
  "G2: cleanup holds ZERO advisory locks mid-delete (SNAP is free)",
  "G2: a concurrent same-subscription ack completes while the cleanup transaction is still open",
  "G3: a single reclaim_one tombstones EXACTLY one generation; the other eligible stays READY",
  "G3: an ack queued during the call acquires SNAP immediately after the one-generation commit",
  "G4: no 40P01 in any session",
  "G4: two janitors on one generation -> exactly 1 RECLAIMED, audit=1, outbox=1, loser returns NULL",
  "G5: no 40P01 in any session",
  "G5: a candidate that becomes latest-INSTALLED while the janitor waits on SNAP is skipped (stays READY with payload)",
  "G6: a committed tombstone with uncleaned payload is drained to zero items+parts by a fresh cleanup loop",
  "G6: audit/outbox are NOT re-emitted by cleanup (still 1/1 after a full drain)",
  "G6: an aborted cleanup chunk leaves the payload intact; the next call converges",
  "G7: no 40P01 in any session",
  "G7: a late owned ack of a RECLAIMED-but-uncleaned tombstone is accepted; a same-key retry is idempotent",
  "G7: the late ack runs concurrently with cleanup without a deadlock",
  "G8: no 40P01 in any session",
  "G8: a concurrent cleanup that finds every item row-locked does NOT touch the parts (returns 0, parts intact)",
  "G8: after the lock-holder aborts, the tombstone stays discoverable and a fresh cleanup loop drains it to zero (evidence still 1/1)",
];

function barrierReceiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [BARRIER_RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
}

// Caller-side verification. Returns { ok, reason, proof } — proof is the verified receipt's HMAC, the token
// full-gate binds its "bounded-gc-barrier" stage receipt to (a parent that skips the child cannot obtain it).
export function verifyBoundedGcReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — barrier did not run to completion` }; }
  if (receipt.protocol !== BARRIER_RECEIPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = boundedGcOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt migration-oracle digest does not match the on-disk ack/retention/bounded-GC migrations" };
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

// Primary-observation line the OUTER RUNNER greps out of this child's REAL stdout (C3 root of trust). The
// symmetric HMAC receipt is forgeable by the parent, so after every mandatory check passes on a real
// throwaway database this child echoes a ROOT-CHOSEN nonce into its real stdout, bound to a digest of the
// real per-check results.
const BARRIER_OBSERVE_MARK = "[bounded-gc-barrier-observed]";
function emitObservation(checks) {
  const nonce = process.env.DELIVERY_BOUNDED_GC_RECEIPT_OBSERVE_NONCE;
  if (!nonce) return;
  const resultsDigest = createHash("sha256").update(Buffer.from(checks.map((c) => `${c.name}=${c.pass}`).join("|"), "utf8")).digest("hex");
  process.stdout.write(`${BARRIER_OBSERVE_MARK} ${BARRIER_RECEIPT_PROTOCOL} ${nonce} ${resultsDigest}\n`);
}

function writeBarrierReceipt(checks) {
  const passed = new Set(checks.filter((c) => c.pass).map((c) => c.name));
  const executedNames = [...MANDATORY_CHECK_NAMES].filter((n) => passed.has(n)).sort();
  const allPassed = checks.every((c) => c.pass) && executedNames.length === MANDATORY_CHECK_NAMES.length;
  const rp = process.env.DELIVERY_BOUNDED_GC_RECEIPT_PATH, rc = process.env.DELIVERY_BOUNDED_GC_RECEIPT_CHALLENGE, rs = process.env.DELIVERY_BOUNDED_GC_RECEIPT_SECRET;
  if (!allPassed || !rp || !rc || !rs) return null;
  const oracleDigest = boundedGcOracleDigest(ROOT);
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
  const cn = `${process.env.PROBE_CONTAINER_NAMESPACE ?? ""}delivery-bounded-gc-barrier-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("docker run failed");
  let good = 0;
  for (let i = 0; i < 90; i++) {
    const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" });
    if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++good >= 3) break; } else good = 0;
    const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, 1000);
  }
  if (good < 3) throw new Error("db not ready");
  return cn;
}

// ---- persistent interactive psql session (one backend, statements run strictly in order) ----
class Session {
  constructor(cn, name) {
    this.name = name; this.out = ""; this.err = "";
    this.child = spawn("docker", ["exec", "-i", cn, "psql", "-U", "postgres", "-d", "datapulse", "-v", "ON_ERROR_STOP=0", "-tA"], { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (d) => { this.out += d.toString(); });
    this.child.stderr.on("data", (d) => { this.err += d.toString(); });
    this.send(`SET application_name = '${name}';`);
  }
  send(sql) { this.child.stdin.write(sql.trim() + "\n"); }
  mark(m) { this.send(`\\echo ${m}`); }
  async waitFor(marker, ms = 60000) {
    const t0 = Date.now();
    while (!this.out.includes(marker)) {
      if (this.err.includes("deadlock detected")) return;
      if (Date.now() - t0 > ms) throw new Error(`${this.name}: TIMEOUT (${ms}ms) waiting for ${marker}\n  stdout: ${this.out}\n  stderr: ${this.err}`);
      await sleep(50);
    }
  }
  all() { return this.out + this.err; }
  close() { try { this.child.stdin.end("\\q\n"); } catch { /* gone */ } }
}

async function waitQueuedOnAdvisory(cn, appName, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    const n = psql(cn, `SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE l.locktype = 'advisory' AND NOT l.granted AND a.application_name = '${appName}';`);
    if (n === "1") return;
    if (Date.now() - t0 > ms) throw new Error(`barrier: ${appName} never queued on the SNAP advisory lock (${ms}ms)`);
    await sleep(50);
  }
}

// Seed one consumer/subscription/projection with N READY generations (gen genBase..+N-1), each carrying
// `itemsPerGen` items across ceil(itemsPerGen/3) parts, finalized TWO DAYS ago — under the default 24/2/2
// config the guard pins the guarantee to finalized_at + 24h, already in the past: genuinely lapsed with NO
// backdating and NO config weakening. Direct trigger-bypassed forge (session_replication_role=replica),
// the sanctioned test-harness seed idiom.
function seed(cn, tag, generations, genBase, itemsPerGen) {
  const consumer = randomUUID(), sub = randomUUID(), proj = randomUUID();
  const actor = `sub-${tag}`;
  const snaps = [];
  const parts = Math.max(1, Math.ceil(itemsPerGen / 3));
  const perPart = Math.max(1, Math.ceil(itemsPerGen / parts));
  let dml = `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='seed'; SET session_replication_role=replica;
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
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,stream_sha256,finalized_at,retained_at_least_until,created_at,created_by)
      VALUES ('${snap}','${TENANT}','${sub}','${proj}',1,1,'supplier','READY',${gen}, now()-interval '2 days','application/x-ndjson',${itemsPerGen},${parts},${itemsPerGen * 10}, repeat('a',64), now()-interval '2 days', now()-interval '2 days'+interval '24 hours', now()-interval '2 days','seed');
    INSERT INTO mdm_delivery.delivery_snapshot_item(id,tenant_id,snapshot_id,master_entity_id,golden_record_version_id,golden_version,schema_version,published_at,projected_data)
      SELECT md5('${snap}-i'||g)::uuid,'${TENANT}','${snap}',md5('m-${snap}-'||g)::uuid,md5('gr-${snap}-'||g)::uuid,1,1, now()-interval '2 days', jsonb_build_object('legalName','B ${gen} '||g) FROM generate_series(1,${itemsPerGen}) g;
    INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at)
      SELECT md5('${snap}-p'||p)::uuid,'${TENANT}','${snap}',p,${perPart},${perPart * 10}, repeat('b',64), convert_to('pl-${snap}-'||p,'UTF8'), now()-interval '2 days' FROM generate_series(1,${parts}) p;`;
  }
  dml += `\nSET session_replication_role=DEFAULT;`;
  psql(cn, dml);
  return { consumer, sub, actor, snaps };
}

const ackSql = (f, snap, idem = randomUUID()) => `
  SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${f.actor}';
  SELECT 'ACK:' || mdm_api.record_delivery_ack('${TENANT}','${f.actor}', gen_random_uuid(), gen_random_uuid(), '${idem}', '${f.consumer}', '${snap}', 'INSTALLED', NULL, NULL);`;
// state|item_count|live_items|live_parts|generation|finalized_present
const snapState = (cn, id) => psql(cn, `SELECT state || '|' || item_count || '|' || (SELECT count(*) FROM mdm_delivery.delivery_snapshot_item i WHERE i.snapshot_id = s.id) || '|' || (SELECT count(*) FROM mdm_delivery.delivery_snapshot_part p WHERE p.snapshot_id = s.id) || '|' || generation || '|' || (finalized_at IS NOT NULL) FROM mdm_delivery.delivery_snapshot s WHERE id = '${id}';`);
const evidence = (cn, id) => psql(cn, `SELECT (SELECT count(*) FROM mdm_audit.audit_event WHERE object_id='${id}' AND action='delivery-snapshot.reclaimed')||'/'||(SELECT count(*) FROM mdm_delivery.outbox_event WHERE aggregate_id='${id}' AND event_type='delivery-snapshot.reclaimed.v1');`);
const reclaimedCount = (cn, sub) => psql(cn, `SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE subscription_id='${sub}' AND state='RECLAIMED';`);
// reclaim_one is a GLOBAL cross-subscription janitor (nominates the globally-oldest eligible generation),
// so leftover eligibles from an earlier group would be picked before a later group's fresh generations.
// Between groups, fully drain (tombstone every remaining eligible, then delete all reclaimed payload) so
// each group starts from a slate with no READY-eligible or dirty-tombstone leftovers; protected generations
// (current + 2 previous) stay READY untouched.
function drainAll(cn) {
  for (let i = 0; i < 500; i++) { if (psql(cn, `SELECT coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');`) === "NULL") break; }
  for (let i = 0; i < 2000; i++) { if (Number(psql(cn, `SELECT mdm_api.cleanup_reclaimed_delivery_payload(1000);`)) === 0) break; }
}

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name}\n      ${detail}\n`); };
const noDeadlock = (label, ...sessions) => {
  const bad = sessions.filter((s) => /deadlock detected|40P01/.test(s.all()));
  ok(`${label}: no 40P01 in any session`, bad.length === 0,
    bad.length === 0 ? "no session observed a deadlock" : `DEADLOCK: ${bad.map((s) => `${s.name}: ${s.all().split("\n").filter((l) => /deadlock|DETAIL|Process/.test(l)).join(" / ")}`).join(" ;; ")}`);
};

async function runBarrier() {
let cn;
try {
  process.stdout.write(`[setup] throwaway ${IMG}; applying ${ALL.length} migrations V0001..V0035\n`);
  cn = startDb();
  for (const f of ALL) apply(cn, f);

  // ================= G1 — tombstone holds SNAP briefly, same lock =================
  {
    const f = seed(cn, "g1", 5, 100, 6); // gen 100..104; current=104; 100 & 101 eligible (rank>3)
    const cur = f.snaps[4], old = f.snaps[0];
    const A = new Session(cn, "g1A"), D = new Session(cn, "g1D");
    A.send("BEGIN;"); A.send("SELECT 'RID:' || coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');"); A.mark("A_RECLAIMED");
    await A.waitFor("A_RECLAIMED");
    D.send("BEGIN;"); D.send(ackSql(f, cur.snap)); D.mark("D_DONE");
    await waitQueuedOnAdvisory(cn, "g1D");     // D's ack must QUEUE on the SNAP the tombstone holds
    A.send("COMMIT;"); A.mark("A_COMMITTED");
    await A.waitFor("A_COMMITTED");
    await D.waitFor("D_DONE"); D.send("COMMIT;"); D.mark("D_COMMITTED"); await D.waitFor("D_COMMITTED");
    noDeadlock("G1", A, D);
    ok("G1: a concurrent ack queues on the SAME SNAP the tombstone holds, then completes after commit",
      /RID:[0-9a-f-]+/.test(A.all()) && D.all().includes("ACK:"),
      `reclaim_one -> ${A.all().match(/RID:[0-9a-f-]+|RID:NULL/)?.[0]}; queued ack -> ${D.all().match(/ACK:[0-9a-f-]+/)?.[0] ?? "MISSING"}`);
    const oldSt = snapState(cn, old.snap), curSt = snapState(cn, cur.snap);
    ok("G1: exactly the eligible oldest generation is tombstoned (RECLAIMED, payload retained); current stays READY",
      oldSt.startsWith("RECLAIMED|6|6|2|") && reclaimedCount(cn, f.sub) === "1" && curSt.startsWith("READY|6|6|2|"),
      `old ${old.gen}: ${oldSt} (payload retained pre-cleanup); reclaimed count=${reclaimedCount(cn, f.sub)}; current ${cur.gen}: ${curSt}`);
    [A, D].forEach((s) => s.close());
  }

  // ================= G2 — cleanup does NOT hold SNAP (core of the fix) =================
  {
    drainAll(cn);
    const f = seed(cn, "g2", 5, 200, 6);
    const cur = f.snaps[4], old = f.snaps[0];
    psql(cn, `SELECT mdm_api.reclaim_one_delivery_snapshot();`); // tombstone the oldest, committed -> dirty tombstone
    if (!snapState(cn, old.snap).startsWith("RECLAIMED|")) throw new Error("G2 precondition: oldest not tombstoned");
    const B = new Session(cn, "g2B"), D = new Session(cn, "g2D");
    B.send("BEGIN;"); B.send("SELECT 'DEL:' || mdm_api.cleanup_reclaimed_delivery_payload(1);"); B.mark("B_DELETED"); // 1-row chunk, tx OPEN
    await B.waitFor("B_DELETED");
    const adv = psql(cn, `SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE l.locktype='advisory' AND a.application_name='g2B';`);
    ok("G2: cleanup holds ZERO advisory locks mid-delete (SNAP is free)", adv === "0",
      `advisory locks held by the mid-delete cleanup backend = ${adv} (must be 0)`);
    // With cleanup's tx still OPEN, a same-subscription ack of the current generation must COMPLETE (no SNAP contention).
    D.send("BEGIN;"); D.send(ackSql(f, cur.snap)); D.mark("D_DONE");
    await D.waitFor("D_DONE");   // completes without waiting because cleanup holds no SNAP
    const ackDoneWhileOpen = D.all().includes("ACK:") && !B.all().includes("B_COMMITTED");
    D.send("COMMIT;"); D.mark("D_COMMITTED"); await D.waitFor("D_COMMITTED");
    B.send("COMMIT;"); B.mark("B_COMMITTED"); await B.waitFor("B_COMMITTED");
    noDeadlock("G2", B, D);
    ok("G2: a concurrent same-subscription ack completes while the cleanup transaction is still open",
      ackDoneWhileOpen, `ack -> ${D.all().match(/ACK:[0-9a-f-]+/)?.[0] ?? "MISSING"} while cleanup tx still open (B_COMMITTED not yet emitted)`);
    [B, D].forEach((s) => s.close());
  }

  // ================= G3 — one generation per transaction =================
  {
    drainAll(cn);
    const f = seed(cn, "g3", 5, 300, 6); // 2 eligible (300, 301); one reclaim_one must tombstone exactly 1
    const old0 = f.snaps[0], old1 = f.snaps[1], cur = f.snaps[4];
    const A = new Session(cn, "g3A"), D = new Session(cn, "g3D");
    A.send("BEGIN;"); A.send("SELECT 'RID:' || coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');"); A.mark("A_RECLAIMED");
    await A.waitFor("A_RECLAIMED");
    D.send("BEGIN;"); D.send(ackSql(f, cur.snap)); D.mark("D_DONE");
    await waitQueuedOnAdvisory(cn, "g3D");
    A.send("COMMIT;"); A.mark("A_COMMITTED"); await A.waitFor("A_COMMITTED");
    await D.waitFor("D_DONE"); D.send("COMMIT;"); D.mark("D_COMMITTED"); await D.waitFor("D_COMMITTED");
    const st0 = snapState(cn, old0.snap), st1 = snapState(cn, old1.snap);
    ok("G3: a single reclaim_one tombstones EXACTLY one generation; the other eligible stays READY",
      st0.startsWith("RECLAIMED|") && st1.startsWith("READY|") && reclaimedCount(cn, f.sub) === "1",
      `oldest ${old0.gen}: ${st0}; next-eligible ${old1.gen}: ${st1}; reclaimed count=${reclaimedCount(cn, f.sub)}`);
    ok("G3: an ack queued during the call acquires SNAP immediately after the one-generation commit",
      D.all().includes("ACK:"), `queued ack -> ${D.all().match(/ACK:[0-9a-f-]+/)?.[0] ?? "MISSING"}`);
    [A, D].forEach((s) => s.close());
  }

  // ================= G4 — exactly-once under two janitors =================
  {
    drainAll(cn);
    const f = seed(cn, "g4", 4, 400, 6); // exactly 1 eligible (gen 400); both janitors nominate it
    const old = f.snaps[0];
    const A = new Session(cn, "g4A"), B = new Session(cn, "g4B");
    A.send("BEGIN;"); A.send("SELECT 'RIDA:' || coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');"); A.mark("A_DONE");
    await A.waitFor("A_DONE"); // A tombstoned the only eligible gen, holds SNAP
    B.send("BEGIN;"); B.send("SELECT 'RIDB:' || coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');"); B.mark("B_DONE");
    await waitQueuedOnAdvisory(cn, "g4B"); // B nominated the same gen (A uncommitted) and queues on SNAP
    A.send("COMMIT;"); A.mark("A_COMMITTED"); await A.waitFor("A_COMMITTED");
    await B.waitFor("B_DONE"); B.send("COMMIT;"); B.mark("B_COMMITTED"); await B.waitFor("B_COMMITTED");
    noDeadlock("G4", A, B);
    const aWon = /RIDA:[0-9a-f-]+/.test(A.all()), bNull = /RIDB:NULL/.test(B.all());
    ok("G4: two janitors on one generation -> exactly 1 RECLAIMED, audit=1, outbox=1, loser returns NULL",
      aWon && bNull && reclaimedCount(cn, f.sub) === "1" && evidence(cn, old.snap) === "1/1",
      `A -> ${A.all().match(/RIDA:[0-9a-f-]+|RIDA:NULL/)?.[0]}; B -> ${B.all().match(/RIDB:[0-9a-f-]+|RIDB:NULL/)?.[0]}; reclaimed=${reclaimedCount(cn, f.sub)} audit/outbox=${evidence(cn, old.snap)}`);
    [A, B].forEach((s) => s.close());
  }

  // ================= G5 — protection re-check under SNAP =================
  {
    drainAll(cn);
    const f = seed(cn, "g5", 4, 500, 6); // gen 500 eligible
    const old = f.snaps[0];
    const A = new Session(cn, "g5A"), B = new Session(cn, "g5B");
    // A acks the OLDEST (making it latest-INSTALLED) in an OPEN tx -> holds SNAP; ack not yet committed.
    A.send("BEGIN;"); A.send(ackSql(f, old.snap)); A.mark("A_ACKED");
    await A.waitFor("A_ACKED");
    // B's reclaim_one nominates the oldest (A's ack uncommitted => not yet latest-installed), then queues on SNAP.
    B.send("BEGIN;"); B.send("SELECT 'RID:' || coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');"); B.mark("B_DONE");
    await waitQueuedOnAdvisory(cn, "g5B");
    A.send("COMMIT;"); A.mark("A_COMMITTED"); await A.waitFor("A_COMMITTED"); // now the oldest IS latest-installed
    await B.waitFor("B_DONE"); B.send("COMMIT;"); B.mark("B_COMMITTED"); await B.waitFor("B_COMMITTED");
    noDeadlock("G5", A, B);
    const st = snapState(cn, old.snap);
    ok("G5: a candidate that becomes latest-INSTALLED while the janitor waits on SNAP is skipped (stays READY with payload)",
      /RID:NULL/.test(B.all()) && st.startsWith("READY|6|6|2|") && A.all().includes("ACK:"),
      `janitor -> ${B.all().match(/RID:[0-9a-f-]+|RID:NULL/)?.[0]}; oldest ${old.gen}: ${st} (READY, payload intact); ack recorded=${A.all().includes("ACK:")}`);
    [A, B].forEach((s) => s.close());
  }

  // ================= G6 — crash-safe resumable cleanup =================
  {
    drainAll(cn);
    const f = seed(cn, "g6", 4, 600, 7); // gen 600 eligible; 7 items across 3 parts
    const old = f.snaps[0];
    psql(cn, `SELECT mdm_api.reclaim_one_delivery_snapshot();`); // tombstone committed, payload NOT cleaned = crash sim
    const evid0 = evidence(cn, old.snap);
    // ABORTED chunk leaves payload intact: BEGIN; cleanup(2); ROLLBACK -> items unchanged.
    const before = snapState(cn, old.snap);
    const abort = new Session(cn, "g6ab");
    abort.send("BEGIN;"); abort.send("SELECT 'DEL:'||mdm_api.cleanup_reclaimed_delivery_payload(2);"); abort.mark("AB_DEL");
    await abort.waitFor("AB_DEL");
    abort.send("ROLLBACK;"); abort.mark("AB_ROLLED"); await abort.waitFor("AB_ROLLED"); abort.close();
    const afterAbort = snapState(cn, old.snap);
    ok("G6: an aborted cleanup chunk leaves the payload intact; the next call converges",
      before === afterAbort && before.split("|")[2] === "7",
      `before=${before} afterAbort=${afterAbort} (payload unchanged by a rolled-back chunk)`);
    // Fresh cleanup loop drains to zero.
    let calls = 0; for (;;) { const d = Number(psql(cn, `SELECT mdm_api.cleanup_reclaimed_delivery_payload(2);`)); calls++; if (d === 0) break; if (calls > 50) break; }
    const drained = snapState(cn, old.snap);
    ok("G6: a committed tombstone with uncleaned payload is drained to zero items+parts by a fresh cleanup loop",
      drained.startsWith("RECLAIMED|7|0|0|"), `after ${calls} cleanup calls: ${drained} (tombstone metadata item_count=7 preserved, live payload 0/0)`);
    ok("G6: audit/outbox are NOT re-emitted by cleanup (still 1/1 after a full drain)",
      evidence(cn, old.snap) === "1/1" && evid0 === "1/1",
      `audit/outbox before cleanup=${evid0}, after full drain=${evidence(cn, old.snap)}`);
  }

  // ================= G7 — late tombstone-ACK + no deadlock =================
  {
    drainAll(cn);
    const f = seed(cn, "g7", 4, 700, 6); // gen 700 eligible
    const old = f.snaps[0];
    psql(cn, `SELECT mdm_api.reclaim_one_delivery_snapshot();`); // RECLAIMED-but-uncleaned tombstone
    if (!snapState(cn, old.snap).startsWith("RECLAIMED|")) throw new Error("G7 precondition: not tombstoned");
    const B = new Session(cn, "g7B"), D = new Session(cn, "g7D");
    // Cleanup of the tombstone mid-flight in an OPEN tx (holds child row locks, NO advisory / NO parent lock).
    B.send("BEGIN;"); B.send("SELECT 'DEL:'||mdm_api.cleanup_reclaimed_delivery_payload(1);"); B.mark("B_DEL");
    await B.waitFor("B_DEL");
    // Late owned ack of the RECLAIMED tombstone, concurrent with cleanup.
    const idem = randomUUID();
    D.send("BEGIN;"); D.send(ackSql(f, old.snap, idem)); D.mark("D_DONE");
    await D.waitFor("D_DONE");
    D.send("COMMIT;"); D.mark("D_COMMITTED"); await D.waitFor("D_COMMITTED");
    B.send("COMMIT;"); B.mark("B_COMMITTED"); await B.waitFor("B_COMMITTED");
    noDeadlock("G7", B, D);
    const ackId = D.all().match(/ACK:([0-9a-f-]+)/)?.[1];
    ok("G7: the late ack runs concurrently with cleanup without a deadlock",
      Boolean(ackId) && !/deadlock|40P01/.test(D.all() + B.all()),
      `late ack -> ${ackId ?? "MISSING"} concurrent with mid-flight cleanup; no 40P01`);
    const retry = psql(cn, ackSql(f, old.snap, idem).replaceAll("\n", " "));
    ok("G7: a late owned ack of a RECLAIMED-but-uncleaned tombstone is accepted; a same-key retry is idempotent",
      Boolean(ackId) && retry.includes(`ACK:${ackId}`),
      `first ack ${ackId}; same-key retry -> ${retry.match(/ACK:[0-9a-f-]+/)?.[0] ?? retry.slice(0, 60)}`);
    [B, D].forEach((s) => s.close());
  }

  // ================= G8 — no invisible orphan under concurrent cleanup + abort (Codd counterexample) =================
  {
    drainAll(cn);
    const f = seed(cn, "g8", 4, 800, 6); // gen 800 eligible; 6 items across 2 parts
    const old = f.snaps[0];
    psql(cn, `SELECT mdm_api.reclaim_one_delivery_snapshot();`); // committed dirty tombstone
    if (!snapState(cn, old.snap).startsWith("RECLAIMED|")) throw new Error("G8 precondition: not tombstoned");
    const evid0 = evidence(cn, old.snap);
    const B = new Session(cn, "g8B");
    // B: open transaction, delete ALL items of the tombstone (uncommitted -> holds every item row lock).
    B.send("BEGIN;"); B.send("SELECT 'DELB:'||mdm_api.cleanup_reclaimed_delivery_payload(1000);"); B.mark("B_DEL");
    await B.waitFor("B_DEL");
    const bDeleted = Number(B.all().match(/DELB:(\d+)/)?.[1] ?? "-1");
    if (bDeleted !== 6) throw new Error(`G8 precondition: B deleted ${bDeleted} items, expected all 6`);
    // C: a CONCURRENT autocommit cleanup call. Every item row is locked by B, so its SKIP LOCKED chunk
    // deletes 0 — and the V0035 EXISTS gate must stop it from touching the parts. On V0034 this call
    // deleted the 2 parts and committed, creating the invisible orphan once B rolled back.
    const cResult = Number(psql(cn, `SELECT mdm_api.cleanup_reclaimed_delivery_payload(1000);`));
    const partsAfterC = Number(psql(cn, `SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${old.snap}';`));
    ok("G8: a concurrent cleanup that finds every item row-locked does NOT touch the parts (returns 0, parts intact)",
      cResult === 0 && partsAfterC === 2,
      `concurrent cleanup returned ${cResult} (expected 0); parts committed-intact = ${partsAfterC}/2 while B holds all 6 item locks uncommitted`);
    // B aborts: its item deletes roll back. The tombstone must be fully discoverable again.
    B.send("ROLLBACK;"); B.mark("B_ROLLED");
    await B.waitFor("B_ROLLED");
    noDeadlock("G8", B);
    const afterAbort = snapState(cn, old.snap);
    // Fresh cleanup loop must drain to zero (discovery still sees the parts).
    let calls = 0; for (;;) { const d = Number(psql(cn, `SELECT mdm_api.cleanup_reclaimed_delivery_payload(1000);`)); calls++; if (d === 0) break; if (calls > 50) break; }
    const drained = snapState(cn, old.snap);
    ok("G8: after the lock-holder aborts, the tombstone stays discoverable and a fresh cleanup loop drains it to zero (evidence still 1/1)",
      afterAbort.startsWith("RECLAIMED|6|6|2|") && drained.startsWith("RECLAIMED|6|0|0|") && evidence(cn, old.snap) === "1/1" && evid0 === "1/1",
      `after abort: ${afterAbort} (fully restored, discoverable); after ${calls} cleanup calls: ${drained}; audit/outbox ${evid0} -> ${evidence(cn, old.snap)}`);
    B.close();
  }
} catch (error) {
  process.stdout.write(`\nFATAL: ${error.message}\n`);
  checks.push({ name: "fatal", pass: false });
} finally {
  if (cn) sh(["docker", "rm", "-f", cn]);
}

const passed = checks.filter((c) => c.pass).length;
process.stdout.write(`\n${passed}/${checks.length} bounded-GC deterministic-barrier checks passed\n`);
if (passed === checks.length && checks.length > 0) {
  emitObservation(checks);
  const rp = writeBarrierReceipt(checks);
  if (rp) process.stdout.write(`[receipt] wrote bounded-gc-barrier completion receipt (${MANDATORY_CHECK_NAMES.length} mandatory checks) to ${rp}\n`);
}
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) runBarrier();
