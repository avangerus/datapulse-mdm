// P2-I2 — production-like local staging lifecycle for DataPulse.
//
// One command brings up PostgreSQL 18 + backend + frontend + a REAL Keycloak OIDC
// identity provider (its own store), with separated runtime/worker/admin DB
// credentials, persistent volumes, health checks, dependency ordering, pinned
// images and NO fallback/default passwords.
//
//   node tools/staging.mjs gen-secrets   # write a git-ignored deploy/.env (no values printed)
//   node tools/staging.mjs ensure-secrets # append only newly introduced local secrets (no values printed)
//   node tools/staging.mjs up            # validate -> render realm -> compose up --wait -> bootstrap
//   node tools/staging.mjs status        # compose ps + health
//   node tools/staging.mjs health        # alias of status
//   node tools/staging.mjs logs [svc]    # compose logs (follow) for a service or all
//   node tools/staging.mjs down          # stop containers, KEEP data volumes
//   node tools/staging.mjs reset --yes   # DESTRUCTIVE: remove staging volumes (staging project only)
//   node tools/staging.mjs accept        # run the executable staging acceptance
//
// Everything is scoped to the fixed project name `datapulse-staging`, so reset can
// never touch another compose stack. Local Docker/NAS global settings are never changed.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = resolve(import.meta.dirname, "..");
const PROJECT = "datapulse-staging";
// The local secrets file lives OUTSIDE the repository working tree: the frozen supply-chain
// gate walks the whole tree and refuses any in-tree file that looks like it holds a secret, so
// a real KEY=secret env file must not live under the repo. This keeps it genuinely local and
// out of version control entirely. deploy/.env.example documents the variable names.
export const ENV_FILE = process.env.DATAPULSE_STAGING_ENV || join(homedir(), ".datapulse", "staging.env");
const RENDER_DIR = join(ROOT, "deploy", "staging", ".rendered", "keycloak-import");
const REALM_TEMPLATE = join(ROOT, "deploy", "staging", "keycloak", "datapulse-realm.template.json");
const COMPOSE_FILES = ["-f", join(ROOT, "deploy", "compose.yaml"), "-f", join(ROOT, "deploy", "compose.staging.yaml")];

// Staging host ports. Defaults preserve the historical values; a machine whose 8080/8081 are
// reserved (e.g. Windows Hyper-V excluded port ranges) states its own via the environment.
// The issuer must be the browser-visible Keycloak URL: every token carries it and the resource
// server validates it, so the realm hostname, application issuer and UI build all agree.
const STAGING_WEB_PORT = process.env.STAGING_WEB_PORT || "8080";
const STAGING_KEYCLOAK_PORT = process.env.STAGING_KEYCLOAK_PORT || "8081";
const STAGING_WEB_ORIGIN = `http://localhost:${STAGING_WEB_PORT}`;
const OIDC_ISSUER_URI = `http://localhost:${STAGING_KEYCLOAK_PORT}/realms/datapulse`;

// Secrets that must be present. The DB secrets (+ keycloak store) must be mutually DISTINCT.
const SECRET_VARS = [
  "POSTGRES_PASSWORD", "APP_DB_PASSWORD", "APP_WORKER_DB_PASSWORD", "APP_ADMIN_DB_PASSWORD",
  "KEYCLOAK_DB_PASSWORD", "KC_BOOTSTRAP_ADMIN_PASSWORD",
  "INGEST_USER_PASSWORD", "REVIEWER_USER_PASSWORD", "EXECUTOR_USER_PASSWORD", "TENANT2_USER_PASSWORD",
  "INTEGRATION_USER_PASSWORD", "DELIVERY_ADMIN_USER_PASSWORD",
  // Consumer Delivery (P3-I3): confidential service-account clients (client_credentials).
  // CONSUMER_T2 is the tenant-2 consumer with the SAME mdm:consume scope (equal-scope
  // isolation evidence): identical authority, different tenant binding.
  "CONSUMER_A_CLIENT_SECRET", "CONSUMER_B_CLIENT_SECRET", "CONSUMER_T2_CLIENT_SECRET", "DELIVERY_ADMIN_CLIENT_SECRET",
];
const DISTINCT_VARS = ["POSTGRES_PASSWORD", "APP_DB_PASSWORD", "APP_WORKER_DB_PASSWORD", "APP_ADMIN_DB_PASSWORD", "KEYCLOAK_DB_PASSWORD"];
const REALM_PLACEHOLDERS = {
  __INGEST_USER_PASSWORD__: "INGEST_USER_PASSWORD",
  __REVIEWER_USER_PASSWORD__: "REVIEWER_USER_PASSWORD",
  __EXECUTOR_USER_PASSWORD__: "EXECUTOR_USER_PASSWORD",
  __TENANT2_USER_PASSWORD__: "TENANT2_USER_PASSWORD",
  __INTEGRATION_USER_PASSWORD__: "INTEGRATION_USER_PASSWORD",
  __DELIVERY_ADMIN_USER_PASSWORD__: "DELIVERY_ADMIN_USER_PASSWORD",
  __CONSUMER_A_CLIENT_SECRET__: "CONSUMER_A_CLIENT_SECRET",
  __CONSUMER_B_CLIENT_SECRET__: "CONSUMER_B_CLIENT_SECRET",
  __CONSUMER_T2_CLIENT_SECRET__: "CONSUMER_T2_CLIENT_SECRET",
  __DELIVERY_ADMIN_CLIENT_SECRET__: "DELIVERY_ADMIN_CLIENT_SECRET",
};

// Reproducible staging identities (mirror deploy/staging/keycloak/datapulse-realm.template.json).
export const STAGING = {
  tenant1: "11111111-1111-1111-1111-111111111111",
  tenant2: "22222222-2222-2222-2222-222222222222",
  ingestSub: "10000000-0000-0000-0000-000000000001",
  reviewerSub: "10000000-0000-0000-0000-000000000002",
  executorSub: "10000000-0000-0000-0000-000000000003",
  integrationSub: "10000000-0000-0000-0000-000000000004",
  deliveryAdminSub: "10000000-0000-0000-0000-000000000005",
  tenant2Sub: "20000000-0000-0000-0000-000000000001",
  // Consumer Delivery confidential clients (client_credentials). The delivery-admin client holds
  // ONLY mdm:delivery-admin (no publication authority); consumers hold ONLY mdm:consume.
  consumerAClientId: "datapulse-consumer-a",
  consumerBClientId: "datapulse-consumer-b",
  // Tenant-2 consumer with the SAME mdm:consume scope — equal-scope isolation evidence.
  consumerT2ClientId: "datapulse-consumer-t2",
  deliveryAdminClientId: "datapulse-delivery-admin",
};

function die(message) { process.stderr.write(`[staging] ERROR: ${message}\n`); process.exit(1); }
function log(message) { process.stdout.write(`[staging] ${message}\n`); }

export function parseEnvFile(path) {
  const out = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return out;
}

// Fail-fast: every secret present and non-empty; the DB/store secrets mutually distinct.
function loadValidatedEnv() {
  if (!existsSync(ENV_FILE)) {
    die(`missing ${ENV_FILE}. Run: node tools/staging.mjs gen-secrets (then review deploy/.env.example).`);
  }
  const env = parseEnvFile(ENV_FILE);
  const missing = SECRET_VARS.filter((name) => !env[name] || env[name].trim() === "");
  if (missing.length) die(`deploy/.env is missing or has empty values for: ${missing.join(", ")}`);
  const seen = new Map();
  for (const name of DISTINCT_VARS) {
    const value = env[name];
    if (seen.has(value)) die(`secrets ${seen.get(value)} and ${name} are IDENTICAL — each least-privilege identity needs its own secret`);
    seen.set(value, name);
  }
  if (!env.KC_BOOTSTRAP_ADMIN_USERNAME) env.KC_BOOTSTRAP_ADMIN_USERNAME = "admin";
  return env;
}

function composeEnv(env) {
  return { ...process.env, ...env, OIDC_ISSUER_URI };
}

function compose(env, args, opts = {}) {
  return spawnSync("docker", ["compose", "-p", PROJECT, ...COMPOSE_FILES, ...args], {
    stdio: opts.capture ? "pipe" : "inherit", cwd: ROOT, env: composeEnv(env), encoding: "utf8", ...opts,
  });
}

// Read-only psql into the running staging database for acceptance read-backs. Defaults to the postgres
// superuser (RLS bypassed) so a probe can verify exactly what was persisted, independent of tenant GUCs.
export function stagingPsql(sql, { user = "postgres", db = "datapulse" } = {}) {
  const env = parseEnvFile(ENV_FILE);
  const r = compose(env, ["exec", "-T", "database", "psql", "-tAX", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", db, "-c", sql], { capture: true });
  return { status: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

function renderRealm(env) {
  let realm = readFileSync(REALM_TEMPLATE, "utf8");
  realm = realm.split("__STAGING_WEB_ORIGIN__").join(STAGING_WEB_ORIGIN);
  for (const [placeholder, varName] of Object.entries(REALM_PLACEHOLDERS)) {
    realm = realm.split(placeholder).join(env[varName]);
  }
  if (realm.includes("__") && /__[A-Z_]+__/.test(realm)) die("realm template still has unreplaced placeholders");
  rmSync(resolve(RENDER_DIR, ".."), { recursive: true, force: true });
  mkdirSync(RENDER_DIR, { recursive: true });
  const target = join(RENDER_DIR, "datapulse-realm.json");
  writeFileSync(target, realm, "utf8");
  try { chmodSync(target, 0o600); } catch { /* windows best-effort */ }
}

function genSecrets() {
  if (existsSync(ENV_FILE)) die(`${ENV_FILE} already exists — refusing to overwrite. Delete it first if you really mean to.`);
  mkdirSync(dirname(ENV_FILE), { recursive: true });
  const secret = () => randomBytes(24).toString("base64url");
  const lines = [
    "# Local staging secrets — generated by tools/staging.mjs gen-secrets. DO NOT COMMIT.",
    "KC_BOOTSTRAP_ADMIN_USERNAME=admin",
    ...SECRET_VARS.map((name) => `${name}=${secret()}`),
  ];
  writeFileSync(ENV_FILE, lines.join("\n") + "\n", "utf8");
  try { chmodSync(ENV_FILE, 0o600); } catch { /* windows best-effort */ }
  log(`wrote ${SECRET_VARS.length} secrets to deploy/.env (values not printed). Variables: ${SECRET_VARS.join(", ")}`);
}

// Schema evolution for the out-of-tree local secret file. Never rewrites existing values: this is
// deliberately safe to run after a new staging identity/credential is introduced by the realm
// template, without invalidating the current database or Keycloak store.
function ensureSecrets() {
  if (!existsSync(ENV_FILE)) die(`missing ${ENV_FILE}. Run: node tools/staging.mjs gen-secrets`);
  const current = parseEnvFile(ENV_FILE);
  const missing = SECRET_VARS.filter((name) => !current[name] || current[name].trim() === "");
  if (missing.length === 0) {
    log("all staging secrets already exist; nothing changed");
    return;
  }
  const secret = () => randomBytes(24).toString("base64url");
  const additions = missing.map((name) => `${name}=${secret()}`).join("\n");
  writeFileSync(ENV_FILE, `${readFileSync(ENV_FILE, "utf8").replace(/\s*$/, "\n")}${additions}\n`, "utf8");
  try { chmodSync(ENV_FILE, 0o600); } catch { /* windows best-effort */ }
  log(`appended ${missing.length} newly required staging secrets (values not printed): ${missing.join(", ")}`);
}

// Bootstrap the DB-authoritative role binding the SoD acceptance needs: bind the staging
// reviewer's OIDC subject to data_steward in tenant 1, via the app_admin login (app_runtime
// cannot write actor_role_binding). Idempotent — safe to re-run.
function bootstrapRoleBindings(env) {
  const bindings = [
    [STAGING.reviewerSub, "data_steward", "P2-I2 staging bootstrap: reviewer is a data steward"],
    // V0040: mdm_api.redrive_pipeline_event verifies the operator role against this binding rather
    // than trusting the token's mdm:configure scope, so the administrative identity needs a real
    // one or every redrive is refused with 42501.
    [STAGING.integrationSub, "platform_operator", "P2-I5-C1 staging bootstrap: integration specialist operates the pipeline"],
  ];
  for (const [subject, role, reason] of bindings) {
    const sql = [
      `SET datapulse.tenant_id = '${STAGING.tenant1}';`,
      `SET datapulse.actor_id = 'staging-role-admin';`,
      `SELECT mdm_api.grant_actor_role('${STAGING.tenant1}'::uuid, 'staging-role-admin',`,
      `  gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),`,
      `  '${subject}', '${role}', '${reason}');`,
    ].join(" ");
    const result = compose(env, ["exec", "-T", "database", "psql", "-v", "ON_ERROR_STOP=1",
      "-U", "app_admin", "-d", "datapulse", "-c", sql], { capture: true });
    if (result.status !== 0) die(`role-binding bootstrap failed for ${subject}: ${(result.stdout || "") + (result.stderr || "")}`);
  }
  log(`bootstrap: ${bindings.length} actor role bindings ensured (tenant 1) via app_admin`);
}

function up() {
  const env = loadValidatedEnv();
  renderRealm(env);
  log("starting staging stack (this builds images and waits for health)...");
  const result = compose(env, ["up", "-d", "--build", "--wait", "--wait-timeout", "300"]);
  if (result.status !== 0) die("compose up did not become healthy; see logs: node tools/staging.mjs logs");
  bootstrapRoleBindings(env);
  status();
  log(`staging is up. Keycloak: http://localhost:${STAGING_KEYCLOAK_PORT}  |  App/UI: ${STAGING_WEB_ORIGIN}  |  API: ${STAGING_WEB_ORIGIN}/api/v1`);
}

function status() {
  const env = loadValidatedEnv();
  compose(env, ["ps", "--format", "table {{.Service}}\t{{.Status}}\t{{.Ports}}"]);
}

function logs(service) {
  const env = loadValidatedEnv();
  compose(env, ["logs", "--tail", "200", "-f", ...(service ? [service] : [])]);
}

function down() {
  const env = loadValidatedEnv();
  log("stopping staging containers (data volumes are PRESERVED)...");
  compose(env, ["down", "--remove-orphans"]);
}

function reset(argv) {
  if (!argv.includes("--yes")) {
    log("reset is DESTRUCTIVE: it removes the staging data volumes (application DB + Keycloak store).");
    log(`It is scoped to the '${PROJECT}' project ONLY and touches no other stack.`);
    die("refusing to proceed without explicit confirmation. Re-run: node tools/staging.mjs reset --yes");
  }
  const env = loadValidatedEnv();
  log(`removing '${PROJECT}' containers AND volumes (confirmed)...`);
  compose(env, ["down", "-v", "--remove-orphans"]);
  rmSync(resolve(RENDER_DIR, ".."), { recursive: true, force: true });
}

function accept() {
  const result = spawnSync(process.execPath, [join(ROOT, "tools", "staging-acceptance.mjs")], { stdio: "inherit", cwd: ROOT });
  process.exit(result.status ?? 1);
}

// Only dispatch the CLI when run directly; importing this module (e.g. from the acceptance
// harness to reuse ENV_FILE / STAGING / parseEnvFile) must have no side effects.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "gen-secrets": genSecrets(); break;
    case "ensure-secrets": ensureSecrets(); break;
    case "up": up(); break;
    case "status": case "health": status(); break;
    case "logs": logs(rest[0]); break;
    case "down": down(); break;
    case "reset": reset(rest); break;
    case "accept": accept(); break;
    default:
      process.stdout.write("usage: node tools/staging.mjs <gen-secrets|ensure-secrets|up|status|health|logs [svc]|down|reset --yes|accept>\n");
      process.exit(cmd ? 1 : 0);
  }
}
