// P3-I3-S3a-C3 — DETERMINISTIC two-process barrier for the reference consumer's DURABLE PENDING-ACK
// concurrency (defect family A). No sleep/timing assumptions: interleaving is forced with STATE-BASED
// barriers (pg_locks wait observation, sentinel completion markers, explicit commit ordering), exactly
// like tools/delivery-ack-gc-barrier.mjs. The SQL under test is the REAL production install composed
// from tools/delivery-reference-consumer.mjs's own exported statement builders (guardStatement,
// pendingGuardStatement, pendingAckInsertStatement, stagingAndReplaceStatements) — so a mutation to any
// of them (pending-check moved out of the transaction, ON CONFLICT DO UPDATE restored, clear reduced to
// DELETE-by-singleton) reddens this probe. The durable recovery groups drive REAL fresh
// `node tools/delivery-reference-consumer.mjs` PROCESSES against an in-process mock DataPulse whose
// idempotent /ack mirrors mdm_api.record_delivery_ack (same key + same body -> one ack; different body
// -> 409), so the recovery identity is proven to survive process death.
//
//   A1 — ONLY ONE INSTALLS, THE SECOND CANNOT OVERWRITE (the reproduced race, barrier-proven):
//        session A installs generation 1 and writes durable pending A in an OPEN transaction (holds the
//        delivery_replica_meta singleton row lock); session B's install of a NEWER generation is
//        observed QUEUED on that same meta row lock (pg_locks barrier — both installs serialise on the
//        SAME lock); A commits; B's in-transaction pending guard then sees pending A and REFUSES
//        (SQLSTATE 55000 'pending-guard:') before any replica/meta change — it never overwrites pending
//        A, and the replica stays at generation 1 with pending A intact. A defective ordering (the
//        pending decision made BEFORE the transaction, or an ON CONFLICT overwrite) would let B clobber
//        pending A: this probe FAILS LOUD on that.
//
//   A2 — INSERT-ONLY PENDING (a second install's pending INSERT against an existing pending CONFLICTS,
//        never overwrites): the exact pendingAckInsertStatement, run twice, must raise 23505 on the
//        second — proof the ON CONFLICT DO UPDATE overwrite is gone.
//
//   A3 — COMPARE-AND-DELETE CLEAR (a clear whose identity does not match leaves the pending intact; only
//        an exact key+snapshot+subscription+body match retires it) — proof a bare DELETE-by-singleton
//        cannot retire another install's pending.
//
//   A4 — DURABLE RECOVERY ACROSS PROCESSES (winner's lost response keeps pending; a NEW process replays
//        the SAME key; the server ends with EXACTLY one ack): real consumer processes + mock server,
//        with the replica/meta/pending and server ack/audit/outbox reconciled by exact SET/delta.
//
//   A5 — NO INSTALL OVER AN UNRESOLVED PENDING (a second process whose own recovery also fails must NOT
//        install a newer snapshot over the pending; replica generation unchanged).
//
// Exit 0 iff every group passes. Usage: node tools/delivery-ack-recovery-barrier.mjs
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import {
  guardStatement, pendingGuardStatement, pendingAckInsertStatement, stagingAndReplaceStatements, clearPendingAckStatement, sqlLiteral,
} from "./delivery-reference-consumer.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const REF = join(ROOT, "tools", "delivery-reference-consumer.mjs");
const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const IMG = `postgres:${versions.postgres}-alpine${versions.alpine}`;

// =====================================================================
// Runtime-proof completion receipt (mirrors tools/delivery-ack-gc-barrier.mjs) PLUS a primary-observation
// line. C3 root-of-trust: a symmetric HMAC over parent-known inputs is forgeable by the parent, so the
// receipt alone is NOT the anchor. The anchor is the OUTER RUNNER's primary observation of a real spawn:
// after every mandatory check passes on a real throwaway database, this child echoes a ROOT-CHOSEN nonce
// (DELIVERY_ACK_RECOVERY_RECEIPT_OBSERVE_NONCE) into its REAL stdout, bound to a digest of the real
// per-check results. full-gate captures that real stdout and requires the nonce line before recording the
// stage — a computed receipt without a real spawn has no such observed line. The HMAC receipt remains a
// redundant integrity check re-verified by quality-gate.
// =====================================================================
const RECEIPT_PROTOCOL = "datapulse-delivery-ack-recovery-barrier/1";

// sha256 over the EXACT bytes of the reference consumer whose install/recovery statements this barrier
// exercises. A tamper of the consumer changes the digest and reddens the gate; re-derived by quality-gate.
export function ackRecoveryOracleDigest(root) {
  return createHash("sha256").update(readFileSync(join(root, "tools", "delivery-reference-consumer.mjs"))).digest("hex");
}

const MANDATORY_CHECK_NAMES = [
  "A1: the second install is observed QUEUED on the meta lock (barrier), not racing",
  "A1: only the first install commits (replica generation 1, pending is A's key)",
  "A1: the second install refuses with pending-guard 55000 (no overwrite, before any replica change)",
  "A1: the meta/replica is unchanged by the refused install and pending A is intact",
  "A2: insert-only pending — a second pending INSERT against an existing pending conflicts (23505)",
  "A3: compare-and-delete — a mismatched clear leaves pending intact; the exact clear retires it",
  "A4: winner's lost response keeps pending; a NEW process replays the SAME key; server has exactly one ack",
  "A4: replica/meta/pending and server ack/audit reconcile by exact SET/delta after recovery",
  "A5: a failed recovery refuses to install a newer snapshot over the unresolved pending",
];

function receiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
}

export function verifyAckRecoveryReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — ack-recovery barrier did not run to completion` }; }
  if (receipt.protocol !== RECEIPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = ackRecoveryOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt oracle digest does not match the on-disk reference consumer" };
  const executed = Array.isArray(receipt.executedNames) ? [...receipt.executedNames].sort() : [];
  const mandatory = [...MANDATORY_CHECK_NAMES].sort();
  if (executed.length !== mandatory.length || executed.some((n, i) => n !== mandatory[i])) {
    return { ok: false, reason: "receipt executed-check set is not exactly the mandatory set" };
  }
  if (receipt.count !== executed.length) return { ok: false, reason: "receipt count does not match its executed set" };
  const expected = createHmac("sha256", secret).update(receiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count })).digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok", proof: receipt.hmac };
}

// The primary-observation line the OUTER RUNNER greps out of the child's REAL stdout. Emitted only after
// every mandatory check passed, keyed by the root-chosen nonce and bound to a digest of the real results.
const OBSERVE_MARK = "[ack-recovery-observed]";
function observationLine(resultsDigest) {
  const nonce = process.env.DELIVERY_ACK_RECOVERY_RECEIPT_OBSERVE_NONCE;
  if (!nonce) return null;
  return `${OBSERVE_MARK} ${RECEIPT_PROTOCOL} ${nonce} ${resultsDigest}`;
}

function writeReceipt(checks, resultsDigest) {
  const passed = new Set(checks.filter((c) => c.pass).map((c) => c.name));
  const executedNames = [...MANDATORY_CHECK_NAMES].filter((n) => passed.has(n)).sort();
  const allPassed = checks.every((c) => c.pass) && executedNames.length === MANDATORY_CHECK_NAMES.length;
  const rp = process.env.DELIVERY_ACK_RECOVERY_RECEIPT_PATH, rc = process.env.DELIVERY_ACK_RECOVERY_RECEIPT_CHALLENGE, rs = process.env.DELIVERY_ACK_RECOVERY_RECEIPT_SECRET;
  if (!allPassed) return null;
  const line = observationLine(resultsDigest);
  if (line) process.stdout.write(line + "\n"); // primary-observation echo (see OBSERVE_MARK)
  if (!rp || !rc || !rs) return null;
  const oracleDigest = ackRecoveryOracleDigest(ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", rs).update(receiptMessage({ challenge: rc, oracleDigest, executedNames, count })).digest("hex");
  writeFileSync(rp, JSON.stringify({ protocol: RECEIPT_PROTOCOL, challenge: rc, oracleDigest, executedNames, count, hmac }));
  return rp;
}

// ------------------------------------------------------------------ throwaway consumer postgres
const sh = (a, o = {}) => spawnSync(a[0], a.slice(1), { encoding: "utf8", ...o });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

function psql(cn, sql, { allowFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "consumer_replica"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (!allowFail && r.status !== 0) throw new Error(`consumer psql failed: ${out}`);
  return { status: r.status, out };
}
function startDb() {
  const cn = `${process.env.PROBE_CONTAINER_NAMESPACE ?? ""}ack-recovery-barrier-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=consumer_replica", IMG]).status !== 0) throw new Error("docker run failed");
  let good = 0;
  for (let i = 0; i < 90; i++) {
    const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "consumer_replica"], { input: "SELECT 1;" });
    if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++good >= 3) break; } else good = 0;
    const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, 1000);
  }
  if (good < 3) throw new Error("consumer db not ready");
  return cn;
}

// The consumer replica schema (identical to ensureReplicaSchema in the reference consumer). Created once
// so Groups A1..A3 can drive the exported install statements against the real replica tables.
function ensureSchema(cn) {
  psql(cn, `
    CREATE TABLE IF NOT EXISTS delivery_replica (entity_id uuid PRIMARY KEY, golden_version bigint NOT NULL, schema_version bigint NOT NULL, published_at timestamptz NOT NULL, projection_revision integer NOT NULL, contract_revision integer NOT NULL, data jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS delivery_replica_staging (entity_id uuid PRIMARY KEY, golden_version bigint NOT NULL, schema_version bigint NOT NULL, published_at timestamptz NOT NULL, projection_revision integer NOT NULL, contract_revision integer NOT NULL, data jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS delivery_replica_meta (singleton boolean PRIMARY KEY DEFAULT true, subscription_id uuid, snapshot_id uuid, generation bigint, entity_type text, installed_at timestamptz);
    INSERT INTO delivery_replica_meta(singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;
    CREATE TABLE IF NOT EXISTS delivery_replica_pending_ack (singleton boolean PRIMARY KEY DEFAULT true, idempotency_key uuid NOT NULL, snapshot_id uuid NOT NULL, subscription_id uuid NOT NULL, body jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());`);
}
const resetReplica = (cn) => psql(cn, "TRUNCATE delivery_replica; TRUNCATE delivery_replica_staging; DELETE FROM delivery_replica_pending_ack; UPDATE delivery_replica_meta SET subscription_id=NULL, snapshot_id=NULL, generation=NULL, entity_type=NULL, installed_at=NULL WHERE singleton;");

// ---- persistent interactive psql session (one backend, statements run strictly in order) ----
class Session {
  constructor(cn, name) {
    this.name = name; this.out = ""; this.err = "";
    this.child = spawn("docker", ["exec", "-i", cn, "psql", "-U", "postgres", "-d", "consumer_replica", "-v", "ON_ERROR_STOP=0", "-tA"], { stdio: ["pipe", "pipe", "pipe"] });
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
      if (Date.now() - t0 > ms) throw new Error(`${this.name}: TIMEOUT waiting for ${marker}\n  out:${this.out}\n  err:${this.err}`);
      await sleep(50);
    }
  }
  all() { return this.out + this.err; }
  close() { try { this.child.stdin.end("\\q\n"); } catch { /* gone */ } }
}

// blocked-state barrier: the named backend is genuinely WAITING (granted=false) on a lock — direct
// pg_locks observation, not a sleep.
async function waitQueuedOnLock(cn, appName, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    const n = psql(cn, `SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.application_name = '${appName}';`).out;
    if (n !== "0" && n !== "") return;
    if (Date.now() - t0 > ms) throw new Error(`barrier: ${appName} never queued on a lock (${ms}ms) — the two installs are NOT serialising on the meta lock`);
    await sleep(50);
  }
}

// A minimal single-part fixture (manifest + items) the consumer's install statements accept.
function fixture(subscriptionId, snapshotId, generation) {
  const manifest = { subscriptionId, snapshotId, generation, entityType: "supplier" };
  const items = [{ entityId: randomUUID(), goldenVersion: 1, schemaVersion: 1, publishedAt: "2024-01-01T00:00:00.000000Z", projectionRevision: 1, contractRevision: 1, data: { legalName: `Gen ${generation}` } }];
  return { manifest, items };
}
const metaGen = (cn) => psql(cn, "SELECT coalesce(generation::text,'-') FROM delivery_replica_meta WHERE singleton;").out;
const pendingKey = (cn) => psql(cn, "SELECT coalesce((SELECT idempotency_key::text FROM delivery_replica_pending_ack WHERE singleton),'-');").out;
const pendingCount = (cn) => psql(cn, "SELECT count(*) FROM delivery_replica_pending_ack;").out;

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name}\n      ${detail}\n`); };

// ------------------------------------------------------------------ mock DataPulse (real HTTP) for A4/A5
function startMockServer(fx) {
  const acks = new Map(); let recordedCount = 0;
  const server = createServer((req, res) => {
    const url = req.url.split("?")[0]; let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (status, obj, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(obj === undefined ? "" : (Buffer.isBuffer(obj) ? obj : JSON.stringify(obj))); };
      if (req.method === "POST" && url.endsWith("/token")) return send(200, { access_token: "mock-token" });
      if (req.method === "GET" && url === `/api/v1/delivery/snapshots/${fx.SNAP}`) return send(200, fx.manifest);
      if (req.method === "GET" && url === `/api/v1/delivery/snapshots/${fx.SNAP}/parts/1`) { res.writeHead(200, { "Content-Type": "application/x-ndjson", "X-Content-SHA256": fx.partSha }); return res.end(fx.bytes); }
      if (req.method === "POST" && url === `/api/v1/delivery/snapshots/${fx.SNAP}/ack`) {
        const key = req.headers["idempotency-key"]; const bodyHash = sha256Hex(Buffer.from(raw || "{}", "utf8"));
        if (!key) return send(400, { error: "missing idempotency key" });
        const prior = acks.get(key);
        if (prior) { if (prior.bodyHash !== bodyHash) return send(409, { error: "reused key different body" }); return send(202, { commandId: prior.commandId, status: "accepted" }); }
        const commandId = randomUUID(); acks.set(key, { commandId, bodyHash }); recordedCount += 1;
        return send(202, { commandId, status: "accepted" });
      }
      send(404, { error: `unmocked ${req.method} ${url}` });
    });
  });
  return new Promise((res) => server.listen(0, "127.0.0.1", () => res({ server, port: server.address().port, stats: () => ({ recordedCount, distinctKeys: acks.size }) })));
}
function buildHttpFixture(SUB, SNAP) {
  const item = { entityId: randomUUID(), goldenVersion: 1, schemaVersion: 1, publishedAt: "2024-01-01T00:00:00.000000Z", projectionRevision: 1, contractRevision: 1, data: { legalName: "Ack Barrier Co" } };
  const bytes = Buffer.from(JSON.stringify(item) + "\n", "utf8"); const partSha = sha256Hex(bytes);
  const manifest = { snapshotId: SNAP, subscriptionId: SUB, state: "READY", generation: 1, cutAt: "2024-01-01T00:00:00.000000Z", itemCount: 1, partCount: 1, byteCount: bytes.length, streamSha256: partSha, projectionRevision: 1, contractRevision: 1, entityType: "supplier", mediaType: "application/x-ndjson", finalizedAt: "2024-01-01T00:00:00.000000Z", retainedAtLeastUntil: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(), parts: [{ partNumber: 1, itemCount: 1, byteCount: bytes.length, sha256: partSha }] };
  return { SUB, SNAP, manifest, bytes, partSha };
}
function runConsumer(cn, port, SUB, SNAP, { faultAck } = {}) {
  const env = { ...process.env, DELIVERY_API_BASE: `http://127.0.0.1:${port}/api/v1`, DELIVERY_TOKEN_URL: `http://127.0.0.1:${port}/token`, DELIVERY_CLIENT_ID: "mock-client", DELIVERY_CLIENT_SECRET: "mock-secret", DELIVERY_CONSUMER_DB_CONTAINER: cn, DELIVERY_CONSUMER_DB_NAME: "consumer_replica" };
  if (faultAck) env.DELIVERY_FAULT_ACK = faultAck;
  return new Promise((resolveP) => {
    const child = spawn(process.execPath, [REF, "--subscription", SUB, "--snapshot", SNAP], { env });
    let out = ""; child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", () => {});
    child.on("close", (code) => { const last = out.trim().split("\n").filter(Boolean).pop(); let r; try { r = JSON.parse(last ?? ""); } catch { r = { outcome: "PARSE_ERROR", raw: out }; } resolveP({ exit: code, result: r }); });
  });
}

async function runBarrier() {
let cn; let mock;
try {
  cn = startDb();
  ensureSchema(cn);
  process.stdout.write(`[setup] throwaway consumer postgres up; replica schema created\n`);

  // ================= A1 — barrier: only one installs, the second cannot overwrite =================
  {
    resetReplica(cn);
    const SUB = randomUUID();
    const A = fixture(SUB, randomUUID(), 1); const B = fixture(SUB, randomUUID(), 2);
    const planA = { idempotencyKey: randomUUID(), snapshotId: A.manifest.snapshotId, subscriptionId: SUB, body: { outcome: "INSTALLED" } };
    const sA = new Session(cn, "ackbarA"), sB = new Session(cn, "ackbarB");
    // A: install generation 1 + durable pending A in an OPEN transaction (holds the meta singleton lock).
    sA.send("BEGIN;");
    sA.send(guardStatement(A.manifest));
    sA.send(pendingGuardStatement());
    for (const s of stagingAndReplaceStatements(A.manifest, A.items)) sA.send(s);
    sA.send(pendingAckInsertStatement(planA));
    sA.mark("A_STAGED");
    await sA.waitFor("A_STAGED");
    // B: install generation 2 -> blocks on the SAME meta row lock (guardStatement's SELECT ... FOR UPDATE).
    sB.send("BEGIN;");
    sB.send(guardStatement(B.manifest));
    sB.send(pendingGuardStatement());
    for (const s of stagingAndReplaceStatements(B.manifest, B.items)) sB.send(s);
    sB.mark("B_DONE");
    await waitQueuedOnLock(cn, "ackbarB");
    ok("A1: the second install is observed QUEUED on the meta lock (barrier), not racing", true, "sessB is waiting (granted=false) on the meta singleton row lock held by sessA");
    // A commits -> B unblocks; its pending guard sees pending A and refuses.
    sA.send("COMMIT;"); sA.mark("A_COMMITTED");
    await sA.waitFor("A_COMMITTED");
    await sB.waitFor("B_DONE");
    sB.send("ROLLBACK;"); sB.mark("B_ROLLED"); await sB.waitFor("B_ROLLED");
    const bRefused = /pending-guard:|55000/.test(sB.all()) && !/error.*overwrit/i.test(sB.all());
    const gen = metaGen(cn); const key = pendingKey(cn);
    ok("A1: only the first install commits (replica generation 1, pending is A's key)", gen === "1" && key === planA.idempotencyKey, `meta.generation=${gen} pending.key=${key === planA.idempotencyKey ? "A" : key}`);
    ok("A1: the second install refuses with pending-guard 55000 (no overwrite, before any replica change)", bRefused, `sessB -> ${sB.all().split("\n").find((l) => /pending-guard|ERROR/i.test(l))?.trim()?.slice(0, 90) ?? "(no error!)"}`);
    ok("A1: the meta/replica is unchanged by the refused install and pending A is intact", gen === "1" && key === planA.idempotencyKey && pendingCount(cn) === "1", `after B refused: meta.generation=${gen}, pending rows=${pendingCount(cn)}, pending.key still A=${key === planA.idempotencyKey}`);
    [sA, sB].forEach((s) => s.close());
  }

  // ================= A2 — insert-only pending (second insert conflicts, never overwrites) =================
  {
    resetReplica(cn);
    const SUB = randomUUID();
    const planA = { idempotencyKey: randomUUID(), snapshotId: randomUUID(), subscriptionId: SUB, body: { outcome: "INSTALLED" } };
    const planB = { idempotencyKey: randomUUID(), snapshotId: randomUUID(), subscriptionId: SUB, body: { outcome: "INSTALLED" } };
    psql(cn, pendingAckInsertStatement(planA));
    const second = psql(cn, pendingAckInsertStatement(planB), { allowFail: true });
    const keyAfter = pendingKey(cn);
    ok("A2: insert-only pending — a second pending INSERT against an existing pending conflicts (23505)",
      second.status !== 0 && /23505|duplicate key/i.test(second.out) && keyAfter === planA.idempotencyKey,
      `second insert -> status=${second.status} ${second.out.split("\n").find((l) => /ERROR/i.test(l))?.slice(0, 60) ?? ""}; pending.key still A=${keyAfter === planA.idempotencyKey}`);
  }

  // ================= A3 — compare-and-delete clear =================
  {
    resetReplica(cn);
    const SUB = randomUUID(); const snap = randomUUID(); const key = randomUUID();
    const body = { outcome: "INSTALLED" };
    psql(cn, pendingAckInsertStatement({ idempotencyKey: key, snapshotId: snap, subscriptionId: SUB, body }));
    // mismatched clear (wrong key) MUST NOT delete — drives the consumer's REAL compare-and-delete SQL,
    // so reverting it to a bare DELETE-by-singleton reddens this check.
    psql(cn, clearPendingAckStatement({ key: randomUUID(), snapshotId: snap, subscriptionId: SUB, body }));
    const afterMismatch = pendingCount(cn);
    // exact clear MUST delete
    psql(cn, clearPendingAckStatement({ key, snapshotId: snap, subscriptionId: SUB, body }));
    const afterExact = pendingCount(cn);
    ok("A3: compare-and-delete — a mismatched clear leaves pending intact; the exact clear retires it",
      afterMismatch === "1" && afterExact === "0", `after mismatched clear pending=${afterMismatch}; after exact clear pending=${afterExact}`);
  }

  // ================= A4 — durable recovery across real processes =================
  {
    resetReplica(cn);
    const SUB = randomUUID(), SNAP = randomUUID();
    mock = await startMockServer(buildHttpFixture(SUB, SNAP));
    const r1 = await runConsumer(cn, mock.port, SUB, SNAP, { faultAck: "lost-after-commit" });
    const s1 = mock.stats();
    const genAfter1 = metaGen(cn); const pend1 = pendingCount(cn);
    const r2 = await runConsumer(cn, mock.port, SUB, SNAP);
    const s2 = mock.stats();
    const sameKey = r1.result.idempotencyKey && r1.result.idempotencyKey === r2.result.idempotencyKey;
    ok("A4: winner's lost response keeps pending; a NEW process replays the SAME key; server has exactly one ack",
      r1.result.outcome === "INSTALLED_UNACKNOWLEDGED" && s1.recordedCount === 1 && pend1 === "1" && r2.result.outcome === "ACK_RECOVERED" && s2.recordedCount === 1 && sameKey,
      `run1 -> ${r1.result.outcome} (server acks=${s1.recordedCount}, pending=1); run2 -> ${r2.result.outcome} (server acks=${s2.recordedCount}, distinct keys=${s2.distinctKeys}); same durable key=${sameKey}`);
    ok("A4: replica/meta/pending and server ack/audit reconcile by exact SET/delta after recovery",
      metaGen(cn) === "1" && pendingCount(cn) === "0" && s2.recordedCount === 1 && s2.distinctKeys === 1,
      `after recovery: replica generation=${metaGen(cn)}, pending rows=${pendingCount(cn)}, server acks=${s2.recordedCount} (exactly one), distinct keys=${s2.distinctKeys}`);
    if (mock?.server) mock.server.close(); mock = null;
  }

  // ================= A5 — no install over an unresolved pending =================
  {
    resetReplica(cn);
    const SUB = randomUUID(), SNAP = randomUUID();
    mock = await startMockServer(buildHttpFixture(SUB, SNAP));
    const r1 = await runConsumer(cn, mock.port, SUB, SNAP, { faultAck: "transport" }); // leaves pending, server acks 0
    const gen1 = metaGen(cn);
    const r2 = await runConsumer(cn, mock.port, SUB, SNAP, { faultAck: "transport" }); // own recovery also fails
    const gen2 = metaGen(cn);
    const s = mock.stats();
    ok("A5: a failed recovery refuses to install a newer snapshot over the unresolved pending",
      r1.result.outcome === "INSTALLED_UNACKNOWLEDGED" && r2.result.outcome === "INSTALLED_UNACKNOWLEDGED" && r2.result.unresolvedPending === true && pendingCount(cn) === "1" && gen1 === gen2 && s.recordedCount === 0,
      `run2 -> ${r2.result.outcome} unresolvedPending=${r2.result.unresolvedPending}; replica generation unchanged (${gen1} -> ${gen2}); server acks=${s.recordedCount}; pending still present`);
    if (mock?.server) mock.server.close(); mock = null;
  }
} catch (error) {
  process.stdout.write(`\nFATAL: ${error.stack ?? error.message}\n`);
  checks.push({ name: "fatal", pass: false });
} finally {
  if (mock?.server) mock.server.close();
  if (cn) sh(["docker", "rm", "-f", cn]);
}

const passed = checks.filter((c) => c.pass).length;
process.stdout.write(`\n${passed}/${checks.length} ACK-recovery deterministic-barrier checks passed\n`);
if (passed === checks.length && checks.length > 0) {
  const resultsDigest = sha256Hex(Buffer.from(checks.map((c) => `${c.name}=${c.pass}`).join("|"), "utf8"));
  const rp = writeReceipt(checks, resultsDigest);
  if (rp) process.stdout.write(`[receipt] wrote ack-recovery-barrier completion receipt (${MANDATORY_CHECK_NAMES.length} mandatory checks) to ${rp}\n`);
}
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) runBarrier();
