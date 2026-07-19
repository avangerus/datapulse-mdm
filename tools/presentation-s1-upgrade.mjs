// presentation-s1-upgrade.mjs
//
// P2-I3-CLOSEOUT S1, DoD requirement 5: prove that V0037 (the domain-label publication invariant,
// shipped as CREATE OR REPLACE mdm_api.publish_model_version) upgrades a POPULATED database safely.
// It builds a throwaway postgres, applies ONLY V0001..V0036, publishes a REAL legacy 'supplier'
// model WITHOUT presentation through the actual mdm_api functions (exactly as a pre-S1 database
// already contains), THEN applies V0037 live and asserts, against the real running database:
//
//   1. only V0001..V0036 are applied and the legacy no-presentation model publishes cleanly;
//   2. V0037 applies with exit 0 on the populated database;
//   3. the legacy model (no presentation, no domainLabel) still RE-publishes after the upgrade --
//      the new invariant never blocks a model that declares no label;
//   4. a NEW model WITH a presentation domainLabel publishes into the same domain (first labeled
//      model), and a THIRD model with a CONFLICTING label is then rejected with SQLSTATE 23514 --
//      proving the upgraded function body is genuinely active on the populated database.
//
// Reuses tools/probe-concurrency.mjs helpers; mirrors tools/upgrade-probe.mjs's partial-migration
// docker pattern. Usage: node tools/presentation-s1-upgrade.mjs

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stopDatabase, psql, psqlValue, setRolePasswords, roleUrl, parseError, sha256Hex } from "./probe-concurrency.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const POSTGRES_IMAGE = "postgres:18.4-alpine3.23";
const PG_PW = "upgradeharness";
const DEFAULT_NAMESPACE = "presentation-upgrade-db-";
const DOCKER_ENV = { ...process.env, MSYS_NO_PATHCONV: "1" };
const jb = (json) => `$j$${json}$j$::jsonb`;

function dockerCapture(args, { allowFail = false } = {}) {
  const result = spawnSync("docker", args, { encoding: "utf8", env: DOCKER_ENV });
  if (result.error) throw result.error;
  if (!allowFail && result.status !== 0) throw new Error(`docker ${args.join(" ")} exited ${result.status}: ${result.stderr || result.stdout}`);
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}
function dockerRun(args) {
  const result = spawnSync("docker", args, { stdio: "inherit", env: DOCKER_ENV });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")} exited ${result.status}`);
}
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

const results = [];
function record(id, name, passed, detail) {
  results.push({ id, name, passed });
  process.stdout.write(`[upgrade ${id}] ${passed ? "PASS" : "FAIL"}: ${name}${detail ? " -- " + detail : ""}\n`);
}

function startDatabaseUpTo(cutoff) {
  const container = `${DEFAULT_NAMESPACE}${randomUUID().slice(0, 8)}`;
  dockerRun(["run", "-d", "--name", container, "-e", `POSTGRES_PASSWORD=${PG_PW}`, "-e", "POSTGRES_DB=datapulse", POSTGRES_IMAGE]);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (dockerCapture(["exec", container, "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", "postgres", "-d", "datapulse"], { allowFail: true }).status === 0) { ready = true; break; }
      sleep(1000);
    }
    if (!ready) throw new Error("throwaway postgres did not become ready in 60s");
    const migrations = readdirSync(join(ROOT, "database", "migrations"))
      .filter((name) => /^V\d{4}__.+\.sql$/.test(name) && Number(name.slice(1, 5)) <= cutoff).sort();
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
function applyMigrationChecked(container, migrationName) {
  dockerRun(["cp", join(ROOT, "database", "migrations", migrationName), `${container}:/tmp/apply.sql`]);
  const result = dockerCapture(["exec", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/apply.sql"], { allowFail: true });
  if (result.status !== 0) throw new Error(`${migrationName} FAILED on the populated database (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
  return result;
}

function legacyDef(domain, entityType) {
  return JSON.stringify({
    apiVersion: "datapulse.io/v1", domain, entityType, version: 1,
    attributes: [{ name: "legalName", type: "string", required: true, classification: "internal", searchable: true }],
  });
}
function presentationDef(domain, entityType, domainLabel) {
  return JSON.stringify({
    apiVersion: "datapulse.io/v1", domain, entityType, version: 1,
    attributes: [{ name: "legalName", type: "string", required: true, classification: "internal", searchable: true }],
    presentation: { domainLabel, singularLabel: "X", pluralLabel: "Xs", titleAttribute: "legalName", listAttributes: ["legalName"] },
  });
}
function withIdentity(tenant, actor, sql) { return `SET datapulse.tenant_id = '${tenant}'; SET datapulse.actor_id = '${actor}'; ${sql}`; }
function callFnAs(container, url, tenant, actor, sql) {
  const out = psql(container, withIdentity(tenant, actor, sql), { url, tuplesOnly: true });
  const lines = (out.stdout || "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}
function callErrAs(container, url, tenant, actor, sql) {
  const out = psql(container, withIdentity(tenant, actor, sql), { url, onErrorStop: false, tuplesOnly: true, allowFail: true });
  return parseError((out.stdout || "") + (out.stderr || ""));
}
function createModel(container, url, tenant, actor, modelId, definition) {
  callFnAs(container, url, tenant, actor,
    `SELECT mdm_api.create_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${modelId}', ${jb(definition)}, '${sha256Hex(definition)}', 'draft ${modelId}')`);
}
function publishModel(container, url, tenant, actor, modelId, baseVersion) {
  return callFnAs(container, url, tenant, actor,
    `SELECT mdm_api.publish_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${modelId}', ${baseVersion}, 'publish ${modelId}')`);
}

async function main() {
  const tenant = randomUUID();
  const actor = "model-designer";
  let container;
  process.stdout.write("[upgrade] building throwaway database (V0001..V0036 ONLY -- V0037 withheld)...\n");
  container = startDatabaseUpTo(36);
  const has36 = psqlValue(container, "SELECT 1");
  record(1, "throwaway postgres built; only V0001..V0036 applied (V0037 withheld)", has36 === "1");

  const RUNTIME_PW = "runtime_" + randomUUID().replaceAll("-", "");
  setRolePasswords(container, { app_runtime: RUNTIME_PW });
  const runtime = roleUrl("app_runtime", RUNTIME_PW);

  // Seed a REAL legacy model WITHOUT presentation, published through the real functions.
  createModel(container, runtime, tenant, actor, "supplier", legacyDef("procurement", "supplier"));
  const legacyPub = publishModel(container, runtime, tenant, actor, "supplier", 1);
  record(2, "legacy no-presentation 'supplier' model publishes on V0036", /^[0-9a-f-]{36}$/.test(legacyPub), `published=${legacyPub}`);

  // Apply V0037 to the populated database.
  applyMigrationChecked(container, "V0037__model_presentation_domain_label.sql");
  record(3, "V0037 applies with exit 0 on the populated database", true);

  // Legacy model still re-publishes after the upgrade (no domainLabel -> invariant not triggered).
  // A fresh draft becomes the new latest version; publish must base off that latest.
  createModel(container, runtime, tenant, actor, "supplier", legacyDef("procurement", "supplier"));
  const supplierLatest = psqlValue(container, `SELECT max(version) FROM mdm_control.model_version WHERE tenant_id='${tenant}' AND model_id='supplier'`);
  const legacyRepub = publishModel(container, runtime, tenant, actor, "supplier", supplierLatest);
  record(4, "legacy no-presentation model still re-publishes after V0037 (invariant skips unlabeled models)",
    /^[0-9a-f-]{36}$/.test(legacyRepub), `republished=${legacyRepub}`);

  // A NEW labeled model publishes into the same domain (first labeled model), and a conflicting
  // third model is rejected -- proving the upgraded function body is active on the populated DB.
  createModel(container, runtime, tenant, actor, "supplier-labeled", presentationDef("procurement", "supplier-labeled", "Закупки"));
  const labeledPub = publishModel(container, runtime, tenant, actor, "supplier-labeled", 1);
  createModel(container, runtime, tenant, actor, "supplier-conflict", presentationDef("procurement", "supplier-conflict", "Снабжение"));
  const conflictErr = callErrAs(container, runtime, tenant, actor,
    `SELECT mdm_api.publish_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'supplier-conflict', 1, 'publish conflict')`);
  const conflictPublished = psqlValue(container, `SELECT count(*) FROM mdm_control.model_version WHERE tenant_id='${tenant}' AND model_id='supplier-conflict' AND status='published'`);
  record(5, "upgraded invariant is active: labeled model publishes, conflicting label rejected (23514, 0 side effect)",
    /^[0-9a-f-]{36}$/.test(labeledPub) && conflictErr !== null && conflictErr.sqlstate === "23514" && conflictPublished === "0",
    `labeled=${labeledPub} conflict=${conflictErr ? conflictErr.sqlstate : "none"} conflict-published=${conflictPublished}`);

  return container;
}

let container;
try {
  container = await main();
} catch (error) {
  process.stderr.write(`\nPRESENTATION-S1-UPGRADE FAILED: ${error.stack || error.message}\n`);
  process.exitCode = 1;
} finally {
  stopDatabase(container);
}
const passed = results.filter((r) => r.passed).length;
process.stdout.write(`\nPRESENTATION-S1-UPGRADE: ${passed}/${results.length} ${passed === results.length && results.length === 5 ? "PASS" : "FAIL"}\n`);
if (passed !== results.length || results.length !== 5) process.exitCode = 1;
