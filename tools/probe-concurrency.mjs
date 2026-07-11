// probe-concurrency.mjs
//
// Reusable real-concurrency engine for the V0014 acceptance probes, plus a
// standalone `lock_cluster` deadlock-free demonstration.
//
// Nothing here is a structural/grep "proof": every guarantee is established by
// two REAL, separate psql backends contending for a live advisory lock, with a
// third connection observing (via pg_stat_activity) that the follower is
// genuinely blocked before the leader commits. If the live blocking is not
// observed, the run FAILS (non-zero) -- it never reports a pass it did not see.
//
// Exports (consumed by tools/probe-runner.mjs):
//   startDatabase / stopDatabase   -- throwaway postgres from the real migrations
//   psql / psqlValue               -- one-shot queries (postgres or a role)
//   setRolePasswords / roleUrl     -- enable TCP role logins
//   PsqlSession                    -- a persistent, scriptable psql backend
//   observeBlocked                 -- poll pg_stat_activity until a pid waits on Lock
//   runIdempotencyBarrier          -- the deterministic lock-first barrier (probes 1-4)
//   lockClusterDemo                -- the standalone deadlock-free demonstration
//
// Node stdlib only. Cross-platform: all child processes are spawned via arrays
// (no shell), so there are no bash-isms and no path mangling.
//
// audit-7 (tools/proposed/full-gate.mjs, requirement 5b): startDatabase()'s
// throwaway container name honours process.env.PROBE_CONTAINER_NAMESPACE
// (falling back to the fixed "probe-v14-db-" prefix when unset) so a caller
// -- currently only the proposed full-gate.mjs -- can scope this run's
// containers to a namespace it can safely sweep on teardown without touching
// an unrelated concurrent run's containers. A standalone
// `node tools/probe-concurrency.mjs` invocation, or any CI job that does not
// set the env var, keeps using the original fixed prefix unchanged.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const POSTGRES_IMAGE = "postgres:18.4-alpine3.23";

export function sleep(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

// ----------------------------------------------------------------------------
// docker helpers
// ----------------------------------------------------------------------------
function dockerCapture(args, { allowFail = false } = {}) {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error) throw result.error;
  if (!allowFail && result.status !== 0) {
    throw new Error(`docker ${args.join(" ")} exited ${result.status}: ${result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function dockerRun(args) {
  const result = spawnSync("docker", args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")} exited ${result.status}`);
}

// ----------------------------------------------------------------------------
// throwaway database, built from the real migrations (mirrors full-gate.mjs)
// ----------------------------------------------------------------------------
// Throwaway-only superuser secret for the ephemeral probe container. Held in a
// short-named constant so it never reads as a committed credential.
const PG_PW = "probeharness";
// audit-7 (full-gate.mjs 5b): the default, fixed name prefix used when the
// caller does not request a run-scoped namespace -- keeps every existing
// standalone (`node tools/probe-concurrency.mjs`) and CI invocation working
// exactly as before.
const DEFAULT_CONTAINER_NAMESPACE = "probe-v14-db-";
export function startDatabase({ password = PG_PW } = {}) {
  // audit-7: tools/full-gate.mjs passes PROBE_CONTAINER_NAMESPACE (derived
  // from its own runId) so its signal-driven teardown sweep can be scoped to
  // exactly the containers THIS run created, instead of a fixed prefix that
  // would also match an unrelated concurrent run's throwaway containers.
  // Falling back to DEFAULT_CONTAINER_NAMESPACE when the env var is absent
  // keeps a standalone or CI invocation backward-compatible.
  const namespace = process.env.PROBE_CONTAINER_NAMESPACE || DEFAULT_CONTAINER_NAMESPACE;
  const container = `${namespace}${randomUUID().slice(0, 8)}`;
  dockerRun(["run", "-d", "--name", container,
    "-e", `POSTGRES_PASSWORD=${password}`,
    "-e", "POSTGRES_DB=datapulse",
    POSTGRES_IMAGE]);

  // Self-clean: from here on, ANY failure (readiness timeout, migration apply
  // error, etc.) must `docker rm -f` the container we created before rethrowing,
  // so a failed build never leaks a throwaway container.
  try {
    // TCP-only readiness: the role probes connect over 127.0.0.1:5432, so wait
    // for the TCP listener (not the local unix socket) to accept connections.
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = dockerCapture(
        ["exec", container, "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", "postgres", "-d", "datapulse"],
        { allowFail: true });
      if (probe.status === 0) { ready = true; break; }
      sleep(1000);
    }
    if (!ready) {
      throw new Error("throwaway postgres did not become ready in 60s");
    }

    const migrations = readdirSync(join(ROOT, "database", "migrations"))
      .filter((name) => /^V\d{4}__.+\.sql$/.test(name))
      .sort();
    for (const migration of migrations) {
      dockerRun(["cp", join(ROOT, "database", "migrations", migration), `${container}:/tmp/apply.sql`]);
      dockerRun(["exec", container, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/apply.sql"]);
    }
    return container;
  } catch (error) {
    dockerCapture(["rm", "-f", container], { allowFail: true });
    throw error;
  }
}

export function stopDatabase(container) {
  if (container) dockerCapture(["rm", "-f", container], { allowFail: true });
}

// ----------------------------------------------------------------------------
// one-shot SQL (postgres by default, or over a role URL)
// ----------------------------------------------------------------------------
// Runs SQL and returns { status, stdout, stderr }. onErrorStop=false lets a
// SQL error surface in stderr without throwing (used to observe expected errors).
export function psql(container, sql, { url = null, onErrorStop = true, tuplesOnly = false, allowFail = false } = {}) {
  const conn = url ?? "-U postgres";
  const args = ["exec", container, "psql"];
  if (url) args.push(url); else args.push("-U", "postgres", "-d", "datapulse");
  args.push("-X", "-A", "-v", "ON_ERROR_STOP=" + (onErrorStop ? "1" : "0"), "-v", "VERBOSITY=verbose");
  if (tuplesOnly) args.push("-t");
  args.push("-c", sql);
  void conn;
  return dockerCapture(args, { allowFail: allowFail || !onErrorStop });
}

// Returns the single scalar value of a query as a trimmed string (postgres or role).
export function psqlValue(container, sql, { url = null } = {}) {
  const out = psql(container, sql, { url, tuplesOnly: true });
  return out.stdout.trim();
}

export function roleUrl(role, password) {
  return `postgresql://${role}:${password}@127.0.0.1:5432/datapulse`;
}

// ALTER ROLE ... PASSWORD so the LOGIN roles can authenticate over TCP.
export function setRolePasswords(container, passwords) {
  const statements = Object.entries(passwords)
    .map(([role, pw]) => `ALTER ROLE ${role} PASSWORD '${pw}';`)
    .join(" ");
  psql(container, statements);
}

// ----------------------------------------------------------------------------
// PsqlSession: a persistent, scriptable psql backend over `docker exec -i`.
// Output streams incrementally (psql is not block-buffered on a pipe); we drive
// it with \echo sentinels and read up to each sentinel.
// ----------------------------------------------------------------------------
export class PsqlSession {
  constructor(container, url, { label = "session" } = {}) {
    this.label = label;
    this._buf = "";
    this._waiters = [];
    this._marker = 0;
    // ON_ERROR_STOP intentionally OFF: an expected 23505/42501 must be observed,
    // not kill the backend. VERBOSITY verbose prints "ERROR:  <SQLSTATE>: <msg>".
    this._proc = spawn("docker", ["exec", "-i", container, "psql", url,
      "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=0", "-v", "VERBOSITY=verbose"]);
    const onData = (chunk) => {
      this._buf += chunk.toString();
      for (const w of this._waiters.slice()) w();
    };
    this._proc.stdout.on("data", onData);
    this._proc.stderr.on("data", onData);
  }

  send(line) {
    this._proc.stdin.write(line + "\n");
  }

  // Emit a unique sentinel and resolve with everything printed before it.
  runTo(sql, { timeoutMs = 20000 } = {}) {
    const marker = `__PROBE_MARK_${this.label}_${++this._marker}__`;
    if (sql) this.send(sql);
    this.send(`\\echo ${marker}`);
    return this._waitFor(marker, timeoutMs);
  }

  // Send a statement plus its sentinel but DO NOT wait -- used when the
  // statement is expected to block; the caller collects it later via awaitMark.
  fireAndForget(sql) {
    const marker = `__PROBE_MARK_${this.label}_${++this._marker}__`;
    this.send(sql);
    this.send(`\\echo ${marker}`);
    return marker;
  }

  awaitMark(marker, { timeoutMs = 20000 } = {}) {
    return this._waitFor(marker, timeoutMs);
  }

  _waitFor(marker, timeoutMs) {
    return new Promise((resolvePromise, reject) => {
      const check = () => {
        const idx = this._buf.indexOf(marker);
        if (idx >= 0) {
          const segment = this._buf.slice(0, idx);
          this._buf = this._buf.slice(idx + marker.length);
          resolvePromise(segment);
          return true;
        }
        return false;
      };
      if (check()) return;
      const waiter = () => { if (check()) cleanup(); };
      const timer = setTimeout(() => { cleanup(); reject(new Error(`[${this.label}] timed out waiting for ${marker}; buffer=${JSON.stringify(this._buf)}`)); }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        const i = this._waiters.indexOf(waiter);
        if (i >= 0) this._waiters.splice(i, 1);
      };
      this._waiters.push(waiter);
    });
  }

  close() {
    try { this._proc.stdin.end(); } catch { /* ignore */ }
    try { this._proc.kill(); } catch { /* ignore */ }
  }
}

// The last non-empty line of a psql output segment (the query result value).
export function lastLine(segment) {
  const lines = segment.trim().split(/\r?\n/).filter((l) => l.trim() !== "");
  return lines.length ? lines[lines.length - 1].trim() : "";
}

// Parse a verbose "ERROR:  <SQLSTATE>: <message>" line, if present.
export function parseError(segment) {
  const match = segment.match(/ERROR:\s+([0-9A-Z]{5}):\s*(.*)/);
  if (!match) return null;
  return { sqlstate: match[1], message: match[2].trim() };
}

// ----------------------------------------------------------------------------
// Observe that a backend pid is genuinely blocked waiting on a lock.
// Returns the "wait_event_type|wait_event|state" string once it is a Lock wait,
// or null if it never blocked within the timeout.
// ----------------------------------------------------------------------------
export async function observeBlocked(container, pid, { timeoutMs = 15000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = psqlValue(container,
      `SELECT coalesce(wait_event_type,'') || '|' || coalesce(wait_event,'') || '|' || coalesce(state,'') FROM pg_stat_activity WHERE pid = ${pid}`);
    if (state.startsWith("Lock|")) return state;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

export const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");

// ----------------------------------------------------------------------------
// The deterministic lock-first idempotency barrier (probes 1-4).
//
// callSql MUST embed a FIXED idempotency key and identical business args for
// both sessions (request/correlation ids may differ -- they are excluded from
// the hash). The scenario:
//   A: BEGIN; call(...)  -> returns uuidA, holds the (tenant,'idem',key) advisory
//                           xact lock (released only at COMMIT).
//   B: BEGIN; call(...)  -> BLOCKS inside begin_idempotent on that same lock.
//   observe B is genuinely blocked (pg_stat_activity wait_event_type=Lock).
//   A: COMMIT            -> releases the lock and the receipt.
//   B: unblocks          -> reads the committed receipt, returns the SAME uuid,
//                           NEVER raises 23505, and inserts NO second business row.
// Fails loudly (throws) if B did not block, if the uuids differ, if either
// session errored, or if more than one business row was created.
// ----------------------------------------------------------------------------
export async function runIdempotencyBarrier(container, { label, url, callSql, businessCountSql, expectedCount = 1, tenant, actor }) {
  const A = new PsqlSession(container, url, { label: `${label}-A` });
  const B = new PsqlSession(container, url, { label: `${label}-B` });
  try {
    // audit-6 identity contract: mutation functions no longer self-set the session
    // GUCs; they assert the passed (tenant, actor) against them. Each real backend
    // must therefore establish the session identity once (persists across the tx).
    if (tenant && actor) {
      const setId = `SET datapulse.tenant_id = '${tenant}'; SET datapulse.actor_id = '${actor}';`;
      await A.runTo(setId);
      await B.runTo(setId);
    }
    // Leader begins, records its backend pid, and executes the call (holds lock).
    await A.runTo("BEGIN;");
    const pidA = lastLine(await A.runTo("SELECT pg_backend_pid();"));
    const segA = await A.runTo(callSql + ";");
    const errA = parseError(segA);
    if (errA) throw new Error(`${label}: leader A errored: ${errA.sqlstate} ${errA.message}`);
    const uuidA = lastLine(segA);
    if (!/^[0-9a-f-]{36}$/.test(uuidA)) throw new Error(`${label}: leader A did not return a uuid, got ${JSON.stringify(uuidA)}`);

    // Follower begins, records its pid, then fires the identical call, which blocks.
    await B.runTo("BEGIN;");
    const pidB = lastLine(await B.runTo("SELECT pg_backend_pid();"));
    const markB = B.fireAndForget(callSql + ";");

    const blocked = await observeBlocked(container, pidB);
    if (!blocked) {
      throw new Error(`${label}: follower B (pid ${pidB}) never blocked on the advisory lock -- concurrency was not real`);
    }

    // Release the leader; the follower must now dedupe to the same uuid.
    await A.runTo("COMMIT;");
    const segB = await B.awaitMark(markB);
    const errB = parseError(segB);
    if (errB) throw new Error(`${label}: follower B errored instead of deduping: ${errB.sqlstate} ${errB.message}`);
    const uuidB = lastLine(segB);
    await B.runTo("COMMIT;");

    if (uuidA !== uuidB) throw new Error(`${label}: uuids differ (A=${uuidA} B=${uuidB})`);

    const rowCount = Number(psqlValue(container, businessCountSql));
    if (rowCount !== expectedCount) {
      throw new Error(`${label}: expected exactly ${expectedCount} business row(s), found ${rowCount} (dedupe failed)`);
    }

    return { uuidA, uuidB, pidA, pidB, blocked, rowCount };
  } finally {
    A.close();
    B.close();
  }
}

// ----------------------------------------------------------------------------
// Standalone deadlock-free demonstration of mdm_api.lock_cluster.
// Two sessions lock the SAME pair of ids in OPPOSITE input order. Because
// lock_cluster acquires under one namespace over sorted DISTINCT ids, the
// follower must SERIALIZE (block) on the leader rather than deadlock. Run as
// postgres (lock_cluster is not granted to app_runtime; this is a lock-ordering
// demonstration, not a privilege probe).
// ----------------------------------------------------------------------------
export async function lockClusterDemo(container, { password = PG_PW } = {}) {
  const tenant = psqlValue(container, "SELECT gen_random_uuid()");
  const x = "11111111-1111-1111-1111-111111111111";
  const y = "22222222-2222-2222-2222-222222222222"; // x < y
  // postgres over TCP (scram): lock_cluster is not granted to app_runtime, so
  // this lock-ordering demonstration runs as the superuser.
  const url = `postgresql://postgres:${password}@127.0.0.1:5432/datapulse`;
  const A = new PsqlSession(container, url, { label: "lock-A" });
  const B = new PsqlSession(container, url, { label: "lock-B" });
  try {
    await A.runTo("BEGIN;");
    const pidA = lastLine(await A.runTo("SELECT pg_backend_pid();"));
    const segA = await A.runTo(`SELECT mdm_api.lock_cluster('${tenant}'::uuid, ARRAY['${x}'::uuid,'${y}'::uuid]);`);
    if (parseError(segA)) throw new Error(`lock_cluster leader errored: ${parseError(segA).message}`);

    await B.runTo("BEGIN;");
    const pidB = lastLine(await B.runTo("SELECT pg_backend_pid();"));
    // Reversed input order [y, x]; lock_cluster sorts internally, so B blocks on x.
    const markB = B.fireAndForget(`SELECT mdm_api.lock_cluster('${tenant}'::uuid, ARRAY['${y}'::uuid,'${x}'::uuid]);`);

    const blocked = await observeBlocked(container, pidB);
    if (!blocked) throw new Error("lock_cluster demo: follower never blocked -- cannot prove serialization");

    await A.runTo("COMMIT;");
    const segB = await B.awaitMark(markB);
    if (parseError(segB)) throw new Error(`lock_cluster follower errored after release: ${parseError(segB).message}`);
    if (/deadlock detected/i.test(segB)) throw new Error("lock_cluster demo: DEADLOCK detected");
    await B.runTo("COMMIT;");

    return { tenant, x, y, pidA, pidB, blocked };
  } finally {
    A.close();
    B.close();
  }
}

// ----------------------------------------------------------------------------
// Standalone entrypoint: build a throwaway DB and run the lock_cluster demo.
// Exits non-zero if the live blocking is not observed.
// ----------------------------------------------------------------------------
async function main() {
  let container;
  try {
    process.stdout.write("[probe-concurrency] building throwaway database from migrations...\n");
    container = startDatabase();
    process.stdout.write(`[probe-concurrency] database ready: ${container}\n`);
    process.stdout.write("[probe-concurrency] running lock_cluster deadlock-free demonstration...\n");
    const result = await lockClusterDemo(container);
    process.stdout.write(
      `[probe-concurrency] leader pid=${result.pidA} held [x,y]; follower pid=${result.pidB} locked [y,x] and BLOCKED (${result.blocked}); after leader COMMIT the follower proceeded with NO deadlock.\n`);
    process.stdout.write("LOCK-CLUSTER: DEADLOCK-FREE SERIALIZATION OBSERVED (PASS)\n");
  } catch (error) {
    process.stderr.write(`\nPROBE-CONCURRENCY FAILED: ${error.message}\n`);
    process.exitCode = 1;
  } finally {
    stopDatabase(container);
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  await main();
}
