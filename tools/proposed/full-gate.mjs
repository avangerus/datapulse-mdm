// PROPOSED replacement for tools/full-gate.mjs (frozen; requires a manual,
// out-of-band copy by a human: the agent cannot modify its own poka-yoke).
//
// Changes vs the active version:
//  1. Stage 4 readiness probe uses TCP (`pg_isready -h 127.0.0.1`): the official
//     postgres image's temporary initdb server answers on the unix socket only.
//  2. Serialisation is atomic at lock creation: the lock FILE is created with an
//     exclusive open (writeFileSync flag "wx") carrying an owner token. A second
//     run does NOT fail immediately — it WAITS for the active run and adopts its
//     PASS/FAIL result. An empty or partially written lock is never treated as
//     stale (only a fully-written token whose PID is dead is reclaimed).
//  3. SIGINT/SIGTERM are handled: the handler tears down any compose stack this
//     run started (smoke + e2e) and releases the lock before exiting.
//  4. Stage 6 runs the 16-step phase-1 E2E (tools/e2e-phase1.mjs).
//
// `docker compose down -v` below removes only this run's isolated volumes; it runs
// via spawnSync (not the Claude Bash tool), so the pre-tool rule does not apply.

import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8"));
const lockFile = join(tmpdir(), "datapulse-full-gate.lock");
const resultFile = join(tmpdir(), "datapulse-full-gate.result");
const ownerToken = randomUUID();
const activeComposeProjects = new Set();
let holdsLock = false;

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

function readResult() {
  try {
    return JSON.parse(readFileSync(resultFile, "utf8"));
  } catch {
    return null;
  }
}

// Try to take the lock; if another run holds it, wait for it and adopt its result.
// Returns "acquired" (this run must execute) or { adopted: "PASS" | "FAIL" }.
function acquireOrWait() {
  const overallDeadline = Date.now() + 45 * 60_000;
  while (Date.now() < overallDeadline) {
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, uuid: ownerToken, startedAt: Date.now() }), { flag: "wx" });
      holdsLock = true;
      return "acquired";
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
    // A live run owns the lock — wait for it and adopt its result.
    const waitingOn = token.uuid;
    while (Date.now() < overallDeadline) {
      sleep(3000);
      const current = readToken(lockFile);
      if (current === null || current.uuid !== waitingOn) {
        // The run we waited on released the lock. Adopt its result if it wrote one.
        const result = readResult();
        if (result && result.uuid === waitingOn && (result.status === "PASS" || result.status === "FAIL")) {
          return { adopted: result.status };
        }
        break; // no matching result (holder likely crashed) — loop to re-acquire
      }
      if (!processAlive(current.pid)) {
        try { rmSync(lockFile, { force: true }); } catch { /* raced */ }
        break;
      }
    }
  }
  throw new Error(`timed out waiting for the full-gate lock (${lockFile}); if a run crashed, remove it manually`);
}

function writeResult(status) {
  try {
    writeFileSync(resultFile, JSON.stringify({ uuid: ownerToken, status, at: Date.now() }));
  } catch { /* best effort */ }
}

function releaseLock() {
  if (!holdsLock) return;
  const token = readToken(lockFile);
  if (token && token.uuid !== ownerToken) return; // not ours anymore
  try { rmSync(lockFile, { force: true }); } catch { /* best effort */ }
  holdsLock = false;
}

function teardownComposeProjects() {
  for (const project of activeComposeProjects) {
    spawnSync("docker", ["compose", "-p", project, "down", "-v", "--remove-orphans"], { stdio: "ignore", cwd: root });
  }
  activeComposeProjects.clear();
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    process.stderr.write(`\n[full-gate] ${signal} received — tearing down compose stacks and releasing the lock\n`);
    teardownComposeProjects();
    releaseLock();
    process.exit(130);
  });
}
process.on("exit", () => {
  if (holdsLock) releaseLock();
});

function stagePolicy() {
  log("1/6 policy", "running tools/quality-gate.mjs");
  run(process.execPath, [join(root, "tools", "quality-gate.mjs")]);
}

function stageBackend() {
  log("2/6 backend", "gradle build with tests in docker");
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
  log("3/6 frontend", "npm ci + audit + typecheck + build in docker");
  run("docker", [
    "run", "--rm",
    "-v", `${join(root, "frontend")}:/workspace`,
    "-w", "/workspace",
    `node:${versions.node}-alpine${versions.alpine}`,
    "sh", "-lc",
    "npm ci --ignore-scripts && npm audit --audit-level=high && npm run gate",
  ]);
}

function stageDatabase() {
  log("4/6 database", "clean postgres: apply all migrations + verify invariants");
  const container = `fullgate-db-${randomUUID().slice(0, 8)}`;
  try {
    run("docker", [
      "run", "-d", "--name", container,
      "-e", "POSTGRES_PASSWORD=fullgate",
      "-e", "POSTGRES_DB=datapulse",
      `postgres:${versions.postgres}-alpine${versions.alpine}`,
    ]);
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = spawnSync("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "datapulse"], { encoding: "utf8" });
      if (probe.status === 0) { ready = true; break; }
      sleep(1000);
    }
    if (!ready) throw new Error("throwaway postgres did not become ready in 60s");
    const migrations = readdirSync(join(root, "database", "migrations"))
      .filter((name) => /^V\d{4}__.+\.sql$/.test(name))
      .sort();
    for (const migration of migrations) {
      run("docker", ["cp", join(root, "database", "migrations", migration), `${container}:/tmp/apply.sql`]);
      run("docker", ["exec", container, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/apply.sql"]);
      process.stdout.write(`[full-gate] applied ${migration}\n`);
    }
    run("docker", ["cp", join(root, "database", "verify-invariants.sql"), `${container}:/tmp/verify.sql`]);
    run("docker", ["exec", container, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/verify.sql"]);
  } finally {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  }
}

function stageComposeSmoke() {
  log("5/6 compose", "build images, start stack, wait for health");
  const project = "datapulse-smoke";
  const files = ["-f", join(root, "deploy", "compose.yaml"), "-f", join(root, "deploy", "compose.smoke.yaml")];
  const env = {
    ...process.env,
    POSTGRES_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
    APP_DB_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
    OIDC_ISSUER_URI: "https://identity.invalid",
  };
  activeComposeProjects.add(project);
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
    activeComposeProjects.delete(project);
  }
}

function stageE2E() {
  log("6/6 e2e", "running the 16-step phase-1 acceptance scenario (tools/e2e-phase1.mjs)");
  activeComposeProjects.add("datapulse-e2e");
  try {
    run(process.execPath, [join(root, "tools", "e2e-phase1.mjs")]);
  } finally {
    activeComposeProjects.delete("datapulse-e2e");
  }
}

const startedAt = Date.now();
const acquisition = acquireOrWait();
if (acquisition !== "acquired") {
  if (acquisition.adopted === "PASS") {
    process.stdout.write("\nADOPTED the concurrent full-gate result: PASS\n");
    process.exit(0);
  }
  process.stderr.write("\nADOPTED the concurrent full-gate result: FAILED\n");
  process.exit(1);
}

try {
  stagePolicy();
  stageBackend();
  stageFrontend();
  stageDatabase();
  stageComposeSmoke();
  stageE2E();
  writeResult("PASS");
  process.stdout.write(`\nALL QUALITY GATES PASSED (${Math.round((Date.now() - startedAt) / 1000)}s)\n`);
} catch (error) {
  writeResult("FAIL");
  process.stderr.write(`\nFULL GATE FAILED: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  releaseLock();
}
