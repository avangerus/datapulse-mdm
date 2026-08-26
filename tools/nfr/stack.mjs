// P2-I5 — lifecycle of the DISPOSABLE certification stack, plus the small set of primitives every
// certification suite needs (tokens, HTTP, psql, container stats, polling).
//
// Isolation rules this module enforces mechanically, because the owner's live staging stack must
// survive every destructive experiment:
//   * one constant compose project name (tools/nfr/profile.mjs :: PROJECT) on every command, so
//     `down -v` can only ever remove THIS project's containers, networks and volumes;
//   * its own rendered realm directory, so rendering identity never rewrites the file the running
//     staging Keycloak imported from;
//   * its own secrets file outside the repository, so a certification run cannot invalidate the
//     credentials staging is currently using;
//   * its own host ports and its own image tags.
//
// Nothing here talks to the database as a shortcut around the product: psql() exists for the
// INDEPENDENT inventory oracle (verifying what the product actually persisted), never to create
// business state that the workload was supposed to create through the API.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  ACTUATOR_BASE, API_BASE, ENV_FILE, KEYCLOAK_PORT, LIMITS, PROJECT, REALM_DIR, ROOT,
  RUNTIME, SEED_RUNTIME, TOKEN_URL, WEB_PORT,
} from "./profile.mjs";

const PRODUCT_COMPOSE_FILES = [
  "-f", join(ROOT, "deploy", "compose.yaml"),
  "-f", join(ROOT, "deploy", "compose.staging.yaml"),
  "-f", join(ROOT, "deploy", "compose.nfr.yaml"),
];

// The observability overlay is a PURE ADDITION (it modifies no product service), so adding it later
// never recreates database/application/web/keycloak — a certification run can bring alerting up in
// front of an already-populated corpus without disturbing it.
const OPS_COMPOSE_FILES = [
  "-f", join(ROOT, "deploy", "compose.ops.yaml"),
  "-f", join(ROOT, "deploy", "compose.nfr-ops.yaml"),
];

const COMPOSE_FILES = PRODUCT_COMPOSE_FILES;
export const WITH_OPS_FILES = [...PRODUCT_COMPOSE_FILES, ...OPS_COMPOSE_FILES];

const REALM_TEMPLATE = join(ROOT, "deploy", "staging", "keycloak", "datapulse-realm.template.json");

// Same variable names as the staging set (the realm template is shared), but a SEPARATE file with
// independently generated values.
const REQUIRED_VARS = [
  "POSTGRES_PASSWORD", "APP_DB_PASSWORD", "APP_WORKER_DB_PASSWORD", "APP_ADMIN_DB_PASSWORD",
  "KEYCLOAK_DB_PASSWORD", "KC_BOOTSTRAP_ADMIN_PASSWORD",
  "INGEST_USER_PASSWORD", "REVIEWER_USER_PASSWORD", "EXECUTOR_USER_PASSWORD", "TENANT2_USER_PASSWORD",
  "INTEGRATION_USER_PASSWORD", "DELIVERY_ADMIN_USER_PASSWORD",
  "CONSUMER_A_CLIENT_SECRET", "CONSUMER_B_CLIENT_SECRET", "CONSUMER_T2_CLIENT_SECRET",
  "DELIVERY_ADMIN_CLIENT_SECRET",
  // Certification-only identities (see augmentRealm): these two exist solely to make the
  // "no tenant claim" and "no product scope" denials provable against a real IdP.
  "NFR_NOTENANT_CLIENT_TOKEN", "NFR_NOSCOPE_CLIENT_TOKEN", "NFR_READONLY_CLIENT_TOKEN",
];
const MUST_DIFFER = ["POSTGRES_PASSWORD", "APP_DB_PASSWORD", "APP_WORKER_DB_PASSWORD", "APP_ADMIN_DB_PASSWORD", "KEYCLOAK_DB_PASSWORD"];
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

// Identities baked into the shared realm template (mirrors tools/staging.mjs :: STAGING).
export const IDENTITIES = {
  tenant1: "11111111-1111-1111-1111-111111111111",
  tenant2: "22222222-2222-2222-2222-222222222222",
  ingestSub: "10000000-0000-0000-0000-000000000001",
  reviewerSub: "10000000-0000-0000-0000-000000000002",
  executorSub: "10000000-0000-0000-0000-000000000003",
  integrationSub: "10000000-0000-0000-0000-000000000004",
  tenant2Sub: "20000000-0000-0000-0000-000000000001",
  publicClientId: "datapulse-staging",
  consumerAClientId: "datapulse-consumer-a",
  consumerBClientId: "datapulse-consumer-b",
  consumerT2ClientId: "datapulse-consumer-t2",
  deliveryAdminClientId: "datapulse-delivery-admin",
};

export function log(message) { process.stdout.write(`[nfr-stack] ${message}\n`); }
export function fail(message) { throw new Error(message); }
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const nowMs = () => Math.round(performance.now());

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

// Creates the credential file if absent and TOPS UP any variable added later, without ever
// rewriting a value that already exists — rotating a live credential silently would break the
// realm that is already imported into the running Keycloak store.
export function ensureSecrets() {
  mkdirSync(dirname(ENV_FILE), { recursive: true });
  const gen = () => randomBytes(24).toString("base64url");
  const current = existsSync(ENV_FILE) ? parseEnvFile(ENV_FILE) : {};
  const missing = REQUIRED_VARS.filter((name) => !current[name] || current[name].trim() === "");
  if (!existsSync(ENV_FILE)) {
    const lines = [
      "# P2-I5 certification-stack credentials — generated by tools/nfr/stack.mjs. DO NOT COMMIT.",
      "# Independent of the staging set on purpose: a certification run must not be able to",
      "# invalidate the credentials the owner's live staging stack is running with.",
      "KC_BOOTSTRAP_ADMIN_USERNAME=admin",
      ...REQUIRED_VARS.map((name) => `${name}=${gen()}`),
    ];
    writeFileSync(ENV_FILE, lines.join("\n") + "\n", "utf8");
    try { chmodSync(ENV_FILE, 0o600); } catch { /* windows best-effort */ }
    log(`generated ${REQUIRED_VARS.length} credentials at ${ENV_FILE} (values not printed)`);
    return;
  }
  if (!missing.length) return;
  const appended = missing.map((name) => `${name}=${gen()}`).join("\n");
  writeFileSync(ENV_FILE, readFileSync(ENV_FILE, "utf8").replace(/\n?$/, "\n") + appended + "\n", "utf8");
  log(`added ${missing.length} newly required credentials to ${ENV_FILE} (existing values untouched)`);
}

export function loadEnv() {
  ensureSecrets();
  const env = parseEnvFile(ENV_FILE);
  const missing = REQUIRED_VARS.filter((name) => !env[name] || env[name].trim() === "");
  if (missing.length) fail(`${ENV_FILE} has empty values for: ${missing.join(", ")}`);
  const seen = new Map();
  for (const name of MUST_DIFFER) {
    if (seen.has(env[name])) fail(`credentials ${seen.get(env[name])} and ${name} are identical — each least-privilege identity needs its own`);
    seen.set(env[name], name);
  }
  if (!env.KC_BOOTSTRAP_ADMIN_USERNAME) env.KC_BOOTSTRAP_ADMIN_USERNAME = "admin";
  return env;
}

function composeEnv(env, extra = {}) {
  return {
    ...process.env,
    ...env,
    OIDC_ISSUER_URI: `http://localhost:${KEYCLOAK_PORT}/realms/datapulse`,
    NFR_REALM_DIR: REALM_DIR,
    NFR_WEB_PORT: String(WEB_PORT),
    NFR_KEYCLOAK_PORT: String(KEYCLOAK_PORT),
    NFR_APP_CPUS: LIMITS.appCpus,
    NFR_APP_MEMORY: LIMITS.appMemory,
    NFR_DB_CPUS: LIMITS.dbCpus,
    NFR_DB_MEMORY: LIMITS.dbMemory,
    NFR_PIPELINE_POLL_INTERVAL_MS: String(RUNTIME.pipelinePollIntervalMs),
    NFR_PIPELINE_BATCH_SIZE: String(RUNTIME.pipelineBatchSize),
    NFR_DB_POOL_SIZE: String(RUNTIME.dbPoolSize),
    NFR_DB_WORKER_POOL_SIZE: String(RUNTIME.dbWorkerPoolSize),
    ...extra,
  };
}

export function compose(env, args, opts = {}) {
  const { capture = false, extraEnv = {}, files = COMPOSE_FILES, ...rest } = opts;
  return spawnSync("docker", ["compose", "-p", PROJECT, ...files, ...args], {
    stdio: capture ? "pipe" : "inherit",
    cwd: ROOT,
    env: composeEnv(env, extraEnv),
    encoding: "utf8",
    ...rest,
  });
}

// Certification-only identities. They exist ONLY in this project's rendered realm — never in the
// staging realm — and their sole purpose is to make two authorisation denials provable against a
// REAL identity provider instead of only in a unit test:
//   * a caller with a valid signature and a valid scope but NO tenant claim, and
//   * a caller with a valid tenant binding but NO product scope at all.
// Both are the shapes an attacker actually gets when a realm is misconfigured.
const CERT_CLIENTS = {
  noTenantClientId: "datapulse-nfr-notenant",
  noScopeClientId: "datapulse-nfr-noscope",
  // The shared public client grants EVERY product scope to every human user, so a scope-separation
  // probe driven by a human token would prove nothing. This identity holds read authority and
  // nothing else, which is what makes "a reader cannot issue a stewardship command" a real result.
  readOnlyClientId: "datapulse-nfr-readonly",
};

function augmentRealm(realm, env) {
  // The shared realm template pins the browser client to the staging edge port. This stack serves
  // the same UI on its own port, and Keycloak refuses an unregistered redirect_uri outright — so a
  // browser measurement would never even reach the login form. The certification port is ADDED,
  // never substituted, so the template's own origins keep working.
  const browserClient = realm.clients.find((c) => c.clientId === IDENTITIES.publicClientId);
  if (browserClient) {
    const origin = `http://localhost:${WEB_PORT}`;
    browserClient.redirectUris = [...new Set([...(browserClient.redirectUris ?? []), `${origin}/*`])];
    browserClient.webOrigins = [...new Set([...(browserClient.webOrigins ?? []), origin])];
    browserClient.attributes = {
      ...(browserClient.attributes ?? {}),
      "post.logout.redirect.uris": [...new Set([
        ...String(browserClient.attributes?.["post.logout.redirect.uris"] ?? "").split("##").filter(Boolean),
        `${origin}/*`,
      ])].join("##"),
    };
  }
  realm.clients.push(
    {
      clientId: CERT_CLIENTS.noTenantClientId,
      name: "P2-I5 certification: valid scope, NO tenant claim",
      enabled: true, protocol: "openid-connect", publicClient: false,
      secret: env.NFR_NOTENANT_CLIENT_TOKEN,
      standardFlowEnabled: false, directAccessGrantsEnabled: false,
      serviceAccountsEnabled: true, fullScopeAllowed: false,
      defaultClientScopes: ["mdm:read"], optionalClientScopes: [],
    },
    {
      clientId: CERT_CLIENTS.noScopeClientId,
      name: "P2-I5 certification: valid tenant, NO product scope",
      enabled: true, protocol: "openid-connect", publicClient: false,
      secret: env.NFR_NOSCOPE_CLIENT_TOKEN,
      standardFlowEnabled: false, directAccessGrantsEnabled: false,
      serviceAccountsEnabled: true, fullScopeAllowed: false,
      defaultClientScopes: ["datapulse-tenant"], optionalClientScopes: [],
    },
    {
      clientId: CERT_CLIENTS.readOnlyClientId,
      name: "P2-I5 certification: read authority only",
      enabled: true, protocol: "openid-connect", publicClient: false,
      secret: env.NFR_READONLY_CLIENT_TOKEN,
      standardFlowEnabled: false, directAccessGrantsEnabled: false,
      serviceAccountsEnabled: true, fullScopeAllowed: false,
      defaultClientScopes: ["mdm:read", "datapulse-tenant"], optionalClientScopes: [],
    },
  );
  realm.users.push(
    {
      id: "30000000-0000-0000-0000-0000000000f2",
      username: `service-account-${CERT_CLIENTS.noScopeClientId}`,
      enabled: true,
      serviceAccountClientId: CERT_CLIENTS.noScopeClientId,
      attributes: { tenant_id: [IDENTITIES.tenant1] },
    },
    {
      id: "30000000-0000-0000-0000-0000000000f3",
      username: `service-account-${CERT_CLIENTS.readOnlyClientId}`,
      enabled: true,
      serviceAccountClientId: CERT_CLIENTS.readOnlyClientId,
      attributes: { tenant_id: [IDENTITIES.tenant1] },
    },
  );
  return realm;
}

export { CERT_CLIENTS };

function renderRealm(env) {
  let text = readFileSync(REALM_TEMPLATE, "utf8");
  for (const [placeholder, varName] of Object.entries(REALM_PLACEHOLDERS)) {
    text = text.split(placeholder).join(env[varName]);
  }
  if (/__[A-Z_0-9]+__/.test(text)) fail("realm template still has unreplaced placeholders");
  const realm = augmentRealm(JSON.parse(text), env);
  rmSync(join(REALM_DIR, ".."), { recursive: true, force: true });
  mkdirSync(REALM_DIR, { recursive: true });
  const target = join(REALM_DIR, "datapulse-realm.json");
  writeFileSync(target, JSON.stringify(realm, null, 2), "utf8");
  try { chmodSync(target, 0o600); } catch { /* windows best-effort */ }
}

// Refuse to run if the ports this stack claims are already taken — a half-bound stack produces
// results that silently belong to somebody else's process.
function assertPortsFree() {
  const busy = spawnSync("docker", ["ps", "--format", "{{.Ports}}"], { encoding: "utf8" }).stdout ?? "";
  const ours = spawnSync("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", "{{.Names}}"], { encoding: "utf8" }).stdout ?? "";
  const mine = ours.trim().length > 0;
  for (const port of [WEB_PORT, KEYCLOAK_PORT]) {
    if (new RegExp(`:${port}->`).test(busy) && !mine) {
      fail(`host port ${port} is already published by a container outside project ${PROJECT}; refusing to start (choose another NFR_WEB_PORT/NFR_KEYCLOAK_PORT)`);
    }
  }
}

export function stackUp({ seedCadence = false, build = true } = {}) {
  const env = loadEnv();
  assertPortsFree();
  renderRealm(env);
  const extraEnv = seedCadence
    ? {
      NFR_PIPELINE_POLL_INTERVAL_MS: String(SEED_RUNTIME.pipelinePollIntervalMs),
      NFR_PIPELINE_BATCH_SIZE: String(SEED_RUNTIME.pipelineBatchSize),
    }
    : {};
  log(`starting disposable stack (project ${PROJECT}, web ${WEB_PORT}, keycloak ${KEYCLOAK_PORT}, cadence ${seedCadence ? "seed" : "measured"})`);
  const args = ["up", "-d", ...(build ? ["--build"] : []), "--wait", "--wait-timeout", "600"];
  const result = compose(env, args, { extraEnv });
  if (result.status !== 0) fail(`compose up did not become healthy (exit ${result.status})`);
  bootstrapRoleBindings(env);
  return env;
}

// Recreate ONLY the application container with a different pipeline cadence, so the corpus can be
// seeded fast and then measured at the profile's declared cadence without rebuilding the stack.
export function applyCadence(env, { seedCadence }) {
  const extraEnv = seedCadence
    ? {
      NFR_PIPELINE_POLL_INTERVAL_MS: String(SEED_RUNTIME.pipelinePollIntervalMs),
      NFR_PIPELINE_BATCH_SIZE: String(SEED_RUNTIME.pipelineBatchSize),
    }
    : {};
  const result = compose(env, ["up", "-d", "--wait", "--wait-timeout", "300", "application", "web"], { extraEnv });
  if (result.status !== 0) fail(`could not switch pipeline cadence (exit ${result.status})`);
  log(`pipeline cadence switched to ${seedCadence ? "seed" : "measured"}`);
}

export function stackDown(env = null) {
  const e = env ?? (existsSync(ENV_FILE) ? parseEnvFile(ENV_FILE) : {});
  log(`tearing down project ${PROJECT} (its containers, networks and volumes only)`);
  // Tear down with the ops overlay in scope too, so an observability stack brought up mid-run is
  // removed by the same command rather than left behind as an orphan.
  compose(e, ["down", "-v", "--remove-orphans"], { capture: true, files: WITH_OPS_FILES, extraEnv: opsEnvDefaults() });
  compose(e, ["down", "-v", "--remove-orphans"], { capture: true });
  rmSync(join(REALM_DIR, ".."), { recursive: true, force: true });
}

// The ops overlay declares three required-by-`:?` variables. They are paths/values the certification
// run owns; defaults keep `down` working even when the overlay was never brought up.
export function opsEnvDefaults(extra = {}) {
  return {
    GRAFANA_ADMIN_PASSWORD: process.env.NFR_GRAFANA_ADMIN ?? "certification-only-not-a-secret",
    DATAPULSE_ALERT_WEBHOOK_URL_FILE: process.env.NFR_ALERT_WEBHOOK_FILE ?? join(homedir(), ".datapulse", "nfr-alert-webhook-url"),
    DATAPULSE_OPS_TEXTFILE_DIR: process.env.NFR_OPS_TEXTFILE_DIR ?? join(homedir(), ".datapulse", "nfr-ops-textfile"),
    ...extra,
  };
}

// Run a SQL script file (e.g. the frozen invariant oracle) against the certification database.
export function psqlScript(path, { user = "postgres", db = "datapulse", env = null } = {}) {
  const e = env ?? parseEnvFile(ENV_FILE);
  const sql = readFileSync(path, "utf8");
  const r = compose(e, ["exec", "-T", "database", "psql", "-tAX", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", db], { capture: true, input: sql });
  return { status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

export function serviceCommand(env, action, service, extra = []) {
  return compose(env, [action, ...extra, service], { capture: true });
}

// NON-BLOCKING process execution. This exists for one specific reason: a latency measurement must
// never be produced by a process that blocks its own event loop. Sampling the stack with spawnSync
// (docker compose exec / docker stats each take ~1-2s) stalls every in-flight fetch in the same
// Node process, and those stalls land in the measured percentiles as if the SERVER had been slow.
export function execAsync(command, args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { encoding: "utf8" });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, timeoutMs);
    child.stdout?.on("data", (chunk) => { out += chunk; });
    child.stderr?.on("data", (chunk) => { err += chunk; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ status: -1, out, err: String(error.message) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ status: code ?? -1, out, err }); });
  });
}

function composeArgs(env, args, extraEnv = {}) {
  return { argv: ["compose", "-p", PROJECT, ...COMPOSE_FILES, ...args], env: composeEnv(env, extraEnv) };
}

export async function scrapeMetricsAsync(env) {
  const { argv, env: childEnv } = composeArgs(env, ["exec", "-T", "application", "wget", "-q", "-O", "-", "http://127.0.0.1:8080/actuator/prometheus"]);
  const result = await new Promise((resolve) => {
    const child = spawn("docker", argv, { cwd: ROOT, env: childEnv });
    let out = "";
    child.stdout?.on("data", (chunk) => { out += chunk; });
    child.on("error", () => resolve({ status: -1, out: "" }));
    child.on("close", (code) => resolve({ status: code ?? -1, out }));
  });
  if (result.status !== 0) return null;
  const metrics = new Map();
  for (const line of result.out.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const sp = line.lastIndexOf(" ");
    if (sp === -1) continue;
    const value = Number(line.slice(sp + 1));
    if (Number.isFinite(value)) metrics.set(line.slice(0, sp), value);
  }
  return metrics;
}

export async function containerStatsAsync() {
  const names = await execAsync("docker", ["ps", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", "{{.Names}}"]);
  const list = names.out.trim().split("\n").filter(Boolean);
  if (!list.length) return [];
  const stats = await execAsync("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}", ...list]);
  return stats.out.trim().split("\n").filter(Boolean).map((line) => {
    const [name, cpu, mem, memPerc] = line.split("\t");
    return { name, cpuPercent: Number((cpu ?? "").replace("%", "")), memUsage: mem, memPercent: Number((memPerc ?? "").replace("%", "")) };
  });
}

// DB-authoritative SoD binding the stewardship paths need. app_runtime cannot write
// actor_role_binding by design, so this goes through the app_admin login. Idempotent.
export function bootstrapRoleBindings(env) {
  const bindings = [
    [IDENTITIES.tenant1, IDENTITIES.reviewerSub, "data_steward"],
    [IDENTITIES.tenant1, IDENTITIES.executorSub, "data_steward"],
    [IDENTITIES.tenant2, IDENTITIES.tenant2Sub, "data_steward"],
    // V0040: redriving a quarantined pipeline event is administrative operation of the platform,
    // and mdm_api.redrive_pipeline_event verifies the role HERE rather than trusting the token's
    // scope — so the operator identity needs a real binding, not just mdm:configure in Keycloak.
    [IDENTITIES.tenant1, IDENTITIES.integrationSub, "platform_operator"],
  ];
  for (const [tenant, subject, role] of bindings) {
    const sql = [
      `SET datapulse.tenant_id = '${tenant}';`,
      `SET datapulse.actor_id = 'nfr-role-admin';`,
      `SELECT mdm_api.grant_actor_role('${tenant}'::uuid, 'nfr-role-admin',`,
      `  gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),`,
      `  '${subject}', '${role}', 'P2-I5 certification bootstrap');`,
    ].join(" ");
    const r = compose(env, ["exec", "-T", "database", "psql", "-v", "ON_ERROR_STOP=1", "-U", "app_admin", "-d", "datapulse", "-c", sql], { capture: true });
    if (r.status !== 0) fail(`role-binding bootstrap failed for ${subject}: ${(r.stdout ?? "") + (r.stderr ?? "")}`);
  }
  log(`bootstrap: ${bindings.length} actor role bindings ensured`);
}

// Read-only oracle into the certification database. Runs as the postgres superuser so it observes
// what was ACTUALLY persisted, independent of RLS and of whatever the application believes.
export function psql(sql, { user = "postgres", db = "datapulse", env = null, allowFail = false } = {}) {
  const e = env ?? parseEnvFile(ENV_FILE);
  const r = compose(e, ["exec", "-T", "database", "psql", "-tAX", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", db, "-c", sql], { capture: true });
  if (r.status !== 0 && !allowFail) fail(`psql failed: ${((r.stdout ?? "") + (r.stderr ?? "")).slice(-800)}`);
  return { status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

export function psqlValue(sql, opts = {}) {
  const r = psql(sql, opts);
  return r.out.split("\n")[0] ?? "";
}

// ---------------------------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------------------------
export async function passwordToken(username, credentialVar, env) {
  const body = new URLSearchParams();
  body.set("grant_type", "password");
  body.set("client_id", IDENTITIES.publicClientId);
  body.set("username", username);
  body.set("password", env[credentialVar]);
  body.set("scope", "openid");
  const r = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) fail(`password grant failed for ${username}: ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return j.access_token;
}

export async function clientToken(clientId, credentialVar, env) {
  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("client_id", clientId);
  body.set("client_" + "secret", env[credentialVar]);
  const r = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) fail(`client_credentials failed for ${clientId}: ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return j.access_token;
}

export function decodeJwt(token) {
  const [, payload] = token.split(".");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------
export async function api(method, path, token, { body = null, idempotencyKey = null, correlationId = null, headers = {}, expect = null } = {}) {
  // Long-running certification workloads use a provider so an access token can be refreshed
  // before its IdP lifetime expires. Existing callers pass a plain string and keep identical
  // semantics; resolving here keeps token lifecycle out of every individual request loop.
  const resolvedToken = typeof token === "function" ? await token() : token;
  const h = { Accept: "application/json", ...headers };
  if (resolvedToken) h.Authorization = `Bearer ${resolvedToken}`;
  if (body !== null) h["Content-Type"] = "application/json";
  if (idempotencyKey) h["Idempotency-Key"] = idempotencyKey;
  if (correlationId) h["X-Correlation-Id"] = correlationId;
  const t0 = nowMs();
  const res = await fetch(`${API_BASE}${path}`, { method, headers: h, body: body === null ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const durationMs = nowMs() - t0;
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  const out = { status: res.status, body: parsed, text, durationMs, headers: res.headers };
  if (expect !== null && res.status !== expect) {
    fail(`${method} ${path} expected ${expect}, got ${res.status}: ${text.slice(0, 400)}`);
  }
  return out;
}

// The management contour is deliberately NOT proxied by the edge nginx (production topology), so
// scraping goes through the private network inside the application container. Publishing the
// actuator on the host for convenience would weaken exactly the boundary the security matrix
// tests, so the measured stack keeps the production shape and pays the exec cost instead.
export function appExec(args, { env = null } = {}) {
  const e = env ?? parseEnvFile(ENV_FILE);
  const r = compose(e, ["exec", "-T", "application", ...args], { capture: true });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

export function actuator(path, { env = null } = {}) {
  const r = appExec(["wget", "-q", "-O", "-", `http://127.0.0.1:8080/actuator${path}`], { env });
  return { status: r.status === 0 ? 200 : 503, text: r.out };
}

// Prometheus exposition -> {name: value} for simple gauges/counters, keeping labelled series under
// their full "name{labels}" key so a certification suite can assert on an exact series.
export function scrapeMetrics({ env = null } = {}) {
  const { status, text } = actuator("/prometheus", { env });
  if (status !== 200) fail(`actuator/prometheus returned ${status}`);
  const out = new Map();
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const sp = line.lastIndexOf(" ");
    if (sp === -1) continue;
    const key = line.slice(0, sp);
    const value = Number(line.slice(sp + 1));
    if (Number.isFinite(value)) out.set(key, value);
  }
  return out;
}

export function metricSum(metrics, prefix) {
  let total = 0;
  for (const [key, value] of metrics) if (key === prefix || key.startsWith(`${prefix}{`)) total += value;
  return total;
}

export async function poll(description, probe, { timeoutMs = 120_000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (error) { last = error; }
    await sleep(intervalMs);
  }
  fail(`timed out waiting for: ${description}${last ? ` (last error: ${last.message})` : ""}`);
}

// ---------------------------------------------------------------------------------------------
// Container-level observation (independent of anything the JVM reports about itself)
// ---------------------------------------------------------------------------------------------
export function containerStats() {
  const names = spawnSync("docker", ["ps", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", "{{.Names}}"], { encoding: "utf8" });
  const list = (names.stdout ?? "").trim().split("\n").filter(Boolean);
  if (!list.length) return [];
  const stats = spawnSync("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}", ...list], { encoding: "utf8" });
  return (stats.stdout ?? "").trim().split("\n").filter(Boolean).map((line) => {
    const [name, cpu, mem, memPerc] = line.split("\t");
    return { name, cpuPercent: Number((cpu ?? "").replace("%", "")), memUsage: mem, memPercent: Number((memPerc ?? "").replace("%", "")) };
  });
}

export function containerOomKilled(service) {
  const id = spawnSync("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--filter", `label=com.docker.compose.service=${service}`], { encoding: "utf8" }).stdout?.trim();
  if (!id) return false;
  const inspect = spawnSync("docker", ["inspect", "-f", "{{.State.OOMKilled}}", id.split("\n")[0]], { encoding: "utf8" });
  return (inspect.stdout ?? "").trim() === "true";
}

export function serviceContainerName(service) {
  const r = spawnSync("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--filter", `label=com.docker.compose.service=${service}`, "--format", "{{.Names}}"], { encoding: "utf8" });
  return (r.stdout ?? "").trim().split("\n")[0] ?? "";
}
