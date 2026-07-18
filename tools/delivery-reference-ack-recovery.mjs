// P3-I3-S3a-C2 — committed, SELF-CONTAINED evidence that the reference consumer's acknowledgement
// recovery is DURABLE and IDEMPOTENT ACROSS PROCESSES (Blocker 2). No staging stack / Keycloak /
// DataPulse app is required: it stands up its OWN throwaway "consumer" PostgreSQL and an in-process
// mock DataPulse HTTP surface whose /ack endpoint is idempotent on the Idempotency-Key + body EXACTLY
// like mdm_api.record_delivery_ack (same key + same body -> the SAME commandId, one server-side ack;
// same key + different body -> 409). Every acknowledgement retry is performed by a FRESH `node
// tools/delivery-reference-consumer.mjs` PROCESS — never by re-calling a function in one session — so
// this proves the recovery identity survives process death.
//
// Scenarios (each pairs a fault run with a clean recovery run, both new processes):
//   A transport-before-server-commit : run1 install commits + writes the durable pending ack, but the
//        ack throws BEFORE the server is told (server ack count = 0). run2 replays the SAME key/body ->
//        the server records EXACTLY ONE ack. INSTALLED_UNACKNOWLEDGED exits non-zero; the replica is
//        never rolled back.
//   B response-lost-after-server-commit : run1's ack REALLY reaches the server (1 ack) then the
//        response is lost. run2 replays the SAME key -> the server converges on the SAME commandId, the
//        ack count stays 1 (no duplicate).
//   C crash-after-202-before-clear : a successful ack is followed by a re-inserted pending row (the
//        clear never committed). run2 replays the SAME key -> idempotent 202, ack count stays 1.
//   D no-install-over-unresolved-pending : with an unresolved pending ack, a run whose own recovery
//        also fails must NOT install the newly-requested snapshot; it exits non-zero, replica unchanged.
//   E reused-key-different-body-409 : the server (mirroring the DB) 409-conflicts a reused key whose
//        body differs — the property the durable "same key + same body" recovery relies on.
//
// Usage: node tools/delivery-reference-ack-recovery.mjs
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const REF = join(ROOT, "tools", "delivery-reference-consumer.mjs");
const IMG = "postgres:18.4-alpine3.23";
const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");
const sh = (a, o = {}) => spawnSync(a[0], a.slice(1), { encoding: "utf8", ...o });
const sleep = (ms) => { const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, ms); };

// ---- a valid single-part snapshot fixture the reference consumer's byte/structural checks accept ----
const SUB = randomUUID();
const SNAP = randomUUID();
function buildFixture() {
  const item = { entityId: randomUUID(), goldenVersion: 1, schemaVersion: 1, publishedAt: "2024-01-01T00:00:00.000000Z", projectionRevision: 1, contractRevision: 1, data: { legalName: "Ack Recovery Co" } };
  const bytes = Buffer.from(JSON.stringify(item) + "\n", "utf8");
  const partSha = sha256Hex(bytes);
  const manifest = {
    snapshotId: SNAP, subscriptionId: SUB, state: "READY", generation: 1, cutAt: "2024-01-01T00:00:00.000000Z",
    itemCount: 1, partCount: 1, byteCount: bytes.length, streamSha256: partSha,
    projectionRevision: 1, contractRevision: 1, entityType: "supplier", mediaType: "application/x-ndjson",
    finalizedAt: "2024-01-01T00:00:00.000000Z", retainedAtLeastUntil: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
    parts: [{ partNumber: 1, itemCount: 1, byteCount: bytes.length, sha256: partSha }],
  };
  return { manifest, bytes, partSha };
}

// ---- mock DataPulse HTTP surface: token + manifest + parts + idempotent ack (mirrors the DB) ----
function startMockServer(fixture) {
  const acks = new Map();       // idempotencyKey -> { commandId, bodyHash }
  let recordedCount = 0;        // distinct server-side ack rows for SNAP
  const server = createServer((req, res) => {
    const url = req.url.split("?")[0];
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (status, obj, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(obj === undefined ? "" : (Buffer.isBuffer(obj) ? obj : JSON.stringify(obj))); };
      if (req.method === "POST" && url.endsWith("/token")) return send(200, { access_token: "mock-token" });
      if (req.method === "GET" && url === `/api/v1/delivery/snapshots/${SNAP}`) return send(200, fixture.manifest);
      if (req.method === "GET" && url === `/api/v1/delivery/snapshots/${SNAP}/parts/1`) {
        res.writeHead(200, { "Content-Type": "application/x-ndjson", "X-Content-SHA256": fixture.partSha });
        return res.end(fixture.bytes);
      }
      if (req.method === "POST" && url === `/api/v1/delivery/snapshots/${SNAP}/ack`) {
        const key = req.headers["idempotency-key"];
        const bodyHash = sha256Hex(Buffer.from(raw || "{}", "utf8"));
        if (!key) return send(400, { error: "missing idempotency key" });
        const prior = acks.get(key);
        if (prior) {
          if (prior.bodyHash !== bodyHash) return send(409, { error: "idempotency key reused with a different body" });
          return send(202, { commandId: prior.commandId, status: "accepted" }); // converge, no new row
        }
        const commandId = randomUUID();
        acks.set(key, { commandId, bodyHash });
        recordedCount += 1;
        return send(202, { commandId, status: "accepted" });
      }
      send(404, { error: `unmocked ${req.method} ${url}` });
    });
  });
  return new Promise((res) => server.listen(0, "127.0.0.1", () => res({ server, port: server.address().port, stats: () => ({ recordedCount, distinctKeys: acks.size, keys: [...acks.keys()] }) })));
}

// ---- throwaway consumer PostgreSQL ----
function startConsumerDb() {
  const cn = `ackrec-consumer-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=consumer_replica", IMG]).status !== 0) throw new Error("consumer db run failed");
  let good = 0;
  for (let i = 0; i < 90; i++) { const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "consumer_replica"], { input: "SELECT 1;" }); if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++good >= 3) break; } else good = 0; sleep(1000); }
  if (good < 3) throw new Error("consumer db not ready");
  return cn;
}
const consumerPsql = (cn, sql) => ((r) => { if (r.status !== 0) throw new Error(`consumer psql: ${(r.stdout ?? "") + (r.stderr ?? "")}`); return (r.stdout ?? "").trim(); })(sh(["docker", "exec", "-i", cn, "psql", "-tA", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "consumer_replica"], { input: sql }));

// ---- run the reference consumer as a FRESH process ----
// ASYNC spawn (never spawnSync): the mock DataPulse server runs in THIS process's event loop, so a
// synchronous child would deadlock (the blocked loop could not answer the child's HTTP calls).
function runConsumer(cn, port, { snapshot = SNAP, faultAck } = {}) {
  const env = {
    ...process.env,
    DELIVERY_API_BASE: `http://127.0.0.1:${port}/api/v1`,
    DELIVERY_TOKEN_URL: `http://127.0.0.1:${port}/token`,
    DELIVERY_CLIENT_ID: "mock-client",
    DELIVERY_CLIENT_SECRET: "mock-secret",
    DELIVERY_CONSUMER_DB_CONTAINER: cn,
    DELIVERY_CONSUMER_DB_NAME: "consumer_replica",
  };
  if (faultAck) env.DELIVERY_FAULT_ACK = faultAck;
  return new Promise((resolveP) => {
    const child = spawn(process.execPath, [REF, "--subscription", SUB, "--snapshot", snapshot], { env });
    let out = ""; let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => {
      const last = out.trim().split("\n").filter(Boolean).pop();
      let result; try { result = JSON.parse(last ?? ""); } catch { result = { outcome: "PARSE_ERROR", raw: out, err }; }
      resolveP({ exit: code, result });
    });
  });
}
const pendingRows = (cn) => Number(consumerPsql(cn, "SELECT count(*) FROM delivery_replica_pending_ack;"));
const replicaGen = (cn) => consumerPsql(cn, "SELECT coalesce(generation::text,'-') FROM delivery_replica_meta WHERE singleton;");

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name}\n      ${detail}\n`); };

let cn, mock;
try {
  const fixture = buildFixture();
  mock = await startMockServer(fixture);
  process.stdout.write(`[ack-recovery] mock DataPulse on 127.0.0.1:${mock.port}; starting throwaway consumer db\n`);
  cn = startConsumerDb();

  // ---------- A: transport-before-server-commit ----------
  {
    const r1 = await runConsumer(cn, mock.port, { faultAck: "transport" });
    const s1 = mock.stats();
    const okA1 = r1.result.outcome === "INSTALLED_UNACKNOWLEDGED" && r1.exit !== 0 && s1.recordedCount === 0 && pendingRows(cn) === 1;
    const r2 = await runConsumer(cn, mock.port); // recovery (new process, no fault)
    const s2 = mock.stats();
    const okA2 = r2.result.outcome === "ACK_RECOVERED" && r2.exit === 0 && s2.recordedCount === 1 && pendingRows(cn) === 0;
    ok("A transport-before-commit: pending kept, ack rows 0->1 via same-key recovery, exactly one ack",
      okA1 && okA2,
      `run1 -> ${r1.result.outcome} (exit ${r1.exit}, server acks=${s1.recordedCount}, pending=1); run2 -> ${r2.result.outcome} (server acks=${s2.recordedCount}, distinct keys=${s2.distinctKeys}, pending cleared); same durable key=${r1.result.idempotencyKey === r2.result.idempotencyKey}`);
  }

  // reset server + consumer state between scenarios
  const reset = () => { consumerPsql(cn, "DELETE FROM delivery_replica_pending_ack; TRUNCATE delivery_replica; UPDATE delivery_replica_meta SET generation=NULL, snapshot_id=NULL, subscription_id=NULL;"); };
  reset();
  mock = await restart(mock, fixture);

  // ---------- B: response-lost-after-server-commit ----------
  {
    const r1 = await runConsumer(cn, mock.port, { faultAck: "lost-after-commit" });
    const s1 = mock.stats();
    const okB1 = r1.result.outcome === "INSTALLED_UNACKNOWLEDGED" && r1.exit !== 0 && s1.recordedCount === 1 && pendingRows(cn) === 1;
    const cmdBefore = s1.recordedCount;
    const r2 = await runConsumer(cn, mock.port);
    const s2 = mock.stats();
    const okB2 = r2.result.outcome === "ACK_RECOVERED" && s2.recordedCount === 1 && pendingRows(cn) === 0;
    ok("B response-lost-after-commit: server already had 1 ack; same-key recovery converges, still 1 (no duplicate)",
      okB1 && okB2,
      `run1 -> ${r1.result.outcome} (server acks=${s1.recordedCount} committed before loss); run2 recovery -> ${r2.result.outcome} (server acks=${s2.recordedCount}, distinct keys=${s2.distinctKeys}) — no duplicate`);
  }
  reset(); mock = await restart(mock, fixture);

  // ---------- C: crash-after-202-before-clear ----------
  {
    const r1 = await runConsumer(cn, mock.port); // clean install + ack 202 + clear
    const s1 = mock.stats();
    const key = r1.result.idempotencyKey;
    // simulate a crash BETWEEN the server 202 and the local pending-clear: re-insert the pending row.
    consumerPsql(cn, `INSERT INTO delivery_replica_pending_ack(singleton, idempotency_key, snapshot_id, subscription_id, body, created_at) VALUES (true, '${key}'::uuid, '${SNAP}'::uuid, '${SUB}'::uuid, '{"outcome":"INSTALLED"}'::jsonb, now()) ON CONFLICT (singleton) DO UPDATE SET idempotency_key=EXCLUDED.idempotency_key, snapshot_id=EXCLUDED.snapshot_id, subscription_id=EXCLUDED.subscription_id, body=EXCLUDED.body;`);
    const r2 = await runConsumer(cn, mock.port);
    const s2 = mock.stats();
    const okC = r1.result.outcome === "INSTALLED" && r1.exit === 0 && s1.recordedCount === 1 && r2.result.outcome === "ACK_RECOVERED" && s2.recordedCount === 1 && pendingRows(cn) === 0;
    ok("C crash-after-202-before-clear: re-inserted pending replays the SAME key, converges, ack stays 1",
      okC,
      `run1 -> ${r1.result.outcome} (acks=${s1.recordedCount}); re-inserted pending (key ${key}); run2 -> ${r2.result.outcome} (acks=${s2.recordedCount}) — idempotent convergence, pending cleared`);
  }
  reset(); mock = await restart(mock, fixture);

  // ---------- D: no new install over an unresolved pending ack ----------
  {
    const r1 = await runConsumer(cn, mock.port, { faultAck: "transport" }); // leaves a pending ack (server acks=0)
    const genAfter1 = replicaGen(cn);
    // run2's OWN recovery also fails (transport) -> it must NOT install a new snapshot over the pending
    const r2 = await runConsumer(cn, mock.port, { faultAck: "transport" });
    const genAfter2 = replicaGen(cn);
    const s = mock.stats();
    const okD = r1.result.outcome === "INSTALLED_UNACKNOWLEDGED" && r2.result.outcome === "INSTALLED_UNACKNOWLEDGED"
      && r2.result.unresolvedPending === true && r2.exit !== 0 && pendingRows(cn) === 1 && genAfter1 === genAfter2;
    ok("D no-install-over-unresolved-pending: a failed recovery refuses to install a new snapshot over the pending ack",
      okD,
      `run2 -> ${r2.result.outcome} unresolvedPending=${r2.result.unresolvedPending} exit=${r2.exit}; replica generation unchanged (${genAfter1} -> ${genAfter2}); server acks=${s.recordedCount}; pending still present`);
  }
  reset(); mock = await restart(mock, fixture);

  // ---------- E: reused key + different body -> 409 (the property recovery relies on) ----------
  {
    const key = randomUUID();
    // Direct fetch from THIS process (not a spawned child) so the in-process mock server can answer.
    const post = async (body) => (await fetch(`http://127.0.0.1:${mock.port}/api/v1/delivery/snapshots/${SNAP}/ack`, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(body) })).status;
    const first = await post({ outcome: "INSTALLED" });
    const sameBody = await post({ outcome: "INSTALLED" });
    const diffBody = await post({ outcome: "FAILED", errorCode: "X" });
    ok("E reused-key-different-body -> 409 (same key + same body converges 202)",
      first === 202 && sameBody === 202 && diffBody === 409,
      `same key: same body -> ${first}/${sameBody} (converge 202), different body -> ${diffBody} (409 conflict)`);
  }

  // ---------- F: a non-202 ack (422 / 500) is never masked as INSTALLED; durable pending kept ----------
  {
    let allOk = true; const detail = [];
    for (const code of ["422", "500"]) {
      reset(); mock = await restart(mock, fixture);
      const r = await runConsumer(cn, mock.port, { faultAck: code });
      const s = mock.stats();
      const good = r.result.outcome === "INSTALLED_UNACKNOWLEDGED" && r.exit !== 0 && s.recordedCount === 0 && pendingRows(cn) === 1;
      allOk = allOk && good;
      detail.push(`ack ${code} -> ${r.result.outcome} (exit ${r.exit}, server acks=${s.recordedCount}, pending=${pendingRows(cn)})`);
    }
    ok("F ack 422/500 not masked as INSTALLED: INSTALLED_UNACKNOWLEDGED (exit non-zero), durable pending kept",
      allOk, detail.join("; "));
  }
} catch (e) {
  process.stdout.write(`\nFATAL: ${e.stack ?? e.message}\n`);
  checks.push({ name: "fatal", pass: false });
} finally {
  if (mock?.server) mock.server.close();
  if (cn) sh(["docker", "rm", "-f", cn]);
}

async function restart(prev, fixture) { if (prev?.server) prev.server.close(); return startMockServer(fixture); }

const passed = checks.filter((c) => c.pass).length;
process.stdout.write(`\n${passed}/${checks.length} durable ACK-recovery checks passed (each retry a fresh consumer PROCESS)\n`);
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
