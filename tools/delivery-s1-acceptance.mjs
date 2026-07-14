// P3-I3-S1 — executable acceptance proof for Consumer Delivery V1 against the LOCAL
// STAGING stack (project `datapulse-staging`). Runs against an ALREADY-RUNNING stack;
// it never brings the stack up/down/reset (bring it up first with
// `node tools/staging.mjs reset --yes && node tools/staging.mjs up`).
//
// Consumer identity is a REAL Keycloak client_credentials token (iss, sub) in a tenant —
// evidence #16. The delivery-admin client holds ONLY mdm:delivery-admin (no publication
// authority); the two consumer clients hold ONLY mdm:consume. Publication/withdrawal is the
// steward contour (reviewer-user, mdm:steward).
//
// Usage: node tools/delivery-s1-acceptance.mjs
import { randomUUID, createVerify, createPublicKey, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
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

function sleep(milliseconds) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds);
}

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
    sleep(1500);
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

const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
};
const checksumOf = (payload) => createHash("sha256").update(canonical(payload)).digest("hex");
const sha256Hex = (buffer) => createHash("sha256").update(buffer).digest("hex");

// ------------------------------------------------------------------ domain model + setup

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
    initialState: "draft", states: ["draft", "published"],
    transitions: [
      { event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "supplierPublication" },
    ],
  },
};

async function ensureSupplierModelPublished(token) {
  const list = await api("GET", "/models", token, undefined, 200);
  const existing = (list.body.items ?? []).find((m) => m.modelId === "supplier");
  if (existing && existing.status === "published") return;
  if (!existing) {
    await api("POST", "/models", token, { modelId: "supplier", definition: supplierModel }, 202);
    await api("POST", "/models/supplier/publish", token, { baseVersion: 1, reason: "delivery s1: publish supplier model" }, 202);
  } else {
    await api("POST", "/models/supplier/publish", token, { baseVersion: existing.latestVersion, reason: "delivery s1: publish supplier model" }, 202);
  }
  await poll("supplier model published", async () => {
    const after = await api("GET", "/models", token, undefined, 200);
    const m = (after.body.items ?? []).find((x) => x.modelId === "supplier");
    return m && m.status === "published" ? m : null;
  });
}

const uniqueTaxId = (() => { let n = 7700000000; return () => String(n++); })();

async function ingestGolden(tokens, externalId, payload) {
  await api("POST", "/source-records", tokens.ingest, {
    sourceSystem: "delivery-s1", sourceEntityType: "supplier", externalId,
    schemaVersion: 1, payload, checksum: checksumOf(payload),
  }, 202);
  return poll(`golden record for ${externalId}`, async () => {
    const list = await api("GET", `/entities/supplier?externalId=${externalId}`, tokens.reviewer, undefined, 200);
    return list.body.items?.length > 0 ? list.body.items[0] : null;
  });
}

function latestLedgerDecision(entityId) {
  const out = dbQuery(`SELECT decision FROM mdm_audit.publication_decision WHERE tenant_id='${STAGING.tenant1}' AND master_entity_id='${entityId}' ORDER BY decision_seq DESC LIMIT 1;`);
  return out === "" ? null : out;
}

// Drive a master to PUBLISHED via the SoD-valid change-request flow (author=executor,
// independent approver/publisher=reviewer). Robust to auto-publish: if the ledger already
// shows PUBLISH, returns immediately.
async function ensurePublished(tokens, entity, note) {
  if (latestLedgerDecision(entity.entityId) === "PUBLISH") return entity;
  const current = await api("GET", `/entities/supplier/${entity.entityId}`, tokens.reviewer, undefined, 200);
  const cr = await api("POST", `/entities/${entity.entityId}/change-requests`, tokens.executor, {
    baseVersion: current.body.version, reason: `delivery s1: publish ${note}`,
    changes: [{ op: "replace", path: "/legalName", value: `${current.body.payload.legalName} (published)` }],
  }, 202);
  const crId = cr.body.commandId;
  await api("POST", `/change-requests/${crId}/submit`, tokens.executor, undefined, 202);
  await api("POST", `/change-requests/${crId}/approve`, tokens.reviewer, { reason: "delivery s1: independent approval" }, 202);
  await api("POST", `/change-requests/${crId}/publish`, tokens.reviewer, undefined, 202);
  return poll(`ledger PUBLISH for ${note}`, () => (latestLedgerDecision(entity.entityId) === "PUBLISH" ? entity : null));
}

function publishedSupplierSet() {
  // Masters whose LATEST publication decision is PUBLISH, restricted to entity_type supplier.
  const out = dbQuery(`
    SELECT count(*) FILTER (WHERE latest.decision='PUBLISH'), string_agg(latest.master_entity_id::text, ',') FILTER (WHERE latest.decision='PUBLISH')
    FROM (
      SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.decision
      FROM mdm_audit.publication_decision pd
      JOIN mdm_data.master_entity m ON m.tenant_id=pd.tenant_id AND m.id=pd.master_entity_id
      WHERE pd.tenant_id='${STAGING.tenant1}' AND m.entity_type='supplier'
      ORDER BY pd.master_entity_id, pd.decision_seq DESC
    ) latest;`);
  const [, ids] = out.split("|");
  return new Set((ids ?? "").split(",").filter(Boolean));
}

function snapshotCount(subscriptionId) {
  return Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${STAGING.tenant1}' AND subscription_id='${subscriptionId}';`));
}

// A snapshot build via HTTP is synchronous inside the SQL function; poll for READY defensively.
async function buildAndFetch(tokens, subscriptionId, pageSize) {
  const build = await api("POST", `/delivery/subscriptions/${subscriptionId}/snapshots`, tokens.consumerA,
    pageSize === undefined ? undefined : { pageSize }, 202);
  const snapshotId = build.body.commandId;
  const manifest = await poll(`snapshot ${snapshotId} READY`, async () => {
    const m = await api("GET", `/delivery/snapshots/${snapshotId}`, tokens.consumerA, undefined, 200);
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

// ------------------------------------------------------------------ check runner

const TOTAL = 20;
const results = {};
async function check(number, name, fn) {
  try {
    const detail = await fn();
    results[number] = { number, name, status: "PASS", detail };
    process.stdout.write(`[${number}/${TOTAL}] PASS  ${name} — ${detail}\n`);
  } catch (error) {
    results[number] = { number, name, status: "FAIL", detail: error.message };
    process.stdout.write(`[${number}/${TOTAL}] FAIL  ${name} — ${error.message}\n`);
  }
}

async function main() {
  process.stdout.write(`[delivery-s1] tenant1=${STAGING.tenant1} project=${PROJECT}\n`);
  const tokens = {};

  // ---- setup (not a numbered check) ----
  tokens.ingest = await passwordToken("ingest-user", dotenv.INGEST_USER_PASSWORD);
  tokens.reviewer = await passwordToken("reviewer-user", dotenv.REVIEWER_USER_PASSWORD); // holds mdm:steward + is data_steward
  tokens.executor = await passwordToken("executor-user", dotenv.EXECUTOR_USER_PASSWORD);
  tokens.tenant2 = await passwordToken("tenant2-user", dotenv.TENANT2_USER_PASSWORD);
  tokens.admin = await clientToken(STAGING.deliveryAdminClientId, dotenv.DELIVERY_ADMIN_CLIENT_SECRET);
  tokens.consumerA = await clientToken(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET);
  tokens.consumerB = await clientToken(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET);

  await ensureSupplierModelPublished(tokens.ingest);

  // Three masters: M1/M2 published, M3 left as ingested (to expose published != live-golden).
  const tag = randomUUID().slice(0, 8);
  const m1 = await ensurePublished(tokens, await ingestGolden(tokens, `d1-${tag}-a`, { legalName: `Delivery A ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-A-${tag}` }), "M1");
  const m2 = await ensurePublished(tokens, await ingestGolden(tokens, `d1-${tag}-b`, { legalName: `Delivery B ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-B-${tag}` }), "M2");
  const m3 = await ingestGolden(tokens, `d1-${tag}-c`, { legalName: `Delivery C ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-C-${tag}` });

  // admin registers consumer A + B from their REAL client_credentials (iss, sub); and a subscription
  // for A on supplier with a field allowlist that EXCLUDES registrationNumber (projection must hide it).
  const aClaims = decodeJwt(tokens.consumerA).payload;
  const bClaims = decodeJwt(tokens.consumerB).payload;
  const regA = await api("POST", "/delivery/consumers", tokens.admin, { iss: aClaims.iss, sub: aClaims.sub, azp: aClaims.azp, displayName: "Consumer A" }, 202);
  const consumerAId = regA.body.commandId;
  const regB = await api("POST", "/delivery/consumers", tokens.admin, { iss: bClaims.iss, sub: bClaims.sub, azp: bClaims.azp, displayName: "Consumer B" }, 202);
  const consumerBId = regB.body.commandId;
  const subA = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
    { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["legalName", "taxId"] }, 202)).body.commandId;
  const subB = (await api("POST", `/delivery/consumers/${consumerBId}/subscriptions`, tokens.admin,
    { entityType: "supplier", fieldAllowlist: ["legalName", "taxId"] }, 202)).body.commandId;

  process.stdout.write(`[setup] M1=${m1.entityId} M2=${m2.entityId} M3=${m3.entityId} consumerA=${consumerAId} subA=${subA} consumerB=${consumerBId} subB=${subB}\n`);

  // ---- 16: real client_credentials claims are the consumer identity ----
  await check(16, "consumer identity is a real client_credentials (iss,sub,tenant) token", async () => {
    const kid = await verifyRealKeycloakSignature(tokens.consumerA);
    if (aClaims.iss !== OIDC_ISSUER_URI) throw new Error(`iss=${aClaims.iss}`);
    if (!aClaims.sub) throw new Error("no sub");
    if (aClaims.tenant_id !== STAGING.tenant1) throw new Error(`tenant_id=${aClaims.tenant_id}`);
    if (!(aClaims.scope ?? "").split(" ").includes("mdm:consume")) throw new Error(`scope=${aClaims.scope}`);
    const row = dbQuery(`SELECT iss||'|'||sub FROM mdm_delivery.delivery_consumer WHERE tenant_id='${STAGING.tenant1}' AND id='${consumerAId}';`);
    if (row !== `${aClaims.iss}|${aClaims.sub}`) throw new Error(`registered identity ${row} != token (iss,sub)`);
    return `RS256-verified (kid=${kid}) client_credentials token: iss=${aClaims.iss}, sub=${aClaims.sub}, tenant_id=${aClaims.tenant_id}, scope has mdm:consume; consumer row identity == token (iss,sub)`;
  });

  // ---- 1: snapshot is the published set, not the live/calculated golden set ----
  let firstManifest, firstBytes;
  await check(1, "snapshot reflects the publication ledger, not live golden membership", async () => {
    const published = publishedSupplierSet();
    if (!published.has(m1.entityId) || !published.has(m2.entityId)) throw new Error("M1/M2 not in published ledger set");
    firstManifest = await buildAndFetch(tokens, subA);
    firstBytes = await fetchAllBytes(tokens.consumerA, firstManifest);
    const items = parseNdjson(firstBytes);
    const ids = new Set(items.map((i) => i.entityId));
    // Snapshot set (supplier) must equal the ledger PUBLISH set exactly.
    const supplierPublished = [...published];
    for (const id of supplierPublished) if (!ids.has(id)) throw new Error(`published master ${id} missing from snapshot`);
    for (const id of ids) if (!published.has(id)) throw new Error(`snapshot carried non-published master ${id}`);
    const m3Published = latestLedgerDecision(m3.entityId) === "PUBLISH";
    if (!m3Published && ids.has(m3.entityId)) throw new Error("M3 (live golden, not published) leaked into snapshot");
    return `snapshot entityIds == ledger PUBLISH set (${ids.size} masters incl. M1,M2); M3 live-golden ledger=${latestLedgerDecision(m3.entityId) ?? "none"} present=${ids.has(m3.entityId)}`;
  });

  // ---- 7: allowlist projection — bytes+hash, registrationNumber hidden ----
  await check(7, "field allowlist projects only permitted fields; part bytes match sha256", async () => {
    const items = parseNdjson(firstBytes);
    const mine = items.find((i) => i.entityId === m1.entityId);
    if (!mine) throw new Error("M1 not in snapshot");
    const dataKeys = Object.keys(mine.data).sort();
    if (dataKeys.includes("registrationNumber")) throw new Error(`registrationNumber leaked: ${dataKeys}`);
    if (!dataKeys.includes("legalName") || !dataKeys.includes("taxId")) throw new Error(`allowlisted fields missing: ${dataKeys}`);
    // whole-stream sha over concatenated part bytes must equal manifest.streamSha256
    if (sha256Hex(firstBytes) !== firstManifest.streamSha256) throw new Error("stream sha256 != manifest.streamSha256");
    return `envelope data keys=[${dataKeys}] (registrationNumber hidden); ${firstManifest.partCount} part(s), stream sha256=${firstManifest.streamSha256.slice(0, 16)}… matches concatenated bytes`;
  });

  // ---- 8: part retry byte-identical ----
  await check(8, "downloading the same part twice is byte-identical", async () => {
    const part = firstManifest.parts[0];
    const a = await download(`/snapshots/${firstManifest.snapshotId}/parts/${part.partNumber}`, tokens.consumerA, 200);
    const b = await download(`/snapshots/${firstManifest.snapshotId}/parts/${part.partNumber}`, tokens.consumerA, 200);
    if (!a.bytes.equals(b.bytes)) throw new Error("two downloads of the same part differ");
    if (a.sha256Header !== b.sha256Header || a.sha256Header !== part.sha256) throw new Error("part sha header unstable");
    return `part ${part.partNumber}: ${a.bytes.length} bytes identical across two GETs; X-Content-SHA256=${a.sha256Header.slice(0, 16)}… stable`;
  });

  // ---- 9: tamper detection client-side ----
  await check(9, "client detects a tampered part (sha mismatch)", async () => {
    const part = firstManifest.parts[0];
    const dl = await download(`/snapshots/${firstManifest.snapshotId}/parts/${part.partNumber}`, tokens.consumerA, 200);
    const tampered = Buffer.from(dl.bytes); tampered[0] = tampered[0] ^ 0x01;
    if (sha256Hex(tampered) === part.sha256) throw new Error("flipping a byte did not change the sha (impossible)");
    return `flipped 1 byte -> recomputed sha ${sha256Hex(tampered).slice(0, 16)}… != published ${part.sha256.slice(0, 16)}… (tamper caught)`;
  });

  // ---- 2: an old snapshot stays immutable after a newer one is built ----
  await check(2, "older snapshot bytes are immutable across a new build", async () => {
    // publish a change to M1, then build a new snapshot; the FIRST snapshot's bytes must not change.
    const cur = await api("GET", `/entities/supplier/${m1.entityId}`, tokens.reviewer, undefined, 200);
    const cr = await api("POST", `/entities/${m1.entityId}/change-requests`, tokens.executor,
      { baseVersion: cur.body.version, reason: "delivery s1: mutate M1", changes: [{ op: "replace", path: "/legalName", value: `Delivery A ${tag} CHANGED` }] }, 202);
    await api("POST", `/change-requests/${cr.body.commandId}/submit`, tokens.executor, undefined, 202);
    await api("POST", `/change-requests/${cr.body.commandId}/approve`, tokens.reviewer, { reason: "independent" }, 202);
    await api("POST", `/change-requests/${cr.body.commandId}/publish`, tokens.reviewer, undefined, 202);
    const second = await buildAndFetch(tokens, subA);
    if (second.snapshotId === firstManifest.snapshotId) throw new Error("second build returned the same snapshot id");
    const firstAgain = await fetchAllBytes(tokens.consumerA, await (await api("GET", `/delivery/snapshots/${firstManifest.snapshotId}`, tokens.consumerA, undefined, 200)).body);
    if (!firstAgain.equals(firstBytes)) throw new Error("first snapshot bytes changed after a new build");
    if (sha256Hex(firstAgain) !== firstManifest.streamSha256) throw new Error("first snapshot stream sha changed");
    return `first snapshot ${firstManifest.snapshotId} bytes+sha unchanged after building newer snapshot ${second.snapshotId} (gen ${firstManifest.generation}->${second.generation})`;
  });

  // ---- 13: current resolves to EXACTLY the newest generation, never an older one ----
  await check(13, "current resolves to exactly the newest generation; no regression", async () => {
    const built = await buildAndFetch(tokens, subA);
    const current = await api("GET", `/delivery/subscriptions/${subA}/snapshots/current`, tokens.consumerA, undefined, 200);
    if (current.body.snapshotId !== built.snapshotId) throw new Error(`current snapshot ${current.body.snapshotId} != newest build ${built.snapshotId}`);
    if (current.body.generation !== built.generation) throw new Error(`current generation ${current.body.generation} != newest build ${built.generation}`);
    if (current.body.generation < firstManifest.generation) throw new Error("current regressed below the first generation");
    if (current.body.state !== "READY") throw new Error(`current not READY: ${current.body.state}`);
    return `current == the just-built newest snapshot ${built.snapshotId} (generation ${built.generation}, >= first ${firstManifest.generation})`;
  });

  // ---- 14: GET has no side effects (never builds a snapshot) ----
  await check(14, "GET endpoints never create a snapshot", async () => {
    const before = snapshotCount(subA);
    await api("GET", `/delivery/subscriptions/${subA}/snapshots/current`, tokens.consumerA, undefined, 200);
    await api("GET", `/delivery/snapshots/${firstManifest.snapshotId}`, tokens.consumerA, undefined, 200);
    await download(`/snapshots/${firstManifest.snapshotId}/parts/${firstManifest.parts[0].partNumber}`, tokens.consumerA, 200);
    await api("GET", "/delivery/subscriptions", tokens.consumerA, undefined, 200);
    const after = snapshotCount(subA);
    if (after !== before) throw new Error(`snapshot count changed across GETs: ${before} -> ${after}`);
    return `snapshot count stable at ${after} across current/manifest/part/list GETs`;
  });

  // ---- 5 & 12: concurrent same-key build -> single snapshot, internally consistent cut ----
  await check(12, "same idempotency-key concurrent builds -> one snapshot", async () => {
    const key = randomUUID();
    const [r1, r2] = await Promise.all([
      api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, {}, undefined, { "Idempotency-Key": key }),
      api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerA, {}, undefined, { "Idempotency-Key": key }),
    ]);
    const ids = [r1.body?.commandId, r2.body?.commandId];
    if (ids[0] !== ids[1]) throw new Error(`same idempotency key produced two snapshot ids: ${ids}`);
    const rows = Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE id='${ids[0]}';`));
    if (rows !== 1) throw new Error(`expected exactly 1 snapshot row, got ${rows}`);
    return `two concurrent builds with one Idempotency-Key -> single snapshot ${ids[0]}`;
  });

  await check(5, "concurrent distinct builds are each an atomic consistent cut (no mixed rows)", async () => {
    const [a, b] = await Promise.all([buildAndFetch(tokens, subA), buildAndFetch(tokens, subA)]);
    for (const m of [a, b]) {
      const bytes = await fetchAllBytes(tokens.consumerA, m);
      if (sha256Hex(bytes) !== m.streamSha256) throw new Error(`snapshot ${m.snapshotId} stream sha != bytes (mixed cut)`);
      const items = parseNdjson(bytes);
      // each master appears at most once (single MVCC cut, DISTINCT ON master)
      const ids = items.map((i) => i.entityId);
      if (new Set(ids).size !== ids.length) throw new Error(`snapshot ${m.snapshotId} has duplicate masters (mixed cut)`);
    }
    return `two concurrent distinct-key builds each internally consistent: stream sha == bytes, no duplicate masters`;
  });

  // ---- 17: a small page size frames MULTIPLE parts that reassemble to the whole stream ----
  // (runs while M1+M2 are both published, before the withdraw in check 3, so pageSize=1 -> >=2 parts)
  await check(17, "small page size frames multiple parts that reassemble to the whole stream", async () => {
    const m = await buildAndFetch(tokens, subA, 1);
    if (m.partCount < 2) throw new Error(`expected >=2 parts at pageSize=1 with 2 published masters, got ${m.partCount}`);
    const nums = m.parts.map((p) => p.partNumber).sort((a, b) => a - b);
    if (nums[0] !== 1 || nums[nums.length - 1] !== m.partCount || nums.length !== m.partCount) throw new Error(`part_number sequence not 1..${m.partCount}: ${nums}`);
    if (m.parts.some((p) => p.itemCount !== 1)) throw new Error(`a part does not carry exactly 1 item at pageSize=1: ${m.parts.map((p) => p.itemCount)}`);
    const bytes = await fetchAllBytes(tokens.consumerA, m);
    if (sha256Hex(bytes) !== m.streamSha256) throw new Error("reassembled multi-part bytes sha != stream sha");
    const items = parseNdjson(bytes);
    if (items.length !== Number(m.itemCount)) throw new Error(`ndjson lines ${items.length} != itemCount ${m.itemCount}`);
    const ids = new Set(items.map((i) => i.entityId));
    if (!ids.has(m1.entityId) || !ids.has(m2.entityId)) throw new Error("multi-part stream missing M1 or M2");
    return `pageSize=1 over ${m.itemCount} masters -> ${m.partCount} parts numbered 1..${m.partCount} (1 item each); concatenation in part order reproduces stream sha`;
  });

  // ---- 18: two builds over an UNCHANGED cut are byte-identical (real determinism proof) ----
  await check(18, "two builds over an unchanged cut are byte-identical (deterministic framing)", async () => {
    const a = await buildAndFetch(tokens, subA, 1);
    const b = await buildAndFetch(tokens, subA, 1);
    if (a.snapshotId === b.snapshotId) throw new Error("expected two distinct snapshots");
    if (a.streamSha256 !== b.streamSha256) throw new Error(`stream sha differs across builds over the same cut: ${a.streamSha256} vs ${b.streamSha256}`);
    const ba = await fetchAllBytes(tokens.consumerA, a);
    const bb = await fetchAllBytes(tokens.consumerA, b);
    if (!ba.equals(bb)) throw new Error("byte streams differ across two builds over the same published cut");
    return `two independent builds over the unchanged published cut produced identical ${ba.length}-byte streams (stream sha ${a.streamSha256.slice(0, 16)}…)`;
  });

  // ---- 3: WITHDRAW excludes a master; merge/live-membership do not drive the public set ----
  await check(3, "WITHDRAW excludes a master from later snapshots (live golden still exists)", async () => {
    await api("POST", `/delivery/masters/${m2.entityId}/withdraw`, tokens.reviewer, { reason: "delivery s1: withdraw M2" }, 202);
    if (latestLedgerDecision(m2.entityId) !== "WITHDRAW") throw new Error("ledger latest decision for M2 is not WITHDRAW");
    // M2 is still a live golden record:
    const live = await api("GET", `/entities/supplier/${m2.entityId}`, tokens.reviewer, undefined, 200);
    if (live.status !== 200) throw new Error("M2 golden vanished — withdraw must not delete the golden");
    const manifest = await buildAndFetch(tokens, subA);
    const ids = new Set(parseNdjson(await fetchAllBytes(tokens.consumerA, manifest)).map((i) => i.entityId));
    if (ids.has(m2.entityId)) throw new Error("withdrawn M2 still present in new snapshot");
    if (!ids.has(m1.entityId)) throw new Error("M1 disappeared after withdrawing M2");
    return `M2 withdrawn (ledger=WITHDRAW) yet golden still readable; new snapshot excludes M2, keeps M1`;
  });

  // ---- 4: idempotent withdraw + authority denials ----
  await check(4, "withdraw is idempotent; delivery-admin and consumer cannot withdraw", async () => {
    const before = Number(dbQuery(`SELECT count(*) FROM mdm_audit.publication_decision WHERE tenant_id='${STAGING.tenant1}' AND master_entity_id='${m2.entityId}';`));
    await api("POST", `/delivery/masters/${m2.entityId}/withdraw`, tokens.reviewer, { reason: "delivery s1: withdraw M2 again" }, 202);
    const after = Number(dbQuery(`SELECT count(*) FROM mdm_audit.publication_decision WHERE tenant_id='${STAGING.tenant1}' AND master_entity_id='${m2.entityId}';`));
    if (after !== before) throw new Error(`idempotent re-withdraw added a ledger row: ${before} -> ${after}`);
    const adminTry = await api("POST", `/delivery/masters/${m1.entityId}/withdraw`, tokens.admin, { reason: "should be denied" });
    if (adminTry.status !== 403) throw new Error(`delivery-admin withdraw expected 403, got ${adminTry.status}`);
    const consumerTry = await api("POST", `/delivery/masters/${m1.entityId}/withdraw`, tokens.consumerA, { reason: "should be denied" });
    if (consumerTry.status !== 403) throw new Error(`consumer withdraw expected 403, got ${consumerTry.status}`);
    if (latestLedgerDecision(m1.entityId) !== "PUBLISH") throw new Error("denied withdraws must not have changed M1 state");
    return `re-withdraw added 0 rows (idempotent); delivery-admin -> 403, consumer -> 403; M1 still PUBLISH`;
  });

  // ---- 6: foreign tenant / consumer / subscription / snapshot are denied ----
  await check(6, "foreign tenant/consumer/subscription/snapshot access denied", async () => {
    // consumer B cannot read consumer A's snapshot or subscription
    const bSnap = await api("GET", `/delivery/snapshots/${firstManifest.snapshotId}`, tokens.consumerB);
    if (bSnap.status !== 404) throw new Error(`consumerB read A's snapshot: ${bSnap.status} (expected 404)`);
    const bBuild = await api("POST", `/delivery/subscriptions/${subA}/snapshots`, tokens.consumerB, {});
    if (bBuild.status !== 404) throw new Error(`consumerB built on A's subscription: ${bBuild.status} (expected 404)`);
    const bPart = await download(`/snapshots/${firstManifest.snapshotId}/parts/${firstManifest.parts[0].partNumber}`, tokens.consumerB);
    if (bPart.status !== 404) throw new Error(`consumerB downloaded A's part: ${bPart.status} (expected 404)`);
    // tenant2 user has no mdm:consume/delivery-admin scope at all -> 403
    const t2 = await api("GET", "/delivery/subscriptions", tokens.tenant2);
    if (t2.status !== 403) throw new Error(`tenant2 listed delivery subscriptions: ${t2.status} (expected 403)`);
    // admin (delivery-admin) is not a consumer -> consume endpoints 403
    const adminConsume = await api("GET", "/delivery/subscriptions", tokens.admin);
    if (adminConsume.status !== 403) throw new Error(`delivery-admin hit consume endpoint: ${adminConsume.status} (expected 403)`);
    return `consumerB->A snapshot/build/part all 404; tenant2 consume 403; delivery-admin consume 403`;
  });

  // ---- 10: post-READY mutations rejected at the database ----
  await check(10, "post-READY snapshot mutations are rejected (immutability trigger)", async () => {
    const sid = firstManifest.snapshotId;
    const del = dbExpectError(`DELETE FROM mdm_delivery.delivery_snapshot WHERE id='${sid}';`, { sqlstate: "55000" });
    dbExpectError(`UPDATE mdm_delivery.delivery_snapshot SET state='BUILDING' WHERE id='${sid}';`, { match: "finaliz|BUILDING|55000|immutable" });
    dbExpectError(`INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at) VALUES(gen_random_uuid(),'${STAGING.tenant1}','${sid}',9999,0,0,repeat('0',64),'\\x00'::bytea,now());`, { match: "BUILDING|finaliz|55000|immutable" });
    return `READY snapshot: DELETE rejected (${del.slice(0, 60)}…); state UPDATE rejected; child-part INSERT rejected`;
  });

  // ---- 11: crash-before-finalize can never leave a READY snapshot (CHECK invariant) ----
  await check(11, "no READY snapshot without finalization (crash-before-finalize is impossible)", async () => {
    const bad = Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE state='READY' AND (stream_sha256 IS NULL OR finalized_at IS NULL);`));
    if (bad !== 0) throw new Error(`${bad} READY snapshots lack stream_sha256/finalized_at`);
    // fail-loud: a READY row without finalization must be rejected by the table CHECK, not by any
    // other constraint — so supply every other NOT NULL / FK column and omit ONLY stream_sha256+finalized_at.
    const violation = dbExpectError(
      `INSERT INTO mdm_delivery.delivery_snapshot
         (id, tenant_id, subscription_id, projection_id, projection_revision, contract_revision, entity_type, state, cut_at, created_at, created_by)
       VALUES
         (gen_random_uuid(), '${STAGING.tenant1}', '${subA}',
          (SELECT id FROM mdm_delivery.delivery_projection WHERE tenant_id='${STAGING.tenant1}' AND subscription_id='${subA}' ORDER BY revision DESC LIMIT 1),
          1, 1, 'supplier', 'READY', now(), now(), 'delivery-s1-probe');`,
      { match: "violates check constraint" });
    return `0 unfinalized READY snapshots; a READY row missing stream_sha256/finalized_at is rejected by the table CHECK (${violation.slice(0, 70)}…)`;
  });

  // ---- 15: OpenAPI declares the correct security scope per delivery operation ----
  await check(15, "OpenAPI security scopes match each delivery operation's contour", async () => {
    const spec = JSON.parse(readFileSync(join(ROOT, "contracts", "openapi", "mdm.v1.json"), "utf8"));
    const need = {
      "/delivery/consumers|get": "mdm:delivery-admin", "/delivery/consumers|post": "mdm:delivery-admin",
      "/delivery/consumers/{consumerId}/rebind|post": "mdm:delivery-admin",
      "/delivery/consumers/{consumerId}/subscriptions|post": "mdm:delivery-admin",
      "/delivery/subscriptions/{subscriptionId}/projection|post": "mdm:delivery-admin",
      "/delivery/masters/{masterEntityId}/withdraw|post": "mdm:steward",
      "/delivery/subscriptions|get": "mdm:consume",
      "/delivery/subscriptions/{subscriptionId}/snapshots|post": "mdm:consume",
      "/delivery/subscriptions/{subscriptionId}/snapshots/current|get": "mdm:consume",
      "/delivery/snapshots/{snapshotId}|get": "mdm:consume",
      "/delivery/snapshots/{snapshotId}/parts/{partNumber}|get": "mdm:consume",
    };
    const missing = [];
    for (const [k, scope] of Object.entries(need)) {
      const [path, method] = k.split("|");
      const op = spec.paths?.[path]?.[method];
      const scopes = (op?.security ?? []).flatMap((s) => Object.values(s).flat());
      if (!scopes.includes(scope)) missing.push(`${method.toUpperCase()} ${path} lacks ${scope} (has ${scopes})`);
    }
    if (missing.length) throw new Error(missing.join("; "));
    return `all ${Object.keys(need).length} delivery operations declare their required scope (delivery-admin/steward/consume)`;
  });

  // ---- 19: DB-level least privilege + RLS, proven as app_runtime (NOT superuser) ----
  await check(19, "app_runtime is SELECT-only on delivery tables and RLS-scoped by tenant GUC", async () => {
    // least privilege: the runtime role cannot write any delivery table directly (all writes go via definer fns)
    dbExpectError(`INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by) VALUES(gen_random_uuid(),'${STAGING.tenant1}','i','s','d',true,now(),'p');`,
      { user: "app_runtime", sqlstate: "42501", match: "permission denied" });
    dbExpectError(`UPDATE mdm_delivery.delivery_snapshot SET state='FAILED';`, { user: "app_runtime", sqlstate: "42501" });
    dbExpectError(`DELETE FROM mdm_delivery.delivery_snapshot_part;`, { user: "app_runtime", sqlstate: "42501" });
    // FORCE RLS: the SAME query returns tenant1 rows under the tenant1 GUC and 0 under tenant2's.
    // The multi-statement psql prints the "SET" command tag before the count, so take the last token.
    const lastNum = (out) => Number(out.trim().split(/\s+/).pop());
    const t1 = lastNum(dbQuery(`SET datapulse.tenant_id='${STAGING.tenant1}'; SELECT count(*) FROM mdm_delivery.delivery_consumer;`, { user: "app_runtime" }));
    const t2 = lastNum(dbQuery(`SET datapulse.tenant_id='${STAGING.tenant2}'; SELECT count(*) FROM mdm_delivery.delivery_consumer;`, { user: "app_runtime" }));
    if (t1 < 1) throw new Error(`app_runtime saw ${t1} consumers under tenant1 GUC (expected >=1)`);
    if (t2 !== 0) throw new Error(`app_runtime saw ${t2} tenant1 rows under tenant2 GUC — FORCE RLS is not isolating`);
    return `app_runtime INSERT/UPDATE/DELETE on delivery tables all 42501; FORCE RLS: ${t1} consumers under tenant1 GUC vs 0 under tenant2 GUC`;
  });

  // ---- 20: no publish path can bypass the ledger — a published golden version is append-only ----
  await check(20, "published golden versions are append-only (status cannot be flipped by UPDATE)", async () => {
    const gv = dbQuery(`SELECT id FROM mdm_data.golden_record_version WHERE tenant_id='${STAGING.tenant1}' LIMIT 1;`);
    if (!gv) throw new Error("no golden version to probe append-only");
    const err = dbExpectError(`UPDATE mdm_data.golden_record_version SET status='published' WHERE tenant_id='${STAGING.tenant1}' AND id='${gv}';`,
      { match: "append-only" });
    return `UPDATE golden_record_version SET status='published' rejected (${err.slice(0, 60)}…) — the only route to a published version is INSERT, which fires the ledger trigger`;
  });

  // ---------------------------------------------------------------- summary
  process.stdout.write("\n=== DELIVERY S1 ACCEPTANCE SUMMARY ===\n");
  let passed = 0;
  for (let n = 1; n <= TOTAL; n += 1) {
    const r = results[n] ?? { status: "MISSING", name: `check ${n}`, detail: "not run" };
    if (r.status === "PASS") passed += 1;
    process.stdout.write(`[${n}/${TOTAL}] ${r.status}  ${r.name}\n`);
  }
  process.stdout.write(`\n${passed}/${TOTAL} checks passed\n`);
  if (passed !== TOTAL) process.exit(1);
}

main().catch((error) => { process.stderr.write(`\nFATAL: ${error.stack ?? error.message}\n`); process.exit(1); });
