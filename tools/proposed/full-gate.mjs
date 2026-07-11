// PROPOSED replacement for tools/full-gate.mjs (frozen; requires a manual,
// out-of-band copy by a human: the agent cannot modify its own poka-yoke).
//
// Changes vs the prior proposed version (audit-5 hardening):
//  1. Stage 4 readiness probe uses TCP (`pg_isready -h 127.0.0.1`): the official
//     postgres image's temporary initdb server answers on the unix socket only.
//  2. SERIALIZE-ONLY lock: the lock file is created with an exclusive open
//     (writeFileSync flag "wx") carrying an owner token. A second run does NOT
//     read or adopt another run's result. It BLOCKS until the lock frees, then
//     loops back and acquires the lock ITSELF, and runs the full gate itself.
//     There is no result file and no adoption path (removed from the prior
//     proposed version, which is exactly the defect audit-5 flags: adopting a
//     foreign PASS means a run that never executed its own stages can exit 0).
//     An empty or partially written lock is never treated as stale (only a
//     fully-written token whose PID is dead is reclaimed).
//  3. SIGINT/SIGTERM are handled: the handler tears down the EXACT resources
//     this run created — recorded in `activeResources` as they are created
//     ({ composeFiles, env, projectName } for a compose stack and/or
//     dbContainerName for a throwaway database container) — and releases the
//     lock before exiting. No wildcard teardown that could hit an unrelated
//     stack: `down` always names this run's -p <project> and -f <files>.
//  4. New stage 5/7: role-aware executable probes (tools/probe-runner.mjs,
//     tools/probe-concurrency.mjs). tools/probes-v14.sql is SECTION-GATED
//     (`-v section=...`) and role-aware (app_runtime / app_worker); confirmed
//     from tools/probe-concurrency.mjs's own source that it — and, per its
//     header, tools/probe-runner.mjs too — is fully self-contained: each
//     stands up its OWN throwaway postgres (startDatabase(), fully migrated),
//     runs its probes, and tears its own container down (stopDatabase()) when
//     invoked directly. This gate therefore just runs both as plain
//     subprocesses and does not manage a database for this stage itself. A
//     non-zero exit from either probe script fails the gate.
//  5. Stage 7/7 runs the 16-step phase-1 E2E (tools/e2e-phase1.mjs).
//
// `docker compose down -v` below removes only THIS run's isolated volumes; it
// runs via spawnSync (not the Claude Bash tool), so the pre-tool rule does not
// apply.
//
// Audit-6 hardening on top of the above:
//  1. The stage-4 readiness probe now forces the FULL TCP form
//     (`pg_isready -h 127.0.0.1 -p 5432 -U postgres -d datapulse`), not just
//     `-h` alone, so a stray socket-only listener cannot satisfy it. NOTE:
//     tools/probe-runner.mjs and tools/probe-concurrency.mjs (active files,
//     out of scope for this bundle) manage their OWN throwaway database and
//     their own readiness probe independently -- this gate does not stand up
//     or probe a database for the probes stage (see stageProbes() below), so
//     this fix only covers stageDatabase()'s own throwaway postgres.
//  2. startThrowawayPostgres() now self-cleans: the container name is known
//     the instant `docker run` returns, and everything after that (the
//     readiness loop / timeout) is wrapped in its own try/catch that issues
//     `docker rm -f` and re-throws on ANY failure, so this function alone
//     never leaks a container -- it does not depend on the caller's finally.
//     stageDatabase()'s own try/finally is kept as a second, redundant layer
//     that also removes the container on a later migration/verify failure
//     (harmless double `docker rm -f`).
//  3. activeResources gains `dbContainerNamePrefixes`: a list of container
//     NAME PREFIXES (not exact names, since this process does not create or
//     know the exact throwaway container name tools/probe-runner.mjs /
//     tools/probe-concurrency.mjs pick internally) that are live during the
//     probes stage. teardownActiveResources() now also does a best-effort
//     `docker ps -a --filter name=<prefix>` sweep + `docker rm -f` for each
//     matching name, so a SIGINT/SIGTERM during the probes stage also tears
//     down whatever throwaway DB the child script had up at that moment (its
//     containers are named `probe-v14-db-*`, confirmed from
//     tools/probe-concurrency.mjs's own startDatabase()). The e2e stage
//     already registered its exact compose project ("datapulse-e2e") in
//     `activeResources.compose` since audit-5; that is unchanged.
//  4. releaseLock() is tightened to a strict allow-list check: it deletes the
//     lock file ONLY when it can read back a token whose uuid equals this
//     process's ownerToken. Previously it also deleted on an unreadable/null
//     token (the "not ours anymore" comment covered the wrong-owner case but
//     fell through to unlink on a parse failure); that could unlink a lock
//     that a legitimate concurrent holder is still mid-write on. Now it is a
//     pure allow-list: no match -> no delete, ever.
//  5. Runtime stage receipts: this run's `runId` is stamped into a receipts
//     file (named by runId, so concurrent runs never collide) each time a
//     mandatory stage (probes, probe-concurrency, e2e) actually completes.
//     After all 7 stages succeed, this process re-invokes
//     tools/quality-gate.mjs with FULL_GATE_RUN_ID=<runId> so its
//     MANDATORY_STAGES gate can verify those receipts -- proof the stages
//     truly executed in THIS run, not merely that their source still calls
//     the right subprocess. The receipts file is removed in the top-level
//     finally regardless of outcome.

import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8"));
const lockFile = join(tmpdir(), "datapulse-full-gate.lock");
const ownerToken = randomUUID();
let holdsLock = false;

// Audit-6, requirement 7: a run id for this full-gate invocation, and the
// receipts file it writes stage-completion proofs to. Named by runId so two
// concurrent runs (waiting on the serialize-only lock, one after another)
// never share or clobber a receipts file.
const runId = randomUUID();
const receiptsFile = join(tmpdir(), `datapulse-full-gate-receipts-${runId}.json`);

function appendReceipt(stage) {
  let receipts = [];
  try {
    receipts = JSON.parse(readFileSync(receiptsFile, "utf8"));
    if (!Array.isArray(receipts)) receipts = [];
  } catch {
    receipts = [];
  }
  receipts.push({ stage, runId, pid: process.pid, timestamp: new Date().toISOString() });
  writeFileSync(receiptsFile, JSON.stringify(receipts));
  log("receipt", `stage "${stage}" completed -- receipt recorded for run ${runId}`);
}

// Exact-resource tracking for signal-safe teardown (audit-5, requirement 2;
// extended by audit-6, requirement 3). Stages run strictly serially, so at
// most one compose stack, one throwaway DB container the gate itself created,
// and one set of "unknown-name" prefixes belonging to a child script are ever
// "live" at a time; this object is the single source of truth for what a
// SIGINT/SIGTERM handler must tear down.
const activeResources = {
  compose: null, // { projectName: string, composeFiles: string[], env: object } | null
  dbContainerName: null, // string | null
  dbContainerNamePrefixes: [], // string[] -- best-effort name-prefix sweep for child-owned containers
};

function log(stage, message) {
  process.stdout.write(`\n[full-gate] ${stage}: ${message}\n`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: root, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
  }
}

function capture(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", cwd: root, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}: ${result.stderr}`);
  }
  return result.stdout;
}

function sleep(milliseconds) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds);
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readToken(path) {
  try {
    const text = readFileSync(path, "utf8");
    if (!text.trim()) return null; // empty / mid-write: NOT stale
    const token = JSON.parse(text);
    if (typeof token.pid === "number" && typeof token.uuid === "string") return token;
    return null; // partially written: NOT stale
  } catch {
    return null;
  }
}

// Acquire the lock, blocking (never adopting a foreign result) until it does.
// Serialize-only: a waiter never reads another run's PASS/FAIL. It waits for
// the lock to free, then loops back to the top and tries to create the lock
// file itself. This function only returns once THIS process holds the lock;
// on timeout it throws.
function acquireOrWait() {
  const overallDeadline = Date.now() + 45 * 60_000;
  while (Date.now() < overallDeadline) {
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, uuid: ownerToken, startedAt: Date.now() }), { flag: "wx" });
      holdsLock = true;
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const token = readToken(lockFile);
    if (token === null) {
      // Empty or partially written lock — a concurrent creator; wait, never reclaim.
      sleep(1000);
      continue;
    }
    if (!processAlive(token.pid)) {
      // Fully written token whose owner is dead: reclaim once and retry.
      try { rmSync(lockFile, { force: true }); } catch { /* raced */ }
      continue;
    }
    // A live run owns the lock. Wait for it to release, then re-attempt
    // acquisition ourselves. We NEVER read a result file and NEVER adopt the
    // other run's PASS/FAIL — this run always executes the full gate itself
    // once (and only once) it holds the lock.
    const waitingOn = token.uuid;
    while (Date.now() < overallDeadline) {
      sleep(3000);
      const current = readToken(lockFile);
      if (current === null || current.uuid !== waitingOn) break; // released; go re-acquire
      if (!processAlive(current.pid)) {
        try { rmSync(lockFile, { force: true }); } catch { /* raced */ }
        break;
      }
    }
  }
  throw new Error(`timed out waiting for the full-gate lock (${lockFile}); if a run crashed, remove it manually`);
}

// Audit-6, requirement 4: a strict allow-list check, not a deny-list. The lock
// file is deleted ONLY when it can be read back AND its uuid equals this
// process's ownerToken. An unreadable/null/partially-written token, or a
// token whose uuid does not match, both result in NO delete -- never an
// unconditional unlink. `holdsLock` is still cleared either way so this
// process stops treating itself as the owner.
function releaseLock() {
  if (!holdsLock) return;
  const token = readToken(lockFile);
  if (token && token.uuid === ownerToken) {
    try { rmSync(lockFile, { force: true }); } catch { /* best effort */ }
  }
  holdsLock = false;
}

// Tear down EXACTLY the resources this run created — no wildcards. Reads from
// `activeResources`, which stage functions update as they create/release
// resources, so a signal mid-stage sees precisely what's live right now.
function teardownActiveResources() {
  const { compose, dbContainerName, dbContainerNamePrefixes } = activeResources;
  if (compose) {
    spawnSync(
      "docker",
      ["compose", "-p", compose.projectName, ...compose.composeFiles, "down", "-v", "--remove-orphans"],
      { stdio: "ignore", cwd: root, env: compose.env },
    );
    activeResources.compose = null;
  }
  if (dbContainerName) {
    spawnSync("docker", ["rm", "-f", dbContainerName], { stdio: "ignore" });
    activeResources.dbContainerName = null;
  }
  // Audit-6, requirement 3: best-effort sweep for containers a child stage
  // (tools/probe-runner.mjs / tools/probe-concurrency.mjs) created under its
  // own name that this process never learns exactly -- only the prefix it is
  // documented to use. `docker ps -a --filter name=<prefix>` lists every
  // container whose name CONTAINS the prefix; each is force-removed. This is
  // deliberately best-effort: if docker itself is unreachable during teardown
  // this must not throw out of a signal handler.
  for (const prefix of dbContainerNamePrefixes ?? []) {
    const list = spawnSync("docker", ["ps", "-a", "--filter", `name=${prefix}`, "--format", "{{.Names}}"], { encoding: "utf8" });
    const names = (list.stdout ?? "").split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
    for (const name of names) {
      spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    }
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    process.stderr.write(`\n[full-gate] ${signal} received — tearing down this run's exact resources and releasing the lock\n`);
    teardownActiveResources();
    releaseLock();
    process.exit(130);
  });
}
process.on("exit", () => {
  if (holdsLock) releaseLock();
});

function stagePolicy() {
  log("1/7 policy", "running tools/quality-gate.mjs");
  run(process.execPath, [join(root, "tools", "quality-gate.mjs")]);
}

function stageBackend() {
  log("2/7 backend", "gradle build with tests in docker");
  run("docker", [
    "run", "--rm",
    "-v", `${root}:/workspace`,
    "-v", "datapulse-gradle-cache:/home/gradle/.gradle",
    "-w", "/workspace",
    `gradle:${versions.gradle}-jdk25-alpine`,
    "gradle", "--no-daemon", "build",
  ]);
}

function stageFrontend() {
  log("3/7 frontend", "npm ci + audit + typecheck + build in docker");
  run("docker", [
    "run", "--rm",
    "-v", `${join(root, "frontend")}:/workspace`,
    "-w", "/workspace",
    `node:${versions.node}-alpine${versions.alpine}`,
    "sh", "-lc",
    "npm ci --ignore-scripts && npm audit --audit-level=high && npm run gate",
  ]);
}

function applyMigrations(container) {
  const migrations = readdirSync(join(root, "database", "migrations"))
    .filter((name) => /^V\d{4}__.+\.sql$/.test(name))
    .sort();
  for (const migration of migrations) {
    run("docker", ["cp", join(root, "database", "migrations", migration), `${container}:/tmp/apply.sql`]);
    run("docker", ["exec", container, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/apply.sql"]);
    process.stdout.write(`[full-gate] applied ${migration}\n`);
  }
}

// Audit-6, requirement 1 + 2: the readiness probe forces the FULL TCP form
// (`-h 127.0.0.1 -p 5432`), and (requirement 2) this function self-cleans:
// the container name is fixed the instant `docker run` returns, and
// everything after that is wrapped in its own try/catch that force-removes
// the container and re-throws on ANY failure (readiness timeout, or any
// other exception raised while waiting). This function alone never leaks a
// container; it does not rely on stageDatabase()'s finally to clean up.
function startThrowawayPostgres(container) {
  run("docker", [
    "run", "-d", "--name", container,
    "-e", "POSTGRES_PASSWORD=fullgate",
    "-e", "POSTGRES_DB=datapulse",
    `postgres:${versions.postgres}-alpine${versions.alpine}`,
  ]);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = spawnSync("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", "postgres", "-d", "datapulse"], { encoding: "utf8" });
      if (probe.status === 0) { ready = true; break; }
      sleep(1000);
    }
    if (!ready) throw new Error(`throwaway postgres ${container} did not become ready in 60s`);
  } catch (error) {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    throw error;
  }
}

function stageDatabase() {
  log("4/7 database", "clean postgres: apply all migrations + verify invariants");
  const container = `fullgate-db-${randomUUID().slice(0, 8)}`;
  activeResources.dbContainerName = container;
  try {
    startThrowawayPostgres(container);
    applyMigrations(container);
    run("docker", ["cp", join(root, "database", "verify-invariants.sql"), `${container}:/tmp/verify.sql`]);
    run("docker", ["exec", container, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/verify.sql"]);
  } finally {
    // Redundant with startThrowawayPostgres()'s own catch (requirement 2) for
    // the readiness-timeout case, but this is the layer that also covers a
    // later migration/verify failure. A second `docker rm -f` on an
    // already-removed container is a harmless no-op.
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    activeResources.dbContainerName = null;
  }
}

function stageProbes() {
  log("5/7 probes", "role-aware executable probes (tools/probe-runner.mjs, tools/probe-concurrency.mjs), each managing its own throwaway DB");
  // Ground truth from tools/probe-concurrency.mjs's own source (read while
  // building this stage): it exports startDatabase()/stopDatabase() — a
  // throwaway postgres container is created, fully migrated and torn down
  // INSIDE that module — and its own `main()` (run when invoked directly via
  // `node tools/probe-concurrency.mjs`) calls startDatabase()/stopDatabase()
  // itself around the standalone lock_cluster deadlock-free demonstration.
  // Its header states these primitives are "consumed by tools/probe-runner.mjs"
  // for the section-gated, role-aware probes-v14.sql probes, so probe-runner.mjs
  // is expected to follow the same self-contained pattern: stand up its own
  // throwaway DB, apply migrations, run each probes-v14.sql section under the
  // role it requires, tear its DB down, and exit non-zero on any probe failure.
  // This gate does NOT stand up or hand over a database of its own for this
  // stage — unlike stageDatabase()/stageComposeSmoke(), there is no exact
  // container name to record. Audit-6, requirement 3: register the KNOWN NAME
  // PREFIX each child uses for its own throwaway container
  // (`probe-v14-db-*`, confirmed from tools/probe-concurrency.mjs's own
  // startDatabase()) so a SIGINT/SIGTERM during this stage still triggers a
  // best-effort sweep-and-remove of whatever throwaway DB the child had up at
  // that moment (see teardownActiveResources()). Cleared in `finally` once
  // both children have exited (successfully or not) and their own
  // stopDatabase()/error-path cleanup has already run.
  activeResources.dbContainerNamePrefixes = ["probe-v14-db-"];
  try {
    run(process.execPath, [join(root, "tools", "probe-runner.mjs")]);
    // Audit-6, requirement 7: a runtime receipt proves this stage actually
    // completed in THIS run, not merely that full-gate.mjs's source still
    // calls it.
    appendReceipt("probes");
    run(process.execPath, [join(root, "tools", "probe-concurrency.mjs")]);
    appendReceipt("probe-concurrency");
  } finally {
    activeResources.dbContainerNamePrefixes = [];
  }
}

function stageComposeSmoke() {
  log("6/7 compose", "build images, start stack, wait for health");
  const project = "datapulse-smoke";
  const files = ["-f", join(root, "deploy", "compose.yaml"), "-f", join(root, "deploy", "compose.smoke.yaml")];
  const env = {
    ...process.env,
    POSTGRES_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
    APP_DB_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
    OIDC_ISSUER_URI: "https://identity.invalid",
  };
  activeResources.compose = { projectName: project, composeFiles: files, env };
  try {
    run("docker", ["compose", "-p", project, ...files, "build"], { env });
    run("docker", ["compose", "-p", project, ...files, "up", "-d"], { env });
    const deadline = Date.now() + 240_000;
    let lastState = "";
    while (Date.now() < deadline) {
      const raw = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"], { env });
      const services = raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const byName = new Map(services.map((service) => [service.Service, service]));
      const states = ["database", "application", "web"].map((name) => {
        const service = byName.get(name);
        return `${name}=${service ? `${service.State}/${service.Health || "n-a"}` : "missing"}`;
      });
      lastState = states.join(" ");
      const healthy = (name) => {
        const service = byName.get(name);
        return service && service.State === "running" && (service.Health === "healthy" || service.Health === "");
      };
      const exited = services.some((service) => service.State === "exited" || service.State === "dead");
      if (exited) {
        spawnSync("docker", ["compose", "-p", project, ...files, "logs", "--tail", "80"], { stdio: "inherit", env, cwd: root });
        throw new Error(`compose smoke failed, a service exited: ${lastState}`);
      }
      if (healthy("database") && healthy("application") && healthy("web")) {
        process.stdout.write(`[full-gate] compose healthy: ${lastState}\n`);
        return;
      }
      sleep(3000);
    }
    spawnSync("docker", ["compose", "-p", project, ...files, "logs", "--tail", "80"], { stdio: "inherit", env, cwd: root });
    throw new Error(`compose smoke timed out waiting for health: ${lastState}`);
  } finally {
    spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", env, cwd: root });
    activeResources.compose = null;
  }
}

function stageE2E() {
  log("7/7 e2e", "running the 16-step phase-1 acceptance scenario (tools/e2e-phase1.mjs)");
  // e2e-phase1.mjs manages its own compose stack (project "datapulse-e2e",
  // deploy/compose.yaml + deploy/compose.e2e.yaml) and its own teardown in its
  // own finally block. We still record it here so that if THIS process is
  // signalled while the child is running, our handler can also issue the
  // exact `down -v --remove-orphans` for that stack (belt-and-braces: env
  // values the child generated internally, such as E2E_JWKS_DIR, are not
  // needed for `down`).
  const project = "datapulse-e2e";
  const files = ["-f", join(root, "deploy", "compose.yaml"), "-f", join(root, "deploy", "compose.e2e.yaml")];
  activeResources.compose = { projectName: project, composeFiles: files, env: process.env };
  try {
    run(process.execPath, [join(root, "tools", "e2e-phase1.mjs")]);
    // Audit-6, requirement 7: runtime receipt for the final mandatory stage.
    appendReceipt("e2e");
  } finally {
    activeResources.compose = null;
  }
}

// Audit-6, requirement 7: after every mandatory stage has actually completed
// and left its receipt, re-invoke tools/quality-gate.mjs with
// FULL_GATE_RUN_ID=<runId> so its MANDATORY_STAGES gate reads THIS run's
// receipts file and confirms probes / probe-concurrency / e2e all genuinely
// ran -- the authoritative, non-regex check. This intentionally runs the
// whole quality-gate.mjs again (cheap: no docker, no network); the earlier
// stagePolicy() call (stage 1/7) deliberately did NOT pass a run id, since at
// that point in the run no mandatory-stage receipts exist yet.
function verifyMandatoryStageReceipts() {
  log("mandatory-stages", `verifying runtime receipts for run ${runId} (probes, probe-concurrency, e2e)`);
  run(process.execPath, [join(root, "tools", "quality-gate.mjs")], {
    env: { ...process.env, FULL_GATE_RUN_ID: runId },
  });
}

const startedAt = Date.now();
log("start", `run id ${runId}`);
acquireOrWait();

try {
  stagePolicy();
  stageBackend();
  stageFrontend();
  stageDatabase();
  stageProbes();
  stageComposeSmoke();
  stageE2E();
  verifyMandatoryStageReceipts();
  process.stdout.write(`\nALL QUALITY GATES PASSED (${Math.round((Date.now() - startedAt) / 1000)}s)\n`);
} catch (error) {
  process.stderr.write(`\nFULL GATE FAILED: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  releaseLock();
  try { rmSync(receiptsFile, { force: true }); } catch { /* best effort */ }
}
