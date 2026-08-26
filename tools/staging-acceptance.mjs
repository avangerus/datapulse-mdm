// P2-I2 — executable acceptance proof that the LOCAL STAGING stack (project
// `datapulse-staging`) is correctly wired with REAL OIDC (Keycloak) and REAL
// persistence (PostgreSQL). Runs against an ALREADY-RUNNING stack — it never
// brings the stack up, down, or resets it (it may restart `database` and
// `application` for the persistence check, per the acceptance contract).
//
// Mirrors tools/e2e-phase1.mjs's proven HTTP flow (model publish -> ingest ->
// matching -> golden -> change-request -> submit -> independent approval with
// self-approval/self-publication rejected) against the real staging stack
// instead of the e2e stack's OIDC stub, and mirrors tools/staging.mjs's fixed
// tenant/subject UUIDs (STAGING is duplicated here, not imported: staging.mjs
// is a CLI whose bottom-level `switch` calls process.exit() as soon as it is
// loaded — importing it would kill this process before any checks ran).
//
// Usage: node tools/staging-acceptance.mjs
import { randomUUID, createVerify, createPublicKey, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
// staging.mjs now guards its CLI dispatch behind a main-module check, so importing it is
// side-effect free; ENV_FILE is the single source of truth for the out-of-tree secrets path.
import { ENV_FILE } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PROJECT = "datapulse-staging";
const COMPOSE_FILES = ["-f", join(ROOT, "deploy", "compose.yaml"), "-f", join(ROOT, "deploy", "compose.staging.yaml")];

// Fixed staging constant (not a secret) — browser-visible issuer carried by every token.
// The application fetches JWKS over the private compose-network URI configured in the overlay.
const KEYCLOAK_PORT = process.env.STAGING_KEYCLOAK_PORT || "8081";
const WEB_PORT = process.env.STAGING_WEB_PORT || "8080";
const OIDC_ISSUER_URI = `http://localhost:${KEYCLOAK_PORT}/realms/datapulse`;
const KEYCLOAK_TOKEN_URL = `http://localhost:${KEYCLOAK_PORT}/realms/datapulse/protocol/openid-connect/token`;
const KEYCLOAK_CERTS_URL = `http://localhost:${KEYCLOAK_PORT}/realms/datapulse/protocol/openid-connect/certs`;
const API_BASE = `http://localhost:${WEB_PORT}/api/v1`;

// Mirrors tools/staging.mjs's exported STAGING (reproducible tenant/subject UUIDs).
const STAGING = {
  tenant1: "11111111-1111-1111-1111-111111111111",
  tenant2: "22222222-2222-2222-2222-222222222222",
  ingestSub: "10000000-0000-0000-0000-000000000001",
  reviewerSub: "10000000-0000-0000-0000-000000000002",
  executorSub: "10000000-0000-0000-0000-000000000003",
  tenant2Sub: "20000000-0000-0000-0000-000000000001",
};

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
for (const name of ["INGEST_USER_PASSWORD", "REVIEWER_USER_PASSWORD", "EXECUTOR_USER_PASSWORD", "TENANT2_USER_PASSWORD"]) {
  if (!dotenv[name] || dotenv[name].trim() === "") {
    process.stderr.write(`STAGING-ACCEPTANCE: deploy/.env is missing ${name}\n`);
    process.exit(1);
  }
}

function composeEnv() {
  // MSYS_NO_PATHCONV=1: on Windows/Git-Bash, MSYS rewrites leading-"/"-looking
  // arguments (e.g. SQL fragments, JSON paths) into Windows paths before exec.
  // The DB/Keycloak secrets are spread in so `docker compose exec` can interpolate the
  // required ${...:?} variables in the compose files against the already-running stack.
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
    sleep(2000);
  }
  throw new Error(`timed out waiting for: ${description}${lastError ? ` (last error: ${lastError.message})` : ""}`);
}

async function api(method, path, token, body, expectStatus) {
  const headers = { "X-Correlation-Id": randomUUID() };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  if (method !== "GET") {
    headers["Idempotency-Key"] = randomUUID();
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed = text === "" ? null : JSON.parse(text);
  if (expectStatus !== undefined && response.status !== expectStatus) {
    throw new Error(`${method} ${path} returned ${response.status}, expected ${expectStatus}: ${text}`);
  }
  return { status: response.status, body: parsed };
}

async function getToken(username, password) {
  const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password, scope: "openid" });
  const response = await fetch(KEYCLOAK_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`token request for ${username} returned ${response.status}: ${text}`);
  const json = JSON.parse(text);
  if (!json.access_token) throw new Error(`token response for ${username} carries no access_token: ${text}`);
  return json.access_token;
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
  if (!jwk) throw new Error(`no JWKS key matches token kid ${header.kid} — token was not signed by this Keycloak realm`);
  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  const valid = verifier.verify(publicKey, Buffer.from(signatureB64, "base64url"));
  if (!valid) throw new Error("RS256 signature verification against the live Keycloak JWKS failed");
  return header.kid;
}

function dbQuery(sql, { user = "postgres" } = {}) {
  const result = run(["exec", "-T", "database", "psql", "-tA", "-v", "VERBOSITY=verbose", "-U", user, "-d", "datapulse", "-c", sql]);
  if (result.status !== 0) {
    throw new Error(`psql (${user}) failed: ${(result.stdout ?? "") + (result.stderr ?? "")}`);
  }
  return (result.stdout ?? "").trim();
}

function dbQueryExpectDenied(sql, user = "app_runtime") {
  const result = run(["exec", "-T", "database", "psql", "-tA", "-v", "VERBOSITY=verbose", "-U", user, "-d", "datapulse", "-c", sql]);
  const output = ((result.stdout ?? "") + (result.stderr ?? "")).trim();
  if (result.status === 0) throw new Error(`expected permission denied, but the call succeeded: ${output}`);
  if (!/42501/.test(output) || !/permission denied/i.test(output)) {
    throw new Error(`expected SQLSTATE 42501 permission denied, got: ${output}`);
  }
  return output;
}

const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
};
const checksumOf = (payload) => createHash("sha256").update(canonical(payload)).digest("hex");

const supplierModel = {
  apiVersion: "datapulse.io/v1",
  domain: "procurement",
  entityType: "supplier",
  version: 1,
  presentation: {
    domainLabel: "Закупки",
    singularLabel: "Поставщик",
    pluralLabel: "Поставщики",
    titleAttribute: "legalName",
    listAttributes: ["taxId"],
  },
  attributes: [
    { name: "legalName", type: "string", required: true, classification: "internal", searchable: true, label: "Юридическое наименование" },
    { name: "taxId", type: "string", required: true, classification: "confidential", searchable: true, label: "ИНН" },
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
  },
  quality: [
    { id: "legalNameRequired", severity: "error", kind: "required", attribute: "legalName", message: "Legal name is required" },
    { id: "taxIdFormat", severity: "error", kind: "pattern", attribute: "taxId", pattern: "^[0-9]{10}$", message: "Tax id: 10 digits" },
  ],
  approvalPolicies: {
    supplierPublication: { requiredRoles: ["data_steward"], minApprovals: 1 },
  },
  lifecycle: {
    initialState: "draft",
    states: ["draft", "published"],
    transitions: [
      { event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "supplierPublication" },
    ],
  },
};

// Ensure the "supplier" model is published under tenant1 (idempotent across
// re-runs of this script against a long-lived staging stack).
async function ensureSupplierModelPublished(token) {
  const hasRequiredLabels = (model) => {
    const attributes = model?.definition?.attributes;
    const labelFor = (name) => attributes?.find((attribute) => attribute?.name === name)?.label;
    return labelFor("legalName") === "Юридическое наименование" && labelFor("taxId") === "ИНН";
  };
  const hasRequiredPresentation = (model) => {
    const presentation = model?.definition?.presentation;
    return model?.status === "published"
      && presentation?.domainLabel === supplierModel.presentation.domainLabel
      && presentation?.singularLabel === supplierModel.presentation.singularLabel
      && presentation?.pluralLabel === supplierModel.presentation.pluralLabel
      && presentation?.titleAttribute === "legalName"
      && Array.isArray(presentation?.listAttributes)
      && presentation.listAttributes.length === 1
      && presentation.listAttributes[0] === "taxId"
      && hasRequiredLabels(model);
  };

  const current = await api("GET", "/models/supplier", token);
  if (current.status === 200 && hasRequiredPresentation(current.body)) return current.body;
  if (current.status !== 200 && current.status !== 404) {
    throw new Error(`GET /models/supplier returned ${current.status}: ${JSON.stringify(current.body)}`);
  }

  const list = await api("GET", "/models", token, undefined, 200);
  const existing = (list.body.items ?? []).find((model) => model.modelId === "supplier");
  if (!existing) {
    await api("POST", "/models", token, { modelId: "supplier", definition: supplierModel }, 202);
    await api("POST", "/models/supplier/publish", token, { baseVersion: 1, reason: "staging acceptance: publish supplier model" }, 202);
  } else {
    const existingLatestVersion = existing.latestVersion;
    await api("POST", "/models", token, { modelId: "supplier", definition: supplierModel }, 202);
    const version = await poll(`supplier model version after ${existingLatestVersion}`, async () => {
      const after = await api("GET", "/models", token, undefined, 200);
      const model = (after.body.items ?? []).find((item) => item.modelId === "supplier");
      return model && model.latestVersion > existingLatestVersion ? model.latestVersion : null;
    });
    await api("POST", "/models/supplier/publish", token, { baseVersion: version, reason: "staging acceptance: publish supplier model" }, 202);
  }

  const published = await poll("supplier model published with presentation", async () => {
    const after = await api("GET", "/models/supplier", token);
    return after.status === 200 && hasRequiredPresentation(after.body) ? after.body : null;
  });
  if (!published) throw new Error("supplier model did not reach published status with the required presentation");
  return published;
}

const results = {};
async function runCheck(number, name, fn) {
  try {
    const detail = await fn();
    results[number] = { number, name, status: "PASS", detail };
    process.stdout.write(`[${number}/7] PASS  ${name} — ${detail}\n`);
  } catch (error) {
    results[number] = { number, name, status: "FAIL", detail: error.message };
    process.stdout.write(`[${number}/7] FAIL  ${name} — ${error.message}\n`);
  }
}

async function main() {
  process.stdout.write(`[staging-acceptance] tenant1=${STAGING.tenant1} project=${PROJECT}\n`);

  const tokens = {};
  await runCheck(0, "token acquisition (not counted)", async () => {
    tokens.ingest = await getToken("ingest-user", dotenv.INGEST_USER_PASSWORD);
    tokens.reviewer = await getToken("reviewer-user", dotenv.REVIEWER_USER_PASSWORD);
    tokens.executor = await getToken("executor-user", dotenv.EXECUTOR_USER_PASSWORD);
    tokens.tenant2 = await getToken("tenant2-user", dotenv.TENANT2_USER_PASSWORD);
    return "obtained real Keycloak access tokens for ingest-user, reviewer-user, executor-user, tenant2-user";
  });
  delete results[0]; // scaffolding step, not one of the 7 required checks

  // ---- Check 1: unauthenticated request -> 401 ----
  await runCheck(1, "unauthenticated request rejected", async () => {
    const response = await fetch(`${API_BASE}/entities/supplier`);
    if (response.status !== 401) throw new Error(`expected 401 without a token, got ${response.status}`);
    return `GET /entities/supplier without Authorization header -> 401`;
  });

  // ---- Check 2: valid Keycloak JWT -> allowed call succeeds; prove real IdP signature ----
  await runCheck(2, "valid Keycloak JWT authorizes a real API call", async () => {
    const { payload } = decodeJwt(tokens.ingest);
    if (payload.iss !== OIDC_ISSUER_URI) throw new Error(`token iss is "${payload.iss}", expected the Keycloak realm "${OIDC_ISSUER_URI}"`);
    const kid = await verifyRealKeycloakSignature(tokens.ingest);
    const response = await api("GET", "/entities/supplier", tokens.ingest, undefined, 200);
    if (!Array.isArray(response.body.items)) throw new Error(`unexpected response shape: ${JSON.stringify(response.body)}`);
    return `GET /entities/supplier with a real Keycloak-issued JWT -> 200; iss=${payload.iss}; RS256 signature verified against live JWKS (kid=${kid})`;
  });

  // ---- Check 4: ingestion -> matching -> golden (runs before 3/5/6, which depend on its output) ----
  let entity;
  let externalId;
  await runCheck(4, "ingestion -> matching -> golden record", async () => {
    await ensureSupplierModelPublished(tokens.ingest);
    externalId = `staging-acceptance-${randomUUID().slice(0, 8)}`;
    const payload = { legalName: "Staging Acceptance Supplier LLC", taxId: "7707083893" };
    await api("POST", "/source-records", tokens.ingest, {
      sourceSystem: "staging-acceptance", sourceEntityType: "supplier", externalId,
      schemaVersion: 1, payload, checksum: checksumOf(payload),
    }, 202);
    entity = await poll("golden record after matching", async () => {
      const list = await api("GET", `/entities/supplier?externalId=${externalId}`, tokens.reviewer, undefined, 200);
      return list.body.items?.length > 0 ? list.body.items[0] : null;
    });
    // P3-I1: the master-records list summary now projects the business key (ИНН) and active source
    // systems so the UI list can show them without an N+1 fetch. Assert both are populated.
    const taxIdSummary = entity.summaryValues?.find((summary) => summary.attribute === "taxId");
    if (!taxIdSummary) throw new Error(`entity summaryValues is missing the taxId entry, expected an attribute="taxId" summary with value 7707083893`);
    if (taxIdSummary.value !== "7707083893") throw new Error(`entity summaryValues taxId value is ${JSON.stringify(taxIdSummary.value)}, expected 7707083893`);
    if (!(entity.sourceSystems ?? "").includes("staging-acceptance")) throw new Error(`entity summary sourceSystems is ${JSON.stringify(entity.sourceSystems)}, expected to include "staging-acceptance"`);
    return `source record ${externalId} ingested under tenant1 by ingest-user (app_worker pipeline ran) -> golden entity ${entity.entityId} v${entity.version}, state=${entity.lifecycleState}, ИНН=${taxIdSummary.value}, источники=${entity.sourceSystems}`;
  });

  // ---- Check 3: tenant isolation ----
  await runCheck(3, "tenant isolation (real tenant_id claim)", async () => {
    if (!entity) throw new Error("prerequisite check 4 (ingestion/matching/golden) did not produce an entity");
    const { payload: tenant2Payload } = decodeJwt(tokens.tenant2);
    if (tenant2Payload.tenant_id !== STAGING.tenant2) throw new Error(`tenant2-user token tenant_id claim is ${tenant2Payload.tenant_id}, expected ${STAGING.tenant2}`);
    const asTenant1 = await api("GET", `/entities/supplier?externalId=${externalId}`, tokens.reviewer, undefined, 200);
    if (!(asTenant1.body.items ?? []).some((item) => item.entityId === entity.entityId)) {
      throw new Error("tenant1 (reviewer-user) could not see the entity it created — cannot even assert isolation");
    }
    const asTenant2List = await api("GET", `/entities/supplier?externalId=${externalId}`, tokens.tenant2, undefined, 200);
    if ((asTenant2List.body.items ?? []).some((item) => item.entityId === entity.entityId)) {
      throw new Error("tenant2-user's JWT (different tenant_id) unexpectedly saw tenant1's entity in the list endpoint");
    }
    const asTenant2Direct = await api("GET", `/entities/supplier/${entity.entityId}`, tokens.tenant2);
    if (asTenant2Direct.status !== 404) {
      throw new Error(`tenant2-user direct GET of tenant1's golden record returned HTTP ${asTenant2Direct.status}; expected exactly HTTP 404`);
    }
    return `tenant1 (reviewer-user, tenant_id=${STAGING.tenant1}) sees entity ${entity.entityId}; tenant2-user (tenant_id=${STAGING.tenant2}) sees neither in the list (0 items) nor by direct GET (${asTenant2Direct.status})`;
  });

  // ---- Check 5: independent approval + self-approval/self-publication SoD rejection ----
  let publishedGolden;
  await runCheck(5, "independent approval + self-approval/self-publication rejected (SoD)", async () => {
    if (!entity) throw new Error("prerequisite check 4 (ingestion/matching/golden) did not produce an entity");
    const current = await api("GET", `/entities/supplier/${entity.entityId}`, tokens.reviewer, undefined, 200);
    const changeRequest = await api("POST", `/entities/${entity.entityId}/change-requests`, tokens.executor, {
      baseVersion: current.body.version,
      reason: "staging acceptance: correct legal name",
      changes: [{ op: "replace", path: "/legalName", value: "Staging Acceptance Supplier Ltd (Corrected)" }],
    }, 202);
    const changeRequestId = changeRequest.body.commandId;
    await api("POST", `/change-requests/${changeRequestId}/submit`, tokens.executor, undefined, 202);

    const selfApprove = await api("POST", `/change-requests/${changeRequestId}/approve`, tokens.executor, { reason: "self-approval attempt" });
    if (selfApprove.status !== 403) throw new Error(`executor-user (author) self-approval returned HTTP ${selfApprove.status}; expected exactly HTTP 403`);

    await api("POST", `/change-requests/${changeRequestId}/approve`, tokens.reviewer, { reason: "independent review: legal name correction verified" }, 202);

    const selfPublish = await api("POST", `/change-requests/${changeRequestId}/publish`, tokens.executor, undefined);
    if (selfPublish.status !== 403) throw new Error(`executor-user (author) self-publication returned HTTP ${selfPublish.status}; expected exactly HTTP 403`);

    await api("POST", `/change-requests/${changeRequestId}/publish`, tokens.reviewer, undefined, 202);
    publishedGolden = await poll("published golden record after independent publication", async () => {
      const view = await api("GET", `/entities/supplier/${entity.entityId}`, tokens.reviewer, undefined, 200);
      return view.body.payload?.legalName === "Staging Acceptance Supplier Ltd (Corrected)" && view.body.version > current.body.version
        ? view.body : null;
    });
    return `author executor-user: self-approve rejected (${selfApprove.status}), self-publish rejected (${selfPublish.status}); independent reviewer-user: approve 202, publish 202 -> golden v${publishedGolden.version}`;
  });

  // ---- Check 6: restart persistence ----
  await runCheck(6, "restart persistence (database + application)", async () => {
    if (!entity) throw new Error("prerequisite check 4 (ingestion/matching/golden) did not produce an entity");
    const expected = publishedGolden ?? entity;
    const restart = run(["restart", "database", "application"], { stdio: "inherit" });
    if (restart.status !== 0) throw new Error(`docker compose restart database application exited ${restart.status}`);
    await poll("compose health after restart", () => {
      const ps = run(["ps", "--format", "json"], { stdio: "pipe" });
      const services = ps.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const database = services.find((service) => service.Service === "database");
      const application = services.find((service) => service.Service === "application");
      return database?.Health === "healthy" && application?.Health === "healthy" ? true : null;
    }, 180_000);
    const after = await poll("golden record readable after restart", async () => {
      const view = await api("GET", `/entities/supplier/${entity.entityId}`, tokens.reviewer);
      return view.status === 200 ? view.body : null;
    }, 120_000);
    if (after.entityId !== entity.entityId) throw new Error(`entity id changed across restart: was ${entity.entityId}, now ${after.entityId}`);
    if (after.version < expected.version) throw new Error(`golden version regressed across restart: was v${expected.version}, now v${after.version}`);
    if (after.payload?.legalName !== expected.payload?.legalName) {
      throw new Error(`golden payload did not survive restart: expected legalName ${JSON.stringify(expected.payload?.legalName)}, got ${JSON.stringify(after.payload?.legalName)}`);
    }
    return `database+application restarted and became healthy; golden entity ${after.entityId} v${after.version} (legalName=${after.payload.legalName}) still present via persistent volumes`;
  });

  // ---- Check 7: least-privilege runtime credential cannot run worker/admin functions ----
  await runCheck(7, "app_runtime cannot execute worker/admin DB functions", async () => {
    const workerDenied = dbQueryExpectDenied(
      "SELECT mdm_api.claim_pipeline_events('staging-acceptance-probe', ARRAY['golden-record.published.v1'], 1);");
    const adminDenied = dbQueryExpectDenied(
      `SELECT mdm_api.grant_actor_role('${STAGING.tenant1}'::uuid, 'staging-acceptance-probe', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${STAGING.executorSub}', 'data_steward', 'staging acceptance probe (must be denied)');`);
    return `app_runtime denied mdm_api.claim_pipeline_events (worker fn: ${workerDenied.split("\n")[0]}) and mdm_api.grant_actor_role (admin fn: ${adminDenied.split("\n")[0]})`;
  });

  process.stdout.write("\n=== STAGING ACCEPTANCE SUMMARY ===\n");
  const total = 7;
  let passed = 0;
  for (let number = 1; number <= total; number += 1) {
    const result = results[number];
    if (!result) {
      process.stdout.write(`${number}. MISSING — check did not run\n`);
      continue;
    }
    if (result.status === "PASS") passed += 1;
    process.stdout.write(`${number}. ${result.status} — ${result.name}${result.status === "FAIL" ? `: ${result.detail}` : ""}\n`);
  }
  process.stdout.write(`\nSTAGING-ACCEPTANCE: ${passed}/${total} PASS\n`);
  if (passed !== total) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  process.stderr.write(`\nSTAGING-ACCEPTANCE: fatal error before all checks completed: ${error.stack ?? error.message}\n`);
  process.stdout.write("\nSTAGING-ACCEPTANCE: 0/7 PASS\n");
  process.exitCode = 1;
}
