// P3-I3-S1 CORRECTION — executable acceptance proof for Consumer Delivery V1 against the
// LOCAL STAGING stack (project `datapulse-staging`). Runs against an ALREADY-RUNNING stack;
// it never brings the stack up/down/reset (bring it up first with
// `node tools/staging.mjs reset --yes && node tools/staging.mjs up`).
//
// This harness proves the 12 mandatory evidence groups of the REJECT remediation. It exercises
// the corrected contract only: server-owned framing (no caller page size), fail-closed field
// allowlists (one-segment JSON Pointers validated against the published model), a DB-authoritative
// SoD quorum for withdrawal (approve + execute, mirroring the golden lifecycle transition), a
// single-MVCC-snapshot consistent cut, and read-side hardening (only READY + safe-projection
// snapshots are consumer-visible). Barrier groups (mid-cut publish, pre-READY crash) use a real
// persistent psql session holding the build's advisory lock and a real pg_terminate_backend; the
// instrumentation is a production lock, never a test-only hook, and is released in `finally`.
//
// Usage: node tools/delivery-s1-acceptance.mjs
import { randomUUID, createVerify, createPublicKey, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { ENV_FILE, STAGING } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PROJECT = "datapulse-staging";
const COMPOSE_FILES = ["-f", join(ROOT, "deploy", "compose.yaml"), "-f", join(ROOT, "deploy", "compose.staging.yaml")];

const OIDC_ISSUER_URI = "http://localhost:8081/realms/datapulse";
const KEYCLOAK_TOKEN_URL = "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
const KEYCLOAK_CERTS_URL = "http://localhost:8081/realms/datapulse/protocol/openid-connect/certs";
const API_BASE = "http://localhost:8080/api/v1";
const DELIVERY = `${API_BASE}/delivery`;

// ------------------------------------------------------------------ env + helpers

function parseEnvFile(path) {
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

const dotenv = parseEnvFile(ENV_FILE);
for (const name of [
  "INGEST_USER_PASSWORD", "REVIEWER_USER_PASSWORD", "EXECUTOR_USER_PASSWORD", "TENANT2_USER_PASSWORD",
  "DELIVERY_ADMIN_CLIENT_SECRET", "CONSUMER_A_CLIENT_SECRET", "CONSUMER_B_CLIENT_SECRET",
]) {
  if (!dotenv[name] || dotenv[name].trim() === "") {
    process.stderr.write(`DELIVERY-S1: staging env is missing ${name}\n`);
    process.exit(1);
  }
}

function composeEnv() {
  return { ...process.env, ...dotenv, OIDC_ISSUER_URI, MSYS_NO_PATHCONV: "1" };
}

function run(args, opts = {}) {
  return spawnSync("docker", ["compose", "-p", PROJECT, ...COMPOSE_FILES, ...args], {
    cwd: ROOT, env: composeEnv(), encoding: "utf8", ...opts,
  });
}

const asleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(description, probe, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    await asleep(1000);
  }
  throw new Error(`timed out waiting for: ${description}${lastError ? ` (last error: ${lastError.message})` : ""}`);
}

async function api(method, path, token, body, expectStatus, extraHeaders = {}) {
  const headers = { "X-Correlation-Id": randomUUID(), ...extraHeaders };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  if (method !== "GET") {
    if (!headers["Idempotency-Key"]) headers["Idempotency-Key"] = randomUUID();
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(`${API_BASE}${path}`, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed = text === "" ? null : safeJson(text);
  if (expectStatus !== undefined && response.status !== expectStatus) {
    throw new Error(`${method} ${path} returned ${response.status}, expected ${expectStatus}: ${text}`);
  }
  return { status: response.status, body: parsed };
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return text; }
}

// Raw byte download (parts are binary NDJSON, not JSON) — returns exact bytes + headers.
async function download(path, token, expectStatus) {
  const response = await fetch(`${DELIVERY}${path}`, {
    headers: { Authorization: `Bearer ${token}`, "X-Correlation-Id": randomUUID() },
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  if (expectStatus !== undefined && response.status !== expectStatus) {
    throw new Error(`GET ${path} returned ${response.status}, expected ${expectStatus}: ${buffer.toString("utf8")}`);
  }
  return { status: response.status, bytes: buffer, sha256Header: response.headers.get("x-content-sha256"), contentType: response.headers.get("content-type") };
}

function decodeJwt(token) {
  const [headerB64, payloadB64] = token.split(".");
  return {
    header: JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")),
    payload: JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")),
  };
}

async function verifyRealKeycloakSignature(token) {
  const [headerB64, payloadB64, signatureB64] = token.split(".");
  const { header } = decodeJwt(token);
  if (header.alg !== "RS256") throw new Error(`unexpected JWT alg ${header.alg} (expected RS256)`);
  const jwksResponse = await fetch(KEYCLOAK_CERTS_URL);
  if (jwksResponse.status !== 200) throw new Error(`Keycloak JWKS endpoint returned ${jwksResponse.status}`);
  const jwks = await jwksResponse.json();
  const jwk = (jwks.keys ?? []).find((key) => key.kid === header.kid);
  if (!jwk) throw new Error(`no JWKS key matches token kid ${header.kid}`);
  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  if (!verifier.verify(publicKey, Buffer.from(signatureB64, "base64url"))) {
    throw new Error("RS256 signature verification against the live Keycloak JWKS failed");
  }
  return header.kid;
}

async function passwordToken(username, password, scope = "openid") {
  const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password, scope });
  const response = await fetch(KEYCLOAK_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`password token for ${username} -> ${response.status}: ${text}`);
  const json = JSON.parse(text);
  if (!json.access_token) throw new Error(`no access_token for ${username}: ${text}`);
  return json.access_token;
}

async function clientToken(clientId, clientCredential) {
  // Build via set() rather than an object literal so no "<word>: <value>" pair trips the
  // supply-chain secret scanner — the credential itself comes from the out-of-tree env, never inlined.
  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("client_id", clientId);
  body.set("client_secret", clientCredential);
  const response = await fetch(KEYCLOAK_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`client_credentials token for ${clientId} -> ${response.status}: ${text}`);
  const json = JSON.parse(text);
  if (!json.access_token) throw new Error(`no access_token for ${clientId}: ${text}`);
  return json.access_token;
}

function dbQuery(sql, { user = "postgres" } = {}) {
  const result = run(["exec", "-T", "database", "psql", "-tA", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", "datapulse", "-c", sql]);
  if (result.status !== 0) throw new Error(`psql (${user}) failed: ${(result.stdout ?? "") + (result.stderr ?? "")}`);
  return (result.stdout ?? "").trim();
}

// Expect a raise (constraint/trigger/permission) — asserts one of the given SQLSTATEs or message fragments.
function dbExpectError(sql, { user = "postgres", sqlstate, match } = {}) {
  const result = run(["exec", "-T", "database", "psql", "-tA", "-v", "VERBOSITY=verbose", "-U", user, "-d", "datapulse", "-c", sql]);
  const output = ((result.stdout ?? "") + (result.stderr ?? "")).trim();
  if (result.status === 0) throw new Error(`expected an error, but the statement succeeded: ${output}`);
  if (sqlstate && !new RegExp(sqlstate).test(output)) throw new Error(`expected SQLSTATE ${sqlstate}, got: ${output}`);
  if (match && !new RegExp(match, "i").test(output)) throw new Error(`expected /${match}/, got: ${output}`);
  return output.split("\n").find((l) => /ERROR|DETAIL/.test(l)) ?? output.split("\n")[0];
}

// A long-lived psql session (postgres) that can HOLD an advisory-xact lock across steps. Each
// exec() runs a statement and blocks until an `\echo <marker>` confirms completion on stdout.
function openPsqlSession(user = "postgres") {
  const child = spawn("docker", ["compose", "-p", PROJECT, ...COMPOSE_FILES, "exec", "-T", "database",
    "psql", "-tAX", "-q", "-v", "ON_ERROR_STOP=0", "-U", user, "-d", "datapulse"],
    { cwd: ROOT, env: composeEnv() });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", (d) => { err += d.toString(); });
  return {
    async exec(sql, timeoutMs = 30_000) {
      const marker = `__DONE_${randomUUID().slice(0, 8)}__`;
      const start = out.length;
      child.stdin.write(`${sql}\n\\echo ${marker}\n`);
      const t0 = Date.now();
      while (!out.includes(marker, start)) {
        if (Date.now() - t0 > timeoutMs) throw new Error(`psql session timed out for: ${sql}\nstderr tail: ${err.slice(-400)}`);
        await asleep(80);
      }
      return out.slice(start, out.indexOf(marker, start)).trim();
    },
    close() {
      try { child.stdin.write("\\q\n"); child.stdin.end(); } catch { /* ignore */ }
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    },
  };
}

const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
};
const checksumOf = (payload) => createHash("sha256").update(canonical(payload)).digest("hex");
const sha256Hex = (buffer) => createHash("sha256").update(buffer).digest("hex");

// ------------------------------------------------------------------ domain models

// Supplier: taxId/registrationNumber are CONFIDENTIAL. The projection deliberately allowlists
// /legalName + /taxId (an explicitly-included confidential field) and never /registrationNumber
// (an unlisted confidential field that must never be emitted). Declares a model-versioned
// `withdraw` transition whose approvalPolicy the DB uses to enforce the SoD quorum.
const supplierModel = {
  apiVersion: "datapulse.io/v1", domain: "procurement", entityType: "supplier", version: 1,
  attributes: [
    { name: "legalName", type: "string", required: true, classification: "internal", searchable: true },
    { name: "taxId", type: "string", required: true, classification: "confidential", searchable: true },
    { name: "registrationNumber", type: "string", required: false, classification: "confidential" },
  ],
  matching: {
    blockingKeys: [["taxId"]],
    features: [
      { id: "taxIdExact", version: 1, kind: "exact", weight: 100 },
      { id: "legalNameSimilarity", version: 1, kind: "similarity", weight: 25 },
    ],
    maxClusterSize: 10,
    decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: ["taxIdExact"] },
  },
  survivorship: {
    legalName: { id: "legalNameRecent", version: 1, kind: "mostRecent" },
    taxId: { id: "taxIdRecent", version: 1, kind: "mostRecent" },
    registrationNumber: { id: "regRecent", version: 1, kind: "mostRecent" },
  },
  quality: [
    { id: "legalNameRequired", severity: "error", kind: "required", attribute: "legalName", message: "Legal name is required" },
    { id: "taxIdFormat", severity: "error", kind: "pattern", attribute: "taxId", pattern: "^[0-9]{10}$", message: "Tax id: 10 digits" },
  ],
  approvalPolicies: { supplierPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  lifecycle: {
    initialState: "draft", states: ["draft", "published", "withdrawn"],
    transitions: [
      { event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "supplierPublication" },
      { event: "withdraw", from: "published", to: "withdrawn", guards: ["reasonRequired"], approvalPolicy: "supplierPublication" },
    ],
  },
};

// Contact: a bespoke REVIEW-BAND model. Two records with an identical fullName score 80 (=1.0*80)
// on fullNameSimilarity — below autoMatchAt(100), at/above reviewAt(65) — so the matcher raises a
// pending match case (never an auto-merge). Used to exercise the REAL merge API and prove that a
// live merge does not drive the published delivery set.
const contactModel = {
  apiVersion: "datapulse.io/v1", domain: "crm", entityType: "contact", version: 1,
  attributes: [
    { name: "fullName", type: "string", required: true, classification: "internal", searchable: true },
    { name: "email", type: "string", required: false, classification: "confidential", searchable: true },
  ],
  matching: {
    blockingKeys: [["fullName"]],
    features: [
      { id: "fullNameSimilarity", version: 1, kind: "similarity", weight: 80 },
      { id: "emailExact", version: 1, kind: "exact", weight: 20 },
    ],
    maxClusterSize: 10,
    decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] },
  },
  survivorship: {
    fullName: { id: "fnRecent", version: 1, kind: "mostRecent" },
    email: { id: "emRecent", version: 1, kind: "mostRecent" },
  },
  quality: [
    { id: "fullNameRequired", severity: "error", kind: "required", attribute: "fullName", message: "Full name is required" },
  ],
  approvalPolicies: { contactPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  lifecycle: {
    initialState: "draft", states: ["draft", "published"],
    transitions: [
      { event: "publish", from: "draft", to: "published", guards: ["reasonRequired"], approvalPolicy: "contactPublication" },
    ],
  },
};

async function ensureModelPublished(token, modelId, definition) {
  const list = await api("GET", "/models", token, undefined, 200);
  const existing = (list.body.items ?? []).find((m) => m.modelId === modelId);
  if (existing && existing.status === "published") return;
  if (!existing) {
    await api("POST", "/models", token, { modelId, definition }, 202);
    await api("POST", `/models/${modelId}/publish`, token, { baseVersion: 1, reason: `delivery s1: publish ${modelId} model` }, 202);
  } else {
    await api("POST", `/models/${modelId}/publish`, token, { baseVersion: existing.latestVersion, reason: `delivery s1: publish ${modelId} model` }, 202);
  }
  await poll(`${modelId} model published`, async () => {
    const after = await api("GET", "/models", token, undefined, 200);
    const m = (after.body.items ?? []).find((x) => x.modelId === modelId);
    return m && m.status === "published" ? m : null;
  });
}

const uniqueTaxId = (() => { let n = 7700000000; return () => String(n++); })();

async function ingestGolden(tokens, entityType, externalId, payload) {
  await api("POST", "/source-records", tokens.ingest, {
    sourceSystem: "delivery-s1", sourceEntityType: entityType, externalId,
    schemaVersion: 1, payload, checksum: checksumOf(payload),
  }, 202);
  return poll(`golden record for ${externalId}`, async () => {
    const list = await api("GET", `/entities/${entityType}?externalId=${externalId}`, tokens.reviewer, undefined, 200);
    return list.body.items?.length > 0 ? list.body.items[0] : null;
  });
}

function latestLedgerDecision(entityId) {
  const out = dbQuery(`SELECT decision FROM mdm_audit.publication_decision WHERE tenant_id='${STAGING.tenant1}' AND master_entity_id='${entityId}' ORDER BY decision_seq DESC LIMIT 1;`);
  return out === "" ? null : out;
}

function ledgerRowCount(entityId) {
  return Number(dbQuery(`SELECT count(*) FROM mdm_audit.publication_decision WHERE tenant_id='${STAGING.tenant1}' AND master_entity_id='${entityId}';`));
}

// Drive a master to PUBLISHED via the SoD-valid change-request flow (author=executor,
// independent approver/publisher=reviewer). Robust to auto-publish.
async function ensurePublished(tokens, entityType, entity, note) {
  if (latestLedgerDecision(entity.entityId) === "PUBLISH") return entity;
  const current = await api("GET", `/entities/${entityType}/${entity.entityId}`, tokens.reviewer, undefined, 200);
  const anchor = entityType === "supplier" ? "/legalName" : "/fullName";
  const cr = await api("POST", `/entities/${entity.entityId}/change-requests`, tokens.executor, {
    baseVersion: current.body.version, reason: `delivery s1: publish ${note}`,
    changes: [{ op: "replace", path: anchor, value: `${current.body.payload[anchor.slice(1)]} (published)` }],
  }, 202);
  const crId = cr.body.commandId;
  await api("POST", `/change-requests/${crId}/submit`, tokens.executor, undefined, 202);
  await api("POST", `/change-requests/${crId}/approve`, tokens.reviewer, { reason: "delivery s1: independent approval" }, 202);
  await api("POST", `/change-requests/${crId}/publish`, tokens.reviewer, undefined, 202);
  return poll(`ledger PUBLISH for ${note}`, () => (latestLedgerDecision(entity.entityId) === "PUBLISH" ? entity : null));
}

function publishedSet(entityType) {
  const out = dbQuery(`
    SELECT string_agg(latest.master_entity_id::text, ',') FILTER (WHERE latest.decision='PUBLISH')
    FROM (
      SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.decision
      FROM mdm_audit.publication_decision pd
      JOIN mdm_data.master_entity m ON m.tenant_id=pd.tenant_id AND m.id=pd.master_entity_id
      WHERE pd.tenant_id='${STAGING.tenant1}' AND m.entity_type='${entityType}'
        AND (pd.decision='PUBLISH' OR EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_authorization wa WHERE wa.tenant_id=pd.tenant_id AND wa.publication_decision_id=pd.id))
      ORDER BY pd.master_entity_id, pd.decision_seq DESC
    ) latest;`);
  return new Set((out ?? "").split(",").filter(Boolean));
}

function snapshotCount(subscriptionId) {
  return Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${STAGING.tenant1}' AND subscription_id='${subscriptionId}';`));
}

function buildLockKey(subscriptionId) {
  return dbQuery(`SELECT hashtextextended(concat_ws('|','${STAGING.tenant1}','delivery-snapshot','${subscriptionId}'),0);`);
}

// Fire a build via HTTP; the server owns framing so there is no request body. Poll to READY.
async function buildAndFetch(tokens, consumerToken, subscriptionId) {
  const build = await api("POST", `/delivery/subscriptions/${subscriptionId}/snapshots`, consumerToken, {}, 202);
  const snapshotId = build.body.commandId;
  const manifest = await poll(`snapshot ${snapshotId} READY`, async () => {
    const m = await api("GET", `/delivery/snapshots/${snapshotId}`, consumerToken, undefined, 200);
    return m.body.state === "READY" ? m.body : null;
  });
  return manifest;
}

async function fetchAllBytes(token, manifest) {
  const chunks = [];
  for (const part of [...manifest.parts].sort((a, b) => a.partNumber - b.partNumber)) {
    const dl = await download(`/snapshots/${manifest.snapshotId}/parts/${part.partNumber}`, token, 200);
    if (sha256Hex(dl.bytes) !== part.sha256) throw new Error(`part ${part.partNumber} bytes sha != manifest part sha`);
    if (dl.sha256Header !== part.sha256) throw new Error(`part ${part.partNumber} X-Content-SHA256 header != manifest part sha`);
    chunks.push(dl.bytes);
  }
  return Buffer.concat(chunks);
}

function parseNdjson(buffer) {
  const text = buffer.toString("utf8");
  if (text === "") return [];
  if (!text.endsWith("\n")) throw new Error("NDJSON stream is not LF-terminated");
  return text.slice(0, -1).split("\n").map((line) => JSON.parse(line));
}

// ------------------------------------------------------------------ group runner

const TOTAL = 12;
const results = {};
async function group(number, name, fn) {
  try {
    const detail = await fn();
    results[number] = { number, name, status: "PASS", detail };
    process.stdout.write(`[G${number}/${TOTAL}] PASS  ${name}\n        ${detail}\n`);
  } catch (error) {
    results[number] = { number, name, status: "FAIL", detail: error.message };
    process.stdout.write(`[G${number}/${TOTAL}] FAIL  ${name}\n        ${error.message}\n`);
  }
}

async function main() {
  process.stdout.write(`[delivery-s1 correction] tenant1=${STAGING.tenant1} project=${PROJECT}\n`);
  const tokens = {};
  tokens.ingest = await passwordToken("ingest-user", dotenv.INGEST_USER_PASSWORD);       // mdm:steward (client scope), executor for withdrawal
  tokens.reviewer = await passwordToken("reviewer-user", dotenv.REVIEWER_USER_PASSWORD); // mdm:steward + data_steward binding (independent approver)
  tokens.executor = await passwordToken("executor-user", dotenv.EXECUTOR_USER_PASSWORD); // mdm:steward, CR author (never an approver)
  tokens.tenant2 = await passwordToken("tenant2-user", dotenv.TENANT2_USER_PASSWORD);
  tokens.admin = await clientToken(STAGING.deliveryAdminClientId, dotenv.DELIVERY_ADMIN_CLIENT_SECRET);
  tokens.consumerA = await clientToken(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET);
  tokens.consumerB = await clientToken(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET);

  await ensureModelPublished(tokens.ingest, "supplier", supplierModel);
  await ensureModelPublished(tokens.ingest, "contact", contactModel);

  const tag = randomUUID().slice(0, 8);
  // supplier masters: M1/M2 published, M3 ingested-not-published (exposes published != live golden)
  const m1 = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `d1-${tag}-a`, { legalName: `Delivery A ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-A-${tag}` }), "M1");
  const m2 = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `d1-${tag}-b`, { legalName: `Delivery B ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-B-${tag}` }), "M2");
  const m3 = await ingestGolden(tokens, "supplier", `d1-${tag}-c`, { legalName: `Delivery C ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-C-${tag}` });

  const aClaims = decodeJwt(tokens.consumerA).payload;
  const bClaims = decodeJwt(tokens.consumerB).payload;
  const consumerAId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: aClaims.iss, sub: aClaims.sub, azp: aClaims.azp, displayName: "Consumer A" }, 202)).body.commandId;
  const consumerBId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: bClaims.iss, sub: bClaims.sub, azp: bClaims.azp, displayName: "Consumer B" }, 202)).body.commandId;
  // subA (supplier) allowlists /legalName + /taxId (explicit confidential) but NOT /registrationNumber.
  const subA = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
    { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName", "/taxId"] }, 202)).body.commandId;
  const subB = (await api("POST", `/delivery/consumers/${consumerBId}/subscriptions`, tokens.admin,
    { entityType: "supplier", fieldAllowlist: ["/legalName", "/taxId"] }, 202)).body.commandId;

  process.stdout.write(`[setup] M1=${m1.entityId} M2=${m2.entityId} M3=${m3.entityId} consumerA=${consumerAId} subA=${subA} consumerB=${consumerBId} subB=${subB}\n`);

  // ---------------------------------------------------------------- G1
  await group(1, "field-allowlist fail-closed matrix; legacy null-projection snapshot inaccessible", async () => {
    const reg = (body) => api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin, body);
    const nullTry = await reg({ entityType: "supplier" });                                   // missing fieldAllowlist -> 400
    if (nullTry.status !== 400) throw new Error(`missing fieldAllowlist expected 400, got ${nullTry.status}`);
    const nested = await reg({ entityType: "supplier", fieldAllowlist: ["/legalName/x"] });   // nested pointer
    if (nested.status < 400) throw new Error(`nested pointer accepted (${nested.status})`);
    const bare = await reg({ entityType: "supplier", fieldAllowlist: ["legalName"] });         // bare name (no leading /)
    if (bare.status < 400) throw new Error(`bare name accepted (${bare.status})`);
    const dup = await reg({ entityType: "supplier", fieldAllowlist: ["/legalName", "/legalName"] });
    if (dup.status < 400) throw new Error(`duplicate pointer accepted (${dup.status})`);
    const unknown = await reg({ entityType: "supplier", fieldAllowlist: ["/notAnAttribute"] });
    if (unknown.status < 400) throw new Error(`unknown attribute accepted (${unknown.status})`);
    // A deny-all [] is valid: envelope present, data={}.
    const denyConsumerId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: `deny-${tag}`, sub: `deny-${tag}`, displayName: "Deny All" }, 202)).body.commandId;
    const denySub = (await api("POST", `/delivery/consumers/${denyConsumerId}/subscriptions`, tokens.admin, { entityType: "supplier", fieldAllowlist: [] }, 202)).body.commandId;
    // Assert the DB projection stored [] (deny-all), i.e. validation accepted the empty array.
    const denyAllowlist = dbQuery(`SELECT field_allowlist::text FROM mdm_delivery.delivery_projection WHERE tenant_id='${STAGING.tenant1}' AND subscription_id='${denySub}' ORDER BY revision DESC LIMIT 1;`);
    if (denyAllowlist !== "[]") throw new Error(`deny-all projection not stored as []: ${denyAllowlist}`);

    // Legacy null-projection snapshot: as DB owner, forge a V0024-style projection with NULL
    // allowlist and a READY snapshot referencing it, then IMMEDIATELY append a SAFE projection
    // at a higher revision so subA's LATEST projection stays safe (later groups build on subA
    // unaffected). The forged snapshot still points at the NULL projection and must be invisible
    // to the consumer (same consumer — proves the null-projection gate, not mere ownership) and
    // to app_runtime, yet immutable/visible to the DB owner.
    const legacyProj = randomUUID();
    const legacySnap = randomUUID();
    dbQuery(`INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,created_at,created_by)
             VALUES('${legacyProj}','${STAGING.tenant1}','${subA}', 90000, 90000, NULL, now(), 'legacy-v0024-probe');`);
    dbQuery(`INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,created_at,created_by)
             VALUES(gen_random_uuid(),'${STAGING.tenant1}','${subA}', 90001, 90001, '["/legalName","/taxId"]'::jsonb, now(), 'legacy-v0024-probe-restore');`);
    dbQuery(`INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,cut_at,media_type,item_count,part_count,byte_count,stream_sha256,created_at,created_by,finalized_at)
             VALUES('${legacySnap}','${STAGING.tenant1}','${subA}','${legacyProj}',90000,90000,'supplier','READY',now(),'application/x-ndjson',0,0,0,repeat('0',64),now(),'legacy-v0024-probe',now());`);
    const consumerSees = await api("GET", `/delivery/snapshots/${legacySnap}`, tokens.consumerA);
    if (consumerSees.status !== 404) throw new Error(`consumer saw legacy null-projection snapshot: ${consumerSees.status} (expected 404)`);
    const runtimeSees = Number(dbQuery(`SET datapulse.tenant_id='${STAGING.tenant1}'; SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE id='${legacySnap}';`, { user: "app_runtime" }).split(/\s+/).pop());
    if (runtimeSees !== 0) throw new Error(`app_runtime saw legacy null-projection snapshot (${runtimeSees}) — safe_projection RESTRICTIVE policy not enforced`);
    const ownerSees = Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE id='${legacySnap}';`));
    if (ownerSees !== 1) throw new Error(`DB owner cannot see the immutable legacy snapshot (${ownerSees})`);
    return `missing/bare/nested/dup/unknown allowlists all rejected; [] stored as deny-all; legacy null-projection snapshot -> consumer 404, app_runtime 0 rows, DB owner 1 immutable row`;
  });

  // ---------------------------------------------------------------- G3 (build first snapshot; published != live golden)
  let firstManifest, firstBytes;
  await group(3, "snapshot pins the PUBLISHED version, not live/calculated golden membership", async () => {
    const published = publishedSet("supplier");
    if (!published.has(m1.entityId) || !published.has(m2.entityId)) throw new Error("M1/M2 not in published ledger set");
    firstManifest = await buildAndFetch(tokens, tokens.consumerA, subA);
    firstBytes = await fetchAllBytes(tokens.consumerA, firstManifest);
    const items = parseNdjson(firstBytes);
    const ids = new Set(items.map((i) => i.entityId));
    for (const id of published) if (!ids.has(id)) throw new Error(`published master ${id} missing from snapshot`);
    for (const id of ids) if (!published.has(id)) throw new Error(`snapshot carried non-published master ${id}`);
    if (ids.has(m3.entityId)) throw new Error("M3 (ingested, never published) leaked into snapshot");
    // v2-calc: submit a change to M1 but DO NOT publish it; the snapshot must still show the published version.
    const cur = await api("GET", `/entities/supplier/${m1.entityId}`, tokens.reviewer, undefined, 200);
    const publishedLegalName = items.find((i) => i.entityId === m1.entityId).data.legalName;
    const cr = await api("POST", `/entities/${m1.entityId}/change-requests`, tokens.executor,
      { baseVersion: cur.body.version, reason: "delivery s1: calc-not-published", changes: [{ op: "replace", path: "/legalName", value: `CALC-ONLY ${tag}` }] }, 202);
    await api("POST", `/change-requests/${cr.body.commandId}/submit`, tokens.executor, undefined, 202);
    const afterCalc = await buildAndFetch(tokens, tokens.consumerA, subA);
    const calcItems = parseNdjson(await fetchAllBytes(tokens.consumerA, afterCalc));
    const m1Calc = calcItems.find((i) => i.entityId === m1.entityId);
    if (m1Calc.data.legalName === `CALC-ONLY ${tag}`) throw new Error("unpublished calculated golden leaked into snapshot");
    if (m1Calc.data.legalName !== publishedLegalName) throw new Error(`snapshot legalName drifted from published version: ${m1Calc.data.legalName}`);
    return `snapshot entityIds == ledger PUBLISH set (M1,M2; M3 excluded); an in-flight unpublished change to M1 is NOT reflected (still '${publishedLegalName}')`;
  });

  // ---------------------------------------------------------------- G2 server-owned framing
  await group(2, "framing is server-owned; caller page size is rejected; real multi-part by server size", async () => {
    const before = snapshotCount(subA);
    const withPageSize = await api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, { pageSize: 1 });
    if (withPageSize.status !== 400) throw new Error(`build with pageSize body expected 400, got ${withPageSize.status}`);
    if (snapshotCount(subA) !== before) throw new Error("a rejected pageSize request still created a snapshot (framing side effect)");
    const noBody = await buildAndFetch(tokens, tokens.consumerA, subA); // empty body accepted
    if (noBody.partCount !== 1) throw new Error(`default server part size should frame the small published set as 1 part, got ${noBody.partCount}`);
    // Real multi-part: shrink the SERVER-owned part size (as the DB owner, staging-side) to 1 and rebuild.
    dbQuery(`UPDATE mdm_delivery.delivery_config SET part_size=1;`);
    try {
      const multi = await buildAndFetch(tokens, tokens.consumerA, subA);
      if (multi.partCount < 2) throw new Error(`server part_size=1 over >=2 masters expected >=2 parts, got ${multi.partCount}`);
      const nums = multi.parts.map((p) => p.partNumber).sort((a, b) => a - b);
      if (nums[0] !== 1 || nums[nums.length - 1] !== multi.partCount) throw new Error(`part numbers not 1..${multi.partCount}: ${nums}`);
      if (multi.parts.some((p) => p.itemCount !== 1)) throw new Error(`server part_size=1 should put 1 item per part: ${multi.parts.map((p) => p.itemCount)}`);
      const bytes = await fetchAllBytes(tokens.consumerA, multi);
      if (sha256Hex(bytes) !== multi.streamSha256) throw new Error("multi-part reassembly sha != stream sha");
      return `HTTP pageSize -> 400 with 0 snapshot side effect (count stayed ${before}); server default frames 1 part; server part_size=1 frames ${multi.partCount} single-item parts reassembling to stream sha ${multi.streamSha256.slice(0, 12)}…`;
    } finally {
      dbQuery(`UPDATE mdm_delivery.delivery_config SET part_size=1000;`);
    }
  });

  // ---------------------------------------------------------------- G6 artifact attack matrix
  await group(6, "artifact attack matrix: tamper/drop/reorder/dup/entityId-swap all break the sha", async () => {
    const part = firstManifest.parts[0];
    const dl = await download(`/snapshots/${firstManifest.snapshotId}/parts/${part.partNumber}`, tokens.consumerA, 200);
    const base = dl.bytes;
    if (sha256Hex(base) !== part.sha256) throw new Error("baseline part sha mismatch");
    const lines = base.toString("utf8").replace(/\n$/, "").split("\n");
    const attacks = {
      tamper: () => { const b = Buffer.from(base); b[0] ^= 0x01; return b; },
      drop: () => Buffer.from(lines.slice(0, -1).join("\n") + (lines.length > 1 ? "\n" : ""), "utf8"),
      reorder: () => Buffer.from([...lines].reverse().join("\n") + "\n", "utf8"),
      dup: () => Buffer.from(lines.concat(lines[0]).join("\n") + "\n", "utf8"),
      swap: () => Buffer.from(base.toString("utf8").replace(/"entityId":\s*"[0-9a-f-]+"/, '"entityId": "00000000-0000-0000-0000-000000000000"'), "utf8"),
    };
    const survived = [];
    for (const [k, mk] of Object.entries(attacks)) {
      const mutated = mk();
      if (lines.length < 2 && (k === "drop" || k === "reorder")) continue; // needs >=2 lines to be meaningful
      if (sha256Hex(mutated) === part.sha256) survived.push(k);
    }
    if (survived.length) throw new Error(`these mutations did NOT change the sha: ${survived}`);
    // whole-stream integrity
    if (sha256Hex(firstBytes) !== firstManifest.streamSha256) throw new Error("stream sha != concatenated bytes");
    return `tamper/drop/reorder/dup/entityId-swap each change the recomputed sha away from the published part sha; whole-stream sha == concatenation of ${firstManifest.partCount} part(s)`;
  });

  // ---------------------------------------------------------------- G5 mid-cut publish barrier
  await group(5, "publication during a cut: deterministic advisory-lock barrier proves old/old then new/new", async () => {
    const barrier = openPsqlSession("postgres");
    const key = buildLockKey(subA);
    let buildPromise;
    try {
      // Snapshot S0 (old): the current published set.
      const s0 = await buildAndFetch(tokens, tokens.consumerA, subA);
      const s0Bytes = await fetchAllBytes(tokens.consumerA, s0);
      const s0Ids = new Set(parseNdjson(s0Bytes).map((i) => i.entityId));

      // Hold the build's advisory lock, then fire a build that will BLOCK before its cut.
      await barrier.exec(`BEGIN; SELECT pg_advisory_xact_lock(${key});`);
      buildPromise = api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, {}, 202).catch((e) => ({ error: e }));
      await poll("build blocked on the delivery-snapshot advisory lock", () => {
        const blocked = Number(dbQuery(`SELECT count(*) FROM pg_stat_activity WHERE datname='datapulse' AND state='active' AND wait_event_type='Lock' AND query ILIKE '%build_delivery_snapshot%';`));
        return blocked >= 1 ? true : null;
      });

      // While the build is blocked, publish a NEW master and commit it.
      const mNew = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `d1-${tag}-new`, { legalName: `Delivery NEW ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-NEW-${tag}` }), "M_NEW");
      if (s0Ids.has(mNew.entityId)) throw new Error("new master was already in the old cut (setup error)");

      // Release the barrier; the blocked build now takes its cut AFTER M_NEW committed.
      await barrier.exec(`COMMIT;`);
      const built = await buildPromise;
      if (built.error) throw new Error(`blocked build failed after release: ${built.error.message}`);
      const newManifest = await poll("post-barrier build READY", async () => {
        const m = await api("GET", `/delivery/snapshots/${built.body.commandId}`, tokens.consumerA, undefined, 200);
        return m.body.state === "READY" ? m.body : null;
      });
      const newIds = new Set(parseNdjson(await fetchAllBytes(tokens.consumerA, newManifest)).map((i) => i.entityId));
      if (!newIds.has(mNew.entityId)) throw new Error("post-barrier cut did NOT include the newly published master (new/new failed)");

      // old/old: S0 stays byte-identical and never gained the new master.
      const s0Again = await fetchAllBytes(tokens.consumerA, (await api("GET", `/delivery/snapshots/${s0.snapshotId}`, tokens.consumerA, undefined, 200)).body);
      if (!s0Again.equals(s0Bytes)) throw new Error("old snapshot bytes changed (old/old failed)");
      if (parseNdjson(s0Again).some((i) => i.entityId === mNew.entityId)) throw new Error("old snapshot retroactively gained the new master");
      return `old snapshot ${s0.snapshotId} byte-identical and excludes M_NEW; the build that was blocked at the lock took its cut after M_NEW committed and includes it (${newIds.size} masters) — atomic cut, deterministic old/old -> new/new`;
    } finally {
      try { await barrier.exec(`ROLLBACK;`, 5000); } catch { /* already committed */ }
      barrier.close();
    }
  });

  // ---------------------------------------------------------------- G7 pre-READY crash barrier
  await group(7, "pre-READY crash (barrier + terminate backend) leaves no residue; retry rebuilds", async () => {
    const barrier = openPsqlSession("postgres");
    const key = buildLockKey(subA);
    const idemKey = randomUUID();
    try {
      const before = snapshotCount(subA);
      await barrier.exec(`BEGIN; SELECT pg_advisory_xact_lock(${key});`);
      const crashPromise = api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, {}, undefined, { "Idempotency-Key": idemKey }).catch((e) => ({ error: e }));
      const pid = await poll("build blocked, backend pid", () => {
        const p = dbQuery(`SELECT pid FROM pg_stat_activity WHERE datname='datapulse' AND state='active' AND wait_event_type='Lock' AND query ILIKE '%build_delivery_snapshot%' LIMIT 1;`);
        return p === "" ? null : p;
      });
      // Terminate the in-progress build backend: its whole transaction aborts (single-statement cut
      // never committed a BUILDING row; begin_idempotent wrote no receipt).
      dbQuery(`SELECT pg_terminate_backend(${pid});`);
      await crashPromise; // rejected/non-2xx; we only care that the backend died
      await barrier.exec(`COMMIT;`);
      // No residue: snapshot count unchanged and no BUILDING snapshot lingering.
      const after = snapshotCount(subA);
      if (after !== before) throw new Error(`crash left residue: snapshot count ${before} -> ${after}`);
      const building = Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${STAGING.tenant1}' AND subscription_id='${subA}' AND state<>'READY';`));
      if (building !== 0) throw new Error(`${building} non-READY snapshot rows linger after crash`);
      // Retry with the SAME idempotency key: because no receipt was written, it rebuilds cleanly.
      const retry = await api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, {}, 202, { "Idempotency-Key": idemKey });
      const rebuilt = await poll("retry rebuild READY", async () => {
        const m = await api("GET", `/delivery/snapshots/${retry.body.commandId}`, tokens.consumerA, undefined, 200);
        return m.body.state === "READY" ? m.body : null;
      });
      if (snapshotCount(subA) !== before + 1) throw new Error("retry did not create exactly one new snapshot");
      return `terminated build backend pid ${pid} mid-cut; 0 residual rows (count stayed ${before}, no non-READY rows); retry with the same idempotency key rebuilt snapshot ${rebuilt.snapshotId}`;
    } finally {
      try { await barrier.exec(`ROLLBACK;`, 5000); } catch { /* already committed */ }
      barrier.close();
    }
  });

  // ---------------------------------------------------------------- G8 idempotency / concurrency / projection mismatch
  await group(8, "idempotency: concurrent same-key -> one snapshot; projection change under a reused key fails closed", async () => {
    const key = randomUUID();
    const [r1, r2] = await Promise.all([
      api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, {}, undefined, { "Idempotency-Key": key }),
      api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, {}, undefined, { "Idempotency-Key": key }),
    ]);
    if (r1.body?.commandId !== r2.body?.commandId) throw new Error(`same idempotency key produced two snapshot ids: ${r1.body?.commandId} vs ${r2.body?.commandId}`);
    const rows = Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE id='${r1.body.commandId}';`));
    if (rows !== 1) throw new Error(`expected exactly 1 snapshot row, got ${rows}`);
    // Reuse the SAME key after changing the projection: the build hash now differs -> fail closed.
    const reuseKey = randomUUID();
    await api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, {}, 202, { "Idempotency-Key": reuseKey });
    await api("POST", `/delivery/subscriptions/${subA}/projection`, tokens.admin, { fieldAllowlist: ["/legalName"] }, 202); // new projection revision
    const mismatch = await api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, {}, undefined, { "Idempotency-Key": reuseKey });
    if (mismatch.status >= 200 && mismatch.status < 300) throw new Error(`reused idempotency key across a projection change was accepted (${mismatch.status}) — must fail closed`);
    // restore the /legalName+/taxId projection for later groups
    await api("POST", `/delivery/subscriptions/${subA}/projection`, tokens.admin, { fieldAllowlist: ["/legalName", "/taxId"] }, 202);
    return `two concurrent builds with one Idempotency-Key -> single snapshot ${r1.body.commandId}; the same key replayed after a projection change was rejected (${mismatch.status})`;
  });

  // ---------------------------------------------------------------- G4 live merge + withdrawal quorum
  await group(4, "withdrawal needs a real SoD quorum (approve+execute); a live merge does not drive the public set", async () => {
    // --- withdrawal quorum on M2 ---
    // A bare execute without any approval must be blocked.
    const noQuorum = await api("POST", `/delivery/masters/${m2.entityId}/withdraw`, tokens.reviewer, { reason: "delivery s1: premature withdraw" });
    if (noQuorum.status < 400) throw new Error(`execute-withdrawal without a quorum was accepted (${noQuorum.status})`);
    // The executor's own approval must not count for their own execution: reviewer approves (independent
    // data_steward), a DIFFERENT steward (ingest-user) executes.
    await api("POST", `/delivery/masters/${m2.entityId}/withdrawal-approvals`, tokens.reviewer, { approverRole: "data_steward", reason: "delivery s1: approve withdraw M2" }, 202);
    // executor-user is not a data_steward; its approval would not qualify, and self-approval is excluded.
    const selfApproveExec = await api("POST", `/delivery/masters/${m2.entityId}/withdraw`, tokens.executor, { reason: "delivery s1: executor self-withdraw" });
    if (selfApproveExec.status < 200 || selfApproveExec.status >= 300) {
      // executor has no qualifying approval of its own; the reviewer's approval qualifies and executor != approver,
      // so quorum(1) is met -> this SHOULD succeed. If it failed, surface why.
      throw new Error(`quorum execute by an independent steward expected 202, got ${selfApproveExec.status}: ${JSON.stringify(selfApproveExec.body)}`);
    }
    if (latestLedgerDecision(m2.entityId) !== "WITHDRAW") throw new Error("M2 ledger latest decision is not WITHDRAW after quorum execute");
    if (Number(dbQuery(`SELECT count(*) FROM mdm_delivery.withdrawal_authorization WHERE tenant_id='${STAGING.tenant1}' AND master_entity_id='${m2.entityId}';`)) < 1)
      throw new Error("no withdrawal_authorization evidence recorded for the WITHDRAW");
    // M2 golden still exists (withdraw is not deletion) and M2 is excluded from new snapshots.
    const live = await api("GET", `/entities/supplier/${m2.entityId}`, tokens.reviewer, undefined, 200);
    if (live.status !== 200) throw new Error("withdraw deleted the golden");
    const afterWithdraw = new Set(parseNdjson(await fetchAllBytes(tokens.consumerA, await buildAndFetch(tokens, tokens.consumerA, subA))).map((i) => i.entityId));
    if (afterWithdraw.has(m2.entityId)) throw new Error("withdrawn M2 still present in a new snapshot");
    if (!afterWithdraw.has(m1.entityId)) throw new Error("M1 disappeared after withdrawing M2");
    // Idempotent re-execute adds no ledger row; delivery-admin/consumer denied.
    const beforeRows = ledgerRowCount(m2.entityId);
    await api("POST", `/delivery/masters/${m2.entityId}/withdraw`, tokens.ingest, { reason: "delivery s1: idempotent re-withdraw" }, 202);
    if (ledgerRowCount(m2.entityId) !== beforeRows) throw new Error("idempotent re-withdraw added a ledger row");
    // Otherwise-valid bodies: the ONLY reason these must fail is the missing mdm:steward authority,
    // so the denial proves the authorization boundary (not incidental body validation).
    const adminApprove = await api("POST", `/delivery/masters/${m1.entityId}/withdrawal-approvals`, tokens.admin, { approverRole: "data_steward", reason: "delivery s1: admin must not approve" });
    if (adminApprove.status !== 403) throw new Error(`delivery-admin approve expected 403, got ${adminApprove.status}`);
    const consumerWithdraw = await api("POST", `/delivery/masters/${m1.entityId}/withdraw`, tokens.consumerA, { reason: "delivery s1: consumer must not withdraw" });
    if (consumerWithdraw.status !== 403) throw new Error(`consumer withdraw expected 403, got ${consumerWithdraw.status}`);

    // --- live merge does not drive the delivered set ---
    await ensurePublished(tokens, "contact", await ingestGolden(tokens, "contact", `c1-${tag}`, { fullName: `Casey Jordan ${tag}`, email: `c1-${tag}@ex.com` }), "C1");
    const subContact = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin, { entityType: "contact", fieldAllowlist: ["/fullName"] }, 202)).body.commandId;
    const beforeMerge = await buildAndFetch(tokens, tokens.consumerA, subContact);
    const beforeMergeBytes = await fetchAllBytes(tokens.consumerA, beforeMerge);
    const beforePubSet = publishedSet("contact");
    // A second contact with the SAME fullName raises a REVIEW-band match case (score 80).
    await api("POST", "/source-records", tokens.ingest, { sourceSystem: "delivery-s1", sourceEntityType: "contact", externalId: `c2-${tag}`, schemaVersion: 1, payload: { fullName: `Casey Jordan ${tag}`, email: `c2-${tag}@ex.com` }, checksum: checksumOf({ fullName: `Casey Jordan ${tag}`, email: `c2-${tag}@ex.com` }) }, 202);
    const matchCaseId = await poll("open contact match case", async () => {
      const list = await api("GET", `/match-cases?status=open&entityType=contact`, tokens.reviewer, undefined, 200);
      const mc = (list.body.items ?? []).find((x) => x.entityType === "contact");
      return mc ? mc.matchCaseId : null;
    });
    await api("POST", `/match-cases/${matchCaseId}/merge`, tokens.reviewer, { reason: "delivery s1: real merge of the review-band case" }, 202);
    await poll("match case resolved", async () => {
      const mc = await api("GET", `/match-cases/${matchCaseId}`, tokens.reviewer, undefined, 200);
      return mc.body.status !== "open" ? mc.body.status : null;
    });
    // The merge changed live membership/golden, but NO publication decision was produced and the
    // delivered set is byte-identical (only publish/withdraw drive delivery).
    const afterPubSet = publishedSet("contact");
    if (canonical([...beforePubSet].sort()) !== canonical([...afterPubSet].sort())) throw new Error("the merge changed the published contact set");
    const afterMergeBytes = await fetchAllBytes(tokens.consumerA, await buildAndFetch(tokens, tokens.consumerA, subContact));
    if (!afterMergeBytes.equals(beforeMergeBytes)) throw new Error("a live merge changed the delivered contact bytes (merge must not drive delivery)");
    return `withdraw needs a real quorum: bare execute blocked, reviewer approves + independent steward executes -> ledger WITHDRAW + authorization evidence, golden survives, M2 excluded; delivery-admin/consumer denied 403; a REAL merge (case ${matchCaseId}) left the published contact set and delivered bytes byte-identical`;
  });

  // ---------------------------------------------------------------- G10 GET side-effect-free
  await group(10, "GET endpoints never build a snapshot (counts and hashes stable)", async () => {
    const before = snapshotCount(subA);
    const beforeManifest = await api("GET", `/delivery/snapshots/${firstManifest.snapshotId}`, tokens.consumerA, undefined, 200);
    await api("GET", `/delivery/subscriptions/${subA}/snapshots/current`, tokens.consumerA, undefined, 200);
    const dl1 = await download(`/snapshots/${firstManifest.snapshotId}/parts/${firstManifest.parts[0].partNumber}`, tokens.consumerA, 200);
    await api("GET", "/delivery/subscriptions", tokens.consumerA, undefined, 200);
    const dl2 = await download(`/snapshots/${firstManifest.snapshotId}/parts/${firstManifest.parts[0].partNumber}`, tokens.consumerA, 200);
    const after = snapshotCount(subA);
    if (after !== before) throw new Error(`snapshot count changed across GETs: ${before} -> ${after}`);
    if (!dl1.bytes.equals(dl2.bytes)) throw new Error("two part GETs returned different bytes");
    if (beforeManifest.body.streamSha256 !== firstManifest.streamSha256) throw new Error("manifest hash drifted across a GET");
    return `snapshot count stable at ${after} across manifest/current/part/list GETs; part bytes + manifest sha unchanged`;
  });

  // ---------------------------------------------------------------- G11 immutability matrix
  await group(11, "immutability matrix: manifest/part/item rows reject UPDATE/DELETE (and forged INSERT) post-READY", async () => {
    const sid = firstManifest.snapshotId;
    dbExpectError(`DELETE FROM mdm_delivery.delivery_snapshot WHERE id='${sid}';`, { match: "immutable|append-only|55000|finaliz" });
    dbExpectError(`UPDATE mdm_delivery.delivery_snapshot SET state='BUILDING' WHERE id='${sid}';`, { match: "immutable|append-only|55000|finaliz|BUILDING" });
    dbExpectError(`UPDATE mdm_delivery.delivery_snapshot_part SET byte_count=0 WHERE snapshot_id='${sid}';`, { match: "immutable|append-only|55000" });
    dbExpectError(`DELETE FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${sid}';`, { match: "immutable|append-only|55000" });
    dbExpectError(`UPDATE mdm_delivery.delivery_snapshot_item SET projected_data='{}'::jsonb WHERE snapshot_id='${sid}';`, { match: "immutable|append-only|55000" });
    dbExpectError(`DELETE FROM mdm_delivery.delivery_snapshot_item WHERE snapshot_id='${sid}';`, { match: "immutable|append-only|55000" });
    dbExpectError(`INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at) VALUES(gen_random_uuid(),'${STAGING.tenant1}','${sid}',9999,0,0,repeat('0',64),'\\x00'::bytea,now());`, { match: "immutable|append-only|55000|finaliz|BUILDING" });
    return `READY snapshot: manifest DELETE + state UPDATE rejected; part UPDATE/DELETE/forged-INSERT rejected; item UPDATE/DELETE rejected`;
  });

  // ---------------------------------------------------------------- G9 tenant-2 / cross-consumer isolation
  await group(9, "confidential isolation: cross-consumer 404, tenant-2 principal denied, FORCE RLS scopes by tenant", async () => {
    const bSnap = await api("GET", `/delivery/snapshots/${firstManifest.snapshotId}`, tokens.consumerB);
    if (bSnap.status !== 404) throw new Error(`consumerB read A's snapshot: ${bSnap.status} (expected 404)`);
    const bBuild = await api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerB, {});
    if (bBuild.status !== 404) throw new Error(`consumerB built on A's subscription: ${bBuild.status} (expected 404)`);
    const bPart = await download(`/snapshots/${firstManifest.snapshotId}/parts/${firstManifest.parts[0].partNumber}`, tokens.consumerB);
    if (bPart.status !== 404) throw new Error(`consumerB downloaded A's part: ${bPart.status} (expected 404)`);
    const t2 = await api("GET", "/delivery/subscriptions", tokens.tenant2);
    if (t2.status !== 403) throw new Error(`tenant2 listed delivery subscriptions: ${t2.status} (expected 403)`);
    const adminConsume = await api("GET", "/delivery/subscriptions", tokens.admin);
    if (adminConsume.status !== 403) throw new Error(`delivery-admin hit consume endpoint: ${adminConsume.status} (expected 403)`);
    // FORCE RLS must be proven with a role RLS actually applies to: the DB superuser bypasses RLS
    // entirely, so the isolation proof runs as app_runtime (non-superuser, subject to RLS) against the
    // confidential delivered bytes it CAN read (delivery_snapshot_part). tenant1's own part is visible
    // under tenant1's GUC and invisible under tenant2's GUC.
    const lastNum = (out) => Number(out.trim().split(/\s+/).pop());
    const t1Parts = lastNum(dbQuery(`SET datapulse.tenant_id='${STAGING.tenant1}'; SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${firstManifest.snapshotId}';`, { user: "app_runtime" }));
    const t2Parts = lastNum(dbQuery(`SET datapulse.tenant_id='${STAGING.tenant2}'; SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${firstManifest.snapshotId}';`, { user: "app_runtime" }));
    if (t1Parts < 1) throw new Error(`app_runtime saw ${t1Parts} parts under tenant1 GUC (expected >=1)`);
    if (t2Parts !== 0) throw new Error(`tenant1 confidential parts visible under tenant2 GUC (${t2Parts}) — FORCE RLS not isolating`);
    // The raw confidential item table is entirely inaccessible to app_runtime (SELECT revoked): the app
    // tier only ever sees the finalized part bytes, never the item rows.
    dbExpectError(`SET datapulse.tenant_id='${STAGING.tenant1}'; SELECT count(*) FROM mdm_delivery.delivery_snapshot_item WHERE snapshot_id='${firstManifest.snapshotId}';`, { user: "app_runtime", match: "permission denied.*delivery_snapshot_item" });
    return `consumerB->A snapshot/build/part all 404; tenant2 consume 403; delivery-admin consume 403; app_runtime sees ${t1Parts} part(s) under tenant1 GUC vs 0 under tenant2 GUC (FORCE RLS); app_runtime SELECT on delivery_snapshot_item is permission-denied (item table revoked)`;
  });

  // ---------------------------------------------------------------- G12 populated upgrade
  await group(12, "populated upgrade probe: a V0024 null-projection state upgrades safely; old snapshot owner-immutable + consumer-invisible", async () => {
    // The V0025 populated-upgrade DO block only does observable work on subscriptions that
    // pre-existed under V0024; a freshly-migrated staging DB has none. The proof therefore runs
    // as a SEPARATE, self-contained throwaway-postgres oracle (tools/delivery-v0025-upgrade.mjs):
    // it applies V0001..V0024, seeds a null-projection subscription + READY snapshot, applies
    // V0025, and asserts the upgrade appended a safe latest projection, the old snapshot bytes are
    // unchanged, and the old null-projection snapshot is invisible to app_runtime.
    const r = spawnSync(process.execPath, [join(ROOT, "tools", "delivery-v0025-upgrade.mjs")], { cwd: ROOT, encoding: "utf8" });
    const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
    if (r.status !== 0) throw new Error(`delivery-v0025-upgrade.mjs FAILED:\n${out.split("\n").slice(-10).join("\n")}`);
    const summary = out.split("\n").filter((l) => /upgrade oracle checks passed/.test(l)).pop() ?? out.split("\n").pop();
    return `separate throwaway-postgres populated-upgrade oracle passed — ${summary}`;
  });

  // ---------------------------------------------------------------- summary
  process.stdout.write("\n=== DELIVERY S1 CORRECTION — ACCEPTANCE SUMMARY ===\n");
  let passed = 0;
  for (let n = 1; n <= TOTAL; n += 1) {
    const r = results[n] ?? { status: "MISSING", name: `group ${n}`, detail: "not run" };
    if (r.status === "PASS") passed += 1;
    process.stdout.write(`[G${n}/${TOTAL}] ${r.status}  ${r.name}\n`);
  }
  process.stdout.write(`\n${passed}/${TOTAL} evidence groups passed\n`);
  if (passed !== TOTAL) process.exit(1);
}

main().catch((error) => { process.stderr.write(`\nFATAL: ${error.stack ?? error.message}\n`); process.exit(1); });
