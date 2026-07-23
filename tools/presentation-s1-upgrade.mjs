// presentation-s1-upgrade.mjs
//
// P2-I3-CLOSEOUT S1 + V0038 correction: prove that V0038 (the publish_model_version validation
// RESTORE -- V0037 had regressed to the V0003 body and lost the V0014/V0015/V0016 hardening)
// upgrades a POPULATED V0037 database safely. It builds a throwaway postgres, applies ONLY
// V0001..V0037, publishes a REAL legacy 'supplier' model WITHOUT presentation through the actual
// (V0037-broken) mdm_api functions -- exactly the populated state an installed V0037 database is
// in -- THEN applies V0038 live and asserts, against the real running database:
//
//   1. only V0001..V0037 are applied and the legacy no-presentation model publishes cleanly;
//   2. V0038 applies with exit 0 on the populated database;
//   3. the legacy model (no presentation, no domainLabel) still RE-publishes after the upgrade;
//   4. the V0037 domainLabel invariant survived the restore: a labeled model publishes, a
//      CONFLICTING label is rejected with SQLSTATE 23514 and zero side effect;
//   5. the DIRECT fallen full-gate case: a transition referencing an undeclared approval policy is
//      rejected (22023) -- the validation V0037 had lost;
//   6. database/verify-invariants.sql (the fallen oracle) passes on the upgraded database, applied
//      exactly the way the full-gate database stage applies it.
//
// Reuses tools/probe-concurrency.mjs helpers; mirrors tools/upgrade-probe.mjs's partial-migration
// docker pattern. Usage: node tools/presentation-s1-upgrade.mjs

import { createHash, createHmac, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stopDatabase, psql, psqlValue, setRolePasswords, roleUrl, parseError, sha256Hex } from "./probe-concurrency.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const POSTGRES_IMAGE = "postgres:18.4-alpine3.23";
const PG_PW = "upgradeharness";
// Run-scoped namespace when spawned by the full-gate runner (safe signal-sweep of exactly this
// run's containers), with the historical fixed prefix for standalone/CI runs.
const DEFAULT_NAMESPACE = process.env.PROBE_CONTAINER_NAMESPACE ?? "presentation-upgrade-db-";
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

// =====================================================================
// P2-I4 promotion: child-proof completion receipt + primary-observation line (the exact
// tools/delivery-v0034-upgrade.mjs discipline) so this populated-upgrade probe can be a
// MANDATORY full-gate stage anchored on an OBSERVED real spawn.
// =====================================================================
const PRES_UPG_PROTOCOL = "datapulse-presentation-s1-upgrade/1";

export function presentationS1UpgradeOracleDigest(root) {
  const dir = join(root, "database", "migrations");
  const files = readdirSync(dir).filter((f) => /^V00(37|38)__.*\.sql$/u.test(f)).sort();
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(join(dir, f)));
  return h.digest("hex");
}

const PRES_UPG_MANDATORY_CHECKS = [
  "throwaway postgres built; only V0001..V0037 applied (V0038 withheld)",
  "legacy no-presentation 'supplier' model publishes on the V0037 baseline",
  "V0038 applies with exit 0 on the populated database",
  "legacy no-presentation model still re-publishes after V0038 (invariant skips unlabeled models)",
  "domainLabel invariant is active after V0038: labeled model publishes, conflicting label rejected (23514, 0 side effect)",
  "restored validation: undeclared approval policy is rejected (22023, 0 published) -- the fallen full-gate case",
  "database/verify-invariants.sql passes on V0001..V0038 (the fallen full-gate oracle)",
];

function presUpgReceiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [PRES_UPG_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
}

export function verifyPresentationS1UpgradeReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — the upgrade probe did not run to completion` }; }
  if (receipt.protocol !== PRES_UPG_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = presentationS1UpgradeOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt migration-oracle digest does not match the on-disk V0037/V0038" };
  const executed = Array.isArray(receipt.executedNames) ? [...receipt.executedNames].sort() : [];
  const mandatory = [...PRES_UPG_MANDATORY_CHECKS].sort();
  if (executed.length !== mandatory.length || executed.some((n, i) => n !== mandatory[i])) {
    return { ok: false, reason: "receipt executed-check set is not exactly the mandatory set" };
  }
  if (receipt.count !== executed.length) return { ok: false, reason: "receipt count does not match its executed set" };
  const expected = createHmac("sha256", secret)
    .update(presUpgReceiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count }))
    .digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok", proof: receipt.hmac };
}

const PRES_UPG_OBSERVE_MARK = "[presentation-s1-upgrade-observed]";
function emitPresUpgObservation(checks) {
  const nonce = process.env.PRESENTATION_S1_UPGRADE_RECEIPT_OBSERVE_NONCE;
  if (!nonce) return;
  const resultsDigest = createHash("sha256").update(Buffer.from(checks.map((c) => `${c.name}=${c.passed}`).join("|"), "utf8")).digest("hex");
  process.stdout.write(`${PRES_UPG_OBSERVE_MARK} ${PRES_UPG_PROTOCOL} ${nonce} ${resultsDigest}\n`);
}

function writePresUpgReceipt(checks) {
  const passedNames = new Set(checks.filter((c) => c.passed).map((c) => c.name));
  const executedNames = [...PRES_UPG_MANDATORY_CHECKS].filter((n) => passedNames.has(n)).sort();
  const allPassed = checks.every((c) => c.passed) && executedNames.length === PRES_UPG_MANDATORY_CHECKS.length;
  const rp = process.env.PRESENTATION_S1_UPGRADE_RECEIPT_PATH;
  const rc = process.env.PRESENTATION_S1_UPGRADE_RECEIPT_CHALLENGE;
  const rs = process.env.PRESENTATION_S1_UPGRADE_RECEIPT_SECRET;
  if (!allPassed || !rp || !rc || !rs) return null;
  const oracleDigest = presentationS1UpgradeOracleDigest(ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", rs)
    .update(presUpgReceiptMessage({ challenge: rc, oracleDigest, executedNames, count })).digest("hex");
  writeFileSync(rp, JSON.stringify({ protocol: PRES_UPG_PROTOCOL, challenge: rc, oracleDigest, executedNames, count, hmac }));
  return rp;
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

// A model with a lifecycle transition referencing an UNDECLARED approval policy -- the exact
// verify-invariants regression case the V0037 body let through (it had lost the V0016 validations).
function undeclaredPolicyDef(domain, entityType) {
  return JSON.stringify({
    apiVersion: "datapulse.io/v1", domain, entityType, version: 1,
    attributes: [{ name: "legalName", type: "string", required: true, classification: "internal", searchable: true }],
    approvalPolicies: { declaredPolicy: { requiredRoles: ["data_steward"], minApprovals: 1 } },
    lifecycle: {
      initialState: "draft", states: ["draft", "published"],
      transitions: [{ event: "publish", from: "draft", to: "published", guards: ["reasonRequired"], approvalPolicy: "ghostPolicy" }],
    },
  });
}

async function main() {
  const tenant = randomUUID();
  const actor = "model-designer";
  let container;
  process.stdout.write("[upgrade] building throwaway database (V0001..V0037 ONLY -- V0038 withheld)...\n");
  container = startDatabaseUpTo(37);
  const has37 = psqlValue(container, "SELECT 1");
  record(1, "throwaway postgres built; only V0001..V0037 applied (V0038 withheld)", has37 === "1");

  const RUNTIME_PW = "runtime_" + randomUUID().replaceAll("-", "");
  setRolePasswords(container, { app_runtime: RUNTIME_PW });
  const runtime = roleUrl("app_runtime", RUNTIME_PW);

  // Seed a REAL legacy model WITHOUT presentation, published through the real (V0037-broken) function
  // -- exactly the populated state an installed V0037 database is in.
  createModel(container, runtime, tenant, actor, "supplier", legacyDef("procurement", "supplier"));
  const legacyPub = publishModel(container, runtime, tenant, actor, "supplier", 1);
  record(2, "legacy no-presentation 'supplier' model publishes on the V0037 baseline", /^[0-9a-f-]{36}$/.test(legacyPub), `published=${legacyPub}`);

  // Apply V0038 (the validation-restore correction) to the populated database.
  applyMigrationChecked(container, "V0038__model_publish_validation_restore.sql");
  record(3, "V0038 applies with exit 0 on the populated database", true);

  // Legacy model still re-publishes after the upgrade (no domainLabel -> invariant not triggered).
  // A fresh draft becomes the new latest version; publish must base off that latest.
  createModel(container, runtime, tenant, actor, "supplier", legacyDef("procurement", "supplier"));
  const supplierLatest = psqlValue(container, `SELECT max(version) FROM mdm_control.model_version WHERE tenant_id='${tenant}' AND model_id='supplier'`);
  const legacyRepub = publishModel(container, runtime, tenant, actor, "supplier", supplierLatest);
  record(4, "legacy no-presentation model still re-publishes after V0038 (invariant skips unlabeled models)",
    /^[0-9a-f-]{36}$/.test(legacyRepub), `republished=${legacyRepub}`);

  // A NEW labeled model publishes into the same domain (first labeled model), and a conflicting
  // third model is rejected -- proving the domainLabel invariant survived the V0038 restore.
  createModel(container, runtime, tenant, actor, "supplier-labeled", presentationDef("procurement", "supplier-labeled", "Закупки"));
  const labeledPub = publishModel(container, runtime, tenant, actor, "supplier-labeled", 1);
  createModel(container, runtime, tenant, actor, "supplier-conflict", presentationDef("procurement", "supplier-conflict", "Снабжение"));
  const conflictErr = callErrAs(container, runtime, tenant, actor,
    `SELECT mdm_api.publish_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'supplier-conflict', 1, 'publish conflict')`);
  const conflictPublished = psqlValue(container, `SELECT count(*) FROM mdm_control.model_version WHERE tenant_id='${tenant}' AND model_id='supplier-conflict' AND status='published'`);
  record(5, "domainLabel invariant is active after V0038: labeled model publishes, conflicting label rejected (23514, 0 side effect)",
    /^[0-9a-f-]{36}$/.test(labeledPub) && conflictErr !== null && conflictErr.sqlstate === "23514" && conflictPublished === "0",
    `labeled=${labeledPub} conflict=${conflictErr ? conflictErr.sqlstate : "none"} conflict-published=${conflictPublished}`);

  // The direct fallen full-gate case: a transition referencing an undeclared approval policy must be
  // rejected (22023) with no published row. On the V0037 baseline this silently passed; V0038 restores
  // the V0016 fail-closed validation.
  createModel(container, runtime, tenant, actor, "ghost-policy-model", undeclaredPolicyDef("procurement", "ghost-entity"));
  const ghostErr = callErrAs(container, runtime, tenant, actor,
    `SELECT mdm_api.publish_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'ghost-policy-model', 1, 'publish ghost policy')`);
  const ghostPublished = psqlValue(container, `SELECT count(*) FROM mdm_control.model_version WHERE tenant_id='${tenant}' AND model_id='ghost-policy-model' AND status='published'`);
  record(6, "restored validation: undeclared approval policy is rejected (22023, 0 published) -- the fallen full-gate case",
    ghostErr !== null && ghostErr.sqlstate === "22023" && /undeclared approval policy/.test(ghostErr.message) && ghostPublished === "0",
    `sqlstate=${ghostErr ? ghostErr.sqlstate : "none"} published=${ghostPublished}; msg="${ghostErr ? ghostErr.message : ""}"`);

  // The fallen oracle itself: database/verify-invariants.sql must pass on the upgraded database,
  // applied exactly the way the full-gate database stage applies it (psql -f as postgres).
  dockerRun(["cp", join(ROOT, "database", "verify-invariants.sql"), `${container}:/tmp/verify.sql`]);
  const verify = dockerCapture(
    ["exec", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/verify.sql"],
    { allowFail: true });
  record(7, "database/verify-invariants.sql passes on V0001..V0038 (the fallen full-gate oracle)",
    verify.status === 0, verify.status === 0 ? "exit 0" : `exit ${verify.status}: ${(verify.stderr || verify.stdout).slice(0, 300)}`);

  return container;
}

// Import guard: the full-gate runner imports the receipt verifier from this module; only a
// direct spawn runs the probe.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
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
  emitPresUpgObservation(results);
  writePresUpgReceipt(results);
  process.stdout.write(`\nPRESENTATION-S1-UPGRADE: ${passed}/${results.length} ${passed === results.length && results.length === 7 ? "PASS" : "FAIL"}\n`);
  if (passed !== results.length || results.length !== 7) process.exitCode = 1;
}
