// PROPOSED replacement for tools/full-gate.mjs (frozen; requires a manual,
// out-of-band copy by a human: the agent cannot modify its own poka-yoke).
//
// Changes vs the active version:
//  1. Stage 4 readiness probe uses TCP (`pg_isready -h 127.0.0.1`): the official
//     postgres image's temporary initdb server answers on the unix socket only,
//     so the socket probe races against the initdb restart under load.
//  2. Concurrent runs are serialised with an exclusive lock directory that
//     records the owner PID. A failing run now releases the lock: the error path
//     sets process.exitCode (not process.exit), so the `finally` block and the
//     `exit` handler both run. A lock left by a dead process is reclaimed once.
//  3. A sixth stage runs the 16-step phase-1 E2E (tools/e2e-phase1.mjs) so the
//     acceptance scenario is part of the same gate, not a manual afterthought.
//
// Note on `docker compose down -v` below: it removes ONLY the isolated
// `datapulse-smoke_*` volume created by this script. It runs via spawnSync
// (not the Claude Bash tool), so the pre-tool hook rule that blocks
// interactive `docker compose down -v` does not and must not apply here.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8"));
const lockDirectory = join(tmpdir(), "datapulse-full-gate.lock");
const lockPidFile = join(lockDirectory, "pid");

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
    return error.code === "EPERM"; // exists but owned by another user
  }
}

function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lockDirectory);
      writeFileSync(lockPidFile, String(process.pid));
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let owner = NaN;
      try { owner = Number(readFileSync(lockPidFile, "utf8").trim()); } catch { /* pid file may be mid-write */ }
      if (!processAlive(owner)) {
        // Stale lock from a process that died without releasing it: reclaim once.
        try { rmSync(lockDirectory, { recursive: true, force: true }); } catch { /* raced with another reclaim */ }
        continue;
      }
      throw new Error(`another full-gate run (pid ${owner}) is in progress; wait for it or remove ${lockDirectory}`);
    }
  }
  throw new Error(`could not acquire full-gate lock at ${lockDirectory}`);
}

function releaseLock() {
  try {
    if (existsSync(lockPidFile)) {
      const owner = Number(readFileSync(lockPidFile, "utf8").trim());
      if (owner !== process.pid) return; // never remove a lock we do not own
    }
    rmSync(lockDirectory, { recursive: true, force: true });
  } catch { /* best-effort release */ }
}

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
  }
}

function stageE2E() {
  log("6/6 e2e", "running the 16-step phase-1 acceptance scenario (tools/e2e-phase1.mjs)");
  run(process.execPath, [join(root, "tools", "e2e-phase1.mjs")]);
}

let heldLock = false;
process.on("exit", () => {
  if (heldLock) releaseLock();
});

const startedAt = Date.now();
try {
  acquireLock();
  heldLock = true;
  stagePolicy();
  stageBackend();
  stageFrontend();
  stageDatabase();
  stageComposeSmoke();
  stageE2E();
  process.stdout.write(`\nALL QUALITY GATES PASSED (${Math.round((Date.now() - startedAt) / 1000)}s)\n`);
} catch (error) {
  process.stderr.write(`\nFULL GATE FAILED: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  if (heldLock) {
    releaseLock();
    heldLock = false;
  }
}
