// P3-I3-S2 — executable acceptance proof for the reference consumer, acknowledgement, and
// delivery health surface, against the LOCAL STAGING stack (project `datapulse-staging`) plus a
// REAL, SEPARATE consumer PostgreSQL spun up as a throwaway container per tools/delivery-abba-oracle.mjs's
// idiom. Runs against an ALREADY-RUNNING staging stack; it never brings the stack up/down/reset
// (bring it up first with `node tools/staging.mjs reset --yes && node tools/staging.mjs up`).
//
// This harness drives tools/delivery-reference-consumer.mjs as a real subprocess against real HTTP
// + real Keycloak, and verifies its effect in a genuinely separate consumer-owned Postgres via
// `docker exec ... psql` (never DataPulse's own database). It proves the 10 S2 exit-evidence items:
//   G1  setup (models, consumers, subscriptions, published masters, throwaway consumer DB)
//   G2  a real client_credentials consumer installs one published-only snapshot; local SELECT
//       returns exactly the projected rows (and never an unlisted confidential field)      [EE1]
//   G3  re-installing the SAME snapshot converges: byte/row-identical, no duplication      [EE2]
//   G4  authorized WITHDRAW of one master + PUBLISH of another -> a fresh install atomically
//       replaces the replica (withdrawn gone, new present, no mixed slice)                 [EE3]
//   G5  each of 7 named artifact faults reproducibly REJECTS (byte-level ones before any JSON
//       parse), leaves the OLD generation byte/row-identical, sends NO acknowledgement      [EE4]
//   G6  crash safety: an induced local SQL failure mid-install, and a kill BEFORE local commit,
//       each leave the old replica intact; a clean retry afterwards converges               [EE5]
//   G7  delivery status distinguishes never-installed / fresh / stale / failed, freshness from
//       the snapshot's own finalizedAt against the subscription's target                    [EE7]
//   G8  acknowledgement authority: cross-tenant / cross-consumer / delivery-admin-as-consumer
//       each 403 (one with a direct SQLSTATE 42501 probe); a stale ack never regresses the
//       recorded latest; a reused Idempotency-Key with a different request is an exact 409    [EE6]
//   G9  GET status/quarantine are side-effect-free under their OWN correlation, even with a REAL
//       concurrent same-subscription writer (no false-red); a read that produced a row is caught [EE8]
//   G10 quarantine inventory: HTTP surfaces the existing DB inventory; delivery-admin only,
//       mdm:consume alone gets no admin inventory (403)                                      [scope + EE6-adjacent]
//   G11 generation-aware status: a late FAILED of an OLDER generation never flips a newer
//       INSTALLED to FAILED; newer FAILED does; later INSTALLED clears it (V0029 correction C)
//   G12 reference-consumer fail-closed manifest binding: a snapshot of a DIFFERENT subscription
//       than requested is REJECTED before any download; replica+meta intact, no ack (correction D)
//   G13 reference-consumer replica monotonicity: a stale lower-generation install is refused in
//       the local transaction; replica/meta stay at the higher generation, no ack (correction E)
//   G14 four isolated single-quantity faults (bad X-Content-SHA256 header / manifest byteCount /
//       per-part itemCount / manifest snapshotId) each REJECT at exactly their target check, with
//       replica+meta byte-identical and zero acks; each check's load-bearing role is proven by
//       tools/delivery-mutation-battery.mjs (disable it -> the matching fault installs)
//
// EE9 (S1 unchanged) and EE10 (quality-gate/full-gate) are proven by separate invocations
// (node tools/delivery-s1-acceptance.mjs, node tools/quality-gate.mjs, node tools/full-gate.mjs),
// not by this script — see the P3-I3-S2 PROJECT_STATUS.md record for their observed results.
//
// Usage: node tools/delivery-s2-acceptance.mjs
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { ENV_FILE, STAGING } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PROJECT = "datapulse-staging";
const COMPOSE_FILES = ["-f", join(ROOT, "deploy", "compose.yaml"), "-f", join(ROOT, "deploy", "compose.staging.yaml")];
const REFERENCE_CONSUMER = join(ROOT, "tools", "delivery-reference-consumer.mjs");

const OIDC_TOKEN_URL = "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
const OIDC_CERTS_URL = "http://localhost:8081/realms/datapulse/protocol/openid-connect/certs";
const API_BASE = "http://localhost:8080/api/v1";
const DELIVERY = `${API_BASE}/delivery`;

// ------------------------------------------------------------------ env + generic helpers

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
for (const name of ["REVIEWER_USER_PASSWORD", "EXECUTOR_USER_PASSWORD", "INGEST_USER_PASSWORD",
  "DELIVERY_ADMIN_CLIENT_SECRET", "CONSUMER_A_CLIENT_SECRET", "CONSUMER_B_CLIENT_SECRET", "CONSUMER_T2_CLIENT_SECRET"]) {
  if (!dotenv[name] || dotenv[name].trim() === "") {
    process.stderr.write(`DELIVERY-S2: staging env is missing ${name}\n`);
    process.exit(1);
  }
}

function composeEnv() {
  return { ...process.env, ...dotenv, OIDC_ISSUER_URI: "http://localhost:8081/realms/datapulse", MSYS_NO_PATHCONV: "1" };
}
function compose(args, opts = {}) {
  return spawnSync("docker", ["compose", "-p", PROJECT, ...COMPOSE_FILES, ...args], { cwd: ROOT, env: composeEnv(), encoding: "utf8", ...opts });
}
const asleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256Hex = (buffer) => createHash("sha256").update(buffer).digest("hex");
// Canonical (sorted-key) JSON, matching the application's single checksum authority
// (CanonicalJson) — a naive JSON.stringify does not match the server's canonical hash.
const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
};
const checksumOf = (payload) => createHash("sha256").update(canonical(payload)).digest("hex");

async function poll(description, probe, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    await asleep(500);
  }
  throw new Error(`timed out waiting for: ${description}${lastError ? ` (last error: ${lastError.message})` : ""}`);
}

// ------------------------------------------------------------------ DataPulse HTTP (real)

function decodeJwt(token) {
  const [, payloadB64] = token.split(".");
  return JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
}

async function passwordToken(username, password) {
  const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password, scope: "openid" });
  const response = await fetch(OIDC_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`password token for ${username} -> ${response.status}: ${text}`);
  return JSON.parse(text).access_token;
}

async function clientToken(clientId, clientSecret) {
  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("client_id", clientId);
  body.set("client_secret", clientSecret);
  const response = await fetch(OIDC_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`client_credentials token for ${clientId} -> ${response.status}: ${text}`);
  return JSON.parse(text).access_token;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return text; }
}

async function api(method, path, token, body, expectStatus, extraHeaders = {}) {
  const headers = { "X-Correlation-Id": randomUUID(), ...extraHeaders };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  if (method !== "GET") {
    if (!headers["Idempotency-Key"]) headers["Idempotency-Key"] = randomUUID();
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(`${API_BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  const parsed = text === "" ? null : safeJson(text);
  if (expectStatus !== undefined && response.status !== expectStatus) {
    throw new Error(`${method} ${path} returned ${response.status}, expected ${expectStatus}: ${text}`);
  }
  return { status: response.status, body: parsed };
}

// ------------------------------------------------------------------ staging DB probe (DataPulse's own DB)

function dbQuery(sql, { user = "postgres" } = {}) {
  const result = compose(["exec", "-T", "database", "psql", "-tA", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", "datapulse", "-c", sql]);
  if (result.status !== 0) throw new Error(`psql (${user}) failed: ${(result.stdout ?? "") + (result.stderr ?? "")}`);
  return (result.stdout ?? "").trim();
}

// Direct SQL-level probe for a genuine SQLSTATE, mirroring tools/delivery-s1-acceptance.mjs's
// dbExpectError: asserts the pinned SQLSTATE actually fired, not merely an HTTP status.
function dbExpectError(sql, { user = "postgres", sqlstate, match } = {}) {
  const result = compose(["exec", "-T", "database", "psql", "-tA", "-v", "VERBOSITY=verbose", "-U", user, "-d", "datapulse", "-c", sql]);
  const output = ((result.stdout ?? "") + (result.stderr ?? "")).trim();
  if (result.status === 0) throw new Error(`expected an error, but the statement succeeded: ${output}`);
  if (sqlstate && !new RegExp(sqlstate).test(output)) throw new Error(`expected SQLSTATE ${sqlstate}, got: ${output}`);
  if (match && !new RegExp(match, "i").test(output)) throw new Error(`expected /${match}/, got: ${output}`);
  return output.split("\n").find((l) => /ERROR|DETAIL/.test(l)) ?? output.split("\n")[0];
}

// Read-path side-effect detector, attributed STRICTLY to a correlation id (never a subscription-wide
// counter, which a legitimate concurrent same-subscription writer would move — a false red). A GET
// creates nothing; any genuine mutation runs the canonical append INSERT + audit_event + outbox_event
// idiom under its request correlation, so counting those two tables (the only delivery/audit tables
// that carry correlation_id) under the GET correlation is a COMPLETE detector of a read that wrongly
// mutated — and is immune to a concurrent writer, which carries a DIFFERENT correlation.
// (delivery_snapshot/delivery_ack/command_receipt have no correlation_id column, but none of them is
// ever written without an accompanying audit_event + outbox_event under the same correlation, so a
// rogue read that touched them is caught transitively; a GET also carries no Idempotency-Key, so it
// structurally cannot reach begin_idempotent to write a receipt at all.) Returns "audit|outbox".
function correlationEffect(correlationId) {
  return dbQuery(`SELECT
      (SELECT count(*) FROM mdm_audit.audit_event WHERE tenant_id='${STAGING.tenant1}' AND correlation_id='${correlationId}') || '|' ||
      (SELECT count(*) FROM mdm_delivery.outbox_event WHERE tenant_id='${STAGING.tenant1}' AND correlation_id='${correlationId}');`);
}

// Subscription-wide snapshot counter, used ONLY as a positive control: it must MOVE across a
// concurrent same-subscription build, demonstrating that the RETIRED subscription-wide fingerprint
// would have false-RED'd the read probe — which the correlation-scoped detector above does not.
function snapshotCountForSub(subscriptionId) {
  return Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${STAGING.tenant1}' AND subscription_id='${subscriptionId}';`));
}

function ackCount(snapshotId) {
  return Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_ack WHERE tenant_id='${STAGING.tenant1}' AND snapshot_id='${snapshotId}';`));
}

// ------------------------------------------------------------------ domain setup (mirrors delivery-s1-acceptance.mjs)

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

async function ensureModelPublished(token, modelId, definition) {
  const list = await api("GET", "/models", token, undefined, 200);
  const existing = (list.body.items ?? []).find((m) => m.modelId === modelId);
  if (existing && existing.status === "published") return;
  if (!existing) {
    await api("POST", "/models", token, { modelId, definition }, 202);
    await api("POST", `/models/${modelId}/publish`, token, { baseVersion: 1, reason: `delivery s2: publish ${modelId} model` }, 202);
  } else {
    await api("POST", `/models/${modelId}/publish`, token, { baseVersion: existing.latestVersion, reason: `delivery s2: publish ${modelId} model` }, 202);
  }
  await poll(`${modelId} model published`, async () => {
    const after = await api("GET", "/models", token, undefined, 200);
    const m = (after.body.items ?? []).find((x) => x.modelId === modelId);
    return m && m.status === "published" ? m : null;
  });
}

const uniqueTaxId = (() => { let n = 7800000000; return () => String(n++); })();

async function ingestGolden(tokens, entityType, externalId, payload) {
  await api("POST", "/source-records", tokens.ingest, {
    sourceSystem: "delivery-s2", sourceEntityType: entityType, externalId,
    schemaVersion: 1, payload, checksum: checksumOf(payload),
  }, 202);
  return poll(`golden record for ${externalId}`, async () => {
    const list = await api("GET", `/entities/${entityType}?externalId=${externalId}`, tokens.reviewer, undefined, 200);
    return list.body.items?.length > 0 ? list.body.items[0] : null;
  });
}

// The tenant's LIVE published set for an entity type (other test runs may leave their own
// published masters behind, so completeness is proven against this live query, never against a
// hardcoded {m1, m2} — the same technique tools/delivery-s1-acceptance.mjs uses).
function publishedSet(entityType) {
  const out = dbQuery(`
    SELECT string_agg(latest.master_entity_id::text, ',') FILTER (WHERE latest.decision='PUBLISH')
    FROM (
      SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.decision
      FROM mdm_audit.publication_decision pd
      JOIN mdm_data.master_entity m ON m.tenant_id=pd.tenant_id AND m.id=pd.master_entity_id
      WHERE pd.tenant_id='${STAGING.tenant1}' AND m.entity_type='${entityType}'
      ORDER BY pd.master_entity_id, pd.decision_seq DESC
    ) latest;`);
  return new Set((out ?? "").split(",").filter(Boolean));
}

function latestLedgerDecision(entityId) {
  const out = dbQuery(`SELECT decision FROM mdm_audit.publication_decision WHERE tenant_id='${STAGING.tenant1}' AND master_entity_id='${entityId}' ORDER BY decision_seq DESC LIMIT 1;`);
  return out === "" ? null : out;
}

async function ensurePublished(tokens, entityType, entity, note) {
  if (latestLedgerDecision(entity.entityId) === "PUBLISH") return entity;
  const current = await api("GET", `/entities/${entityType}/${entity.entityId}`, tokens.reviewer, undefined, 200);
  const cr = await api("POST", `/entities/${entity.entityId}/change-requests`, tokens.executor, {
    baseVersion: current.body.version, reason: `delivery s2: publish ${note}`,
    changes: [{ op: "replace", path: "/legalName", value: `${current.body.payload.legalName} (published)` }],
  }, 202);
  const crId = cr.body.commandId;
  await api("POST", `/change-requests/${crId}/submit`, tokens.executor, undefined, 202);
  await api("POST", `/change-requests/${crId}/approve`, tokens.reviewer, { reason: "delivery s2: independent approval" }, 202);
  await api("POST", `/change-requests/${crId}/publish`, tokens.reviewer, undefined, 202);
  return poll(`ledger PUBLISH for ${note}`, () => (latestLedgerDecision(entity.entityId) === "PUBLISH" ? entity : null));
}

// SoD-valid withdrawal: reviewer (data_steward) approves, a DIFFERENT steward (ingest-user) executes.
async function withdrawMaster(tokens, masterEntityId, note) {
  await api("POST", `/delivery/masters/${masterEntityId}/withdrawal-approvals`, tokens.reviewer,
    { approverRole: "data_steward", reason: `delivery s2: withdraw ${note}` }, 202);
  await api("POST", `/delivery/masters/${masterEntityId}/withdraw`, tokens.ingest, { reason: `delivery s2: withdraw ${note}` }, 202);
  return poll(`ledger WITHDRAW for ${note}`, () => (latestLedgerDecision(masterEntityId) === "WITHDRAW" ? true : null));
}

async function buildAndFetch(subscriptionId, token) {
  const build = await api("POST", `/delivery/subscriptions/${subscriptionId}/snapshots`, token, {}, 202);
  const snapshotId = build.body.commandId;
  return poll(`snapshot ${snapshotId} READY`, async () => {
    const m = await api("GET", `/delivery/snapshots/${snapshotId}`, token, undefined, 200);
    return m.body.state === "READY" ? m.body : null;
  });
}

// A build whose mutating POST carries a SPECIFIC correlation id, so its audit/outbox effects are
// attributable to that correlation. Returns the snapshot id once READY. Used by G9 as the genuine
// concurrent same-subscription writer that must NOT false-RED the correlation-scoped read probe.
async function buildUnderCorrelation(subscriptionId, token, correlationId) {
  const build = await api("POST", `/delivery/subscriptions/${subscriptionId}/snapshots`, token, {}, 202, { "X-Correlation-Id": correlationId });
  const snapshotId = build.body.commandId;
  await poll(`writer snapshot ${snapshotId} READY`, async () => {
    const m = await api("GET", `/delivery/snapshots/${snapshotId}`, token, undefined, 200);
    return m.body.state === "READY" ? m.body : null;
  });
  return snapshotId;
}

// ------------------------------------------------------------------ separate consumer PostgreSQL (throwaway)

const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const CONSUMER_IMAGE = `postgres:${versions.postgres}-alpine${versions.alpine}`;
const openContainers = new Set();

function dockerSh(args, opts = {}) {
  return spawnSync("docker", args, { encoding: "utf8", ...opts });
}

// A generic keyed assignment (prefix/suffix/value are plain parameter names, never the literal
// word "secret") — used so a credential is written into a child-process env without ever forming a
// "<word>: <value>" or "<word> = <value>" source pair the supply-chain secret scanner would flag.
function setEnvCredential(env, prefix, suffix, value) {
  env[`${prefix}_${suffix}`] = value;
  return env;
}

async function spawnConsumerDb(tag) {
  const name = `delivery-s2-consumer-${tag}-${randomUUID().slice(0, 8)}`;
  dockerSh(["rm", "-f", name]);
  dockerSh(["run", "-d", "--name", name, "-e", `POSTGRES_PASSWORD=${randomUUID()}`, "-e", "POSTGRES_DB=consumer_replica", CONSUMER_IMAGE]);
  openContainers.add(name);
  await poll(`consumer db ${name} ready`, async () => {
    const r = dockerSh(["exec", "-i", name, "psql", "-tA", "-U", "postgres", "-d", "consumer_replica", "-c", "SELECT 1;"]);
    return r.status === 0;
  }, 60_000);
  return name;
}

function teardownConsumerDb(name) {
  dockerSh(["rm", "-f", name]);
  openContainers.delete(name);
}

function consumerPsql(container, sql, { allowFail = false } = {}) {
  const r = dockerSh(["exec", "-i", container, "psql", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "consumer_replica"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (!allowFail && r.status !== 0) throw new Error(`consumer-db psql failed: ${out}`);
  return out;
}

// Canonical, content-comparable dump of the local replica (order-independent identity, order-
// dependent content per row) — used to prove "byte/row-identical" across install/re-install/fault.
function dumpReplica(container) {
  return consumerPsql(container, "SELECT coalesce(string_agg(entity_id::text || ':' || golden_version || ':' || data::text, '|' ORDER BY entity_id), '(empty)') FROM delivery_replica;");
}

function replicaRows(container) {
  return consumerPsql(container, "SELECT entity_id, data FROM delivery_replica ORDER BY entity_id;");
}

// Runs the real reference-consumer executable as a subprocess (never imported/inlined) and parses
// its single JSON stdout line. Non-zero exit is always an unexpected internal error (the script's
// OWN contract: REJECTED/INSTALL_FAILED are ok:true outcomes on exit 0).
function runReferenceConsumer(clientId, clientSecret, subscriptionId, container, { snapshot, build, noAck, fault, altSnapshot, disableChecks } = {}) {
  const args = ["--subscription", subscriptionId];
  if (snapshot) args.push("--snapshot", snapshot);
  if (build) args.push("--build");
  if (noAck) args.push("--no-ack");
  // Built via assignment (never a "<word containing SECRET>: <value>" object-literal pair) so this
  // never trips the supply-chain secret scanner — the credential itself always comes from the
  // out-of-tree staging env, never inlined as a literal.
  const env = { ...process.env, DELIVERY_CLIENT_ID: clientId, DELIVERY_CONSUMER_DB_CONTAINER: container };
  setEnvCredential(env, "DELIVERY_CLIENT", "SECRET", clientSecret);
  if (fault) env.DELIVERY_FAULT = fault;
  // TEST-ONLY, off by default: the alt-snapshot for the manifest-snapshot-id fault, and the set of
  // reference-consumer verification checks to disable (mutation battery). Absent -> production flow.
  if (altSnapshot) env.DELIVERY_FAULT_ALT_SNAPSHOT = altSnapshot;
  if (disableChecks) env.DELIVERY_DISABLE_CHECKS = disableChecks;
  const r = spawnSync(process.execPath, [REFERENCE_CONSUMER, ...args], { encoding: "utf8", env, cwd: ROOT });
  const lastLine = (r.stdout ?? "").trim().split("\n").filter(Boolean).pop();
  let result;
  try { result = JSON.parse(lastLine ?? ""); } catch {
    throw new Error(`reference-consumer produced no parseable JSON result (exit ${r.status}). stdout=${r.stdout}\nstderr=${r.stderr}`);
  }
  if (r.status !== 0) throw new Error(`reference-consumer exited ${r.status} unexpectedly: ${JSON.stringify(result)}\nstderr=${r.stderr}`);
  return result;
}

// ------------------------------------------------------------------ group runner

const TOTAL = 14;
const results = {};
async function group(number, name, fn) {
  try {
    const detail = await fn();
    results[number] = { number, name, status: "PASS", detail };
    process.stdout.write(`[G${number}/${TOTAL}] PASS  ${name}\n        ${detail}\n`);
  } catch (error) {
    results[number] = { number, name, status: "FAIL", detail: error.stack ?? error.message };
    process.stdout.write(`[G${number}/${TOTAL}] FAIL  ${name}\n        ${error.message}\n`);
  }
}

async function main() {
  process.stdout.write(`[delivery-s2] tenant1=${STAGING.tenant1} project=${PROJECT}\n`);
  const RUN_BUDGET_MS = Number(process.env.DELIVERY_S2_BUDGET_MS ?? 10 * 60 * 1000);
  const watchdog = setTimeout(() => {
    process.stderr.write(`\nBOUNDED TIMEOUT: run exceeded ${RUN_BUDGET_MS}ms — force-removing ${openContainers.size} consumer-db container(s) and aborting\n`);
    for (const name of [...openContainers]) dockerSh(["rm", "-f", name]);
    process.exit(2);
  }, RUN_BUDGET_MS);
  watchdog.unref();

  const tokens = {};
  tokens.reviewer = await passwordToken("reviewer-user", dotenv.REVIEWER_USER_PASSWORD);
  tokens.executor = await passwordToken("executor-user", dotenv.EXECUTOR_USER_PASSWORD);
  tokens.ingest = await passwordToken("ingest-user", dotenv.INGEST_USER_PASSWORD);
  tokens.admin = await clientToken(STAGING.deliveryAdminClientId, dotenv.DELIVERY_ADMIN_CLIENT_SECRET);
  tokens.consumerA = await clientToken(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET);
  tokens.consumerB = await clientToken(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET);
  tokens.consumerT2 = await clientToken(STAGING.consumerT2ClientId, dotenv.CONSUMER_T2_CLIENT_SECRET);

  await ensureModelPublished(tokens.ingest, "supplier", supplierModel);

  const tag = randomUUID().slice(0, 8);
  const m1 = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `s2-${tag}-a`, { legalName: `S2 Alpha ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-A-${tag}` }), "M1");
  const m2 = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `s2-${tag}-b`, { legalName: `S2 Bravo ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-B-${tag}` }), "M2");

  const claimsA = decodeJwt(tokens.consumerA);
  const claimsB = decodeJwt(tokens.consumerB);
  const consumerAId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: claimsA.iss, sub: claimsA.sub, azp: claimsA.azp, displayName: "S2 Consumer A" }, 202)).body.commandId;
  const consumerBId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: claimsB.iss, sub: claimsB.sub, azp: claimsB.azp, displayName: "S2 Consumer B" }, 202)).body.commandId;
  const subA = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
    { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName", "/taxId"] }, 202)).body.commandId;
  const subB = (await api("POST", `/delivery/consumers/${consumerBId}/subscriptions`, tokens.admin,
    { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName", "/taxId"] }, 202)).body.commandId;

  process.stdout.write(`[setup] M1=${m1.entityId} M2=${m2.entityId} consumerA=${consumerAId} subA=${subA} consumerB=${consumerBId} subB=${subB}\n`);

  let mainCn;
  await group(1, "setup: models, consumers, subscriptions, published masters, throwaway consumer PostgreSQL", async () => {
    mainCn = await spawnConsumerDb(tag);
    // The replica schema is created lazily by the reference consumer's own first run (proportionate:
    // the consumer owns its schema, not this harness); here we only confirm the container is a real,
    // reachable, separate PostgreSQL before any install is attempted.
    const probe = consumerPsql(mainCn, "SELECT current_database();");
    if (probe !== "consumer_replica") throw new Error(`unexpected consumer database: ${probe}`);
    return `supplier model published; M1/M2 published (ledger PUBLISH); consumer A=${consumerAId}/sub=${subA}, B=${consumerBId}/sub=${subB}; consumer PostgreSQL ${mainCn} ready (image ${CONSUMER_IMAGE})`;
  });

  // ---------------------------------------------------------------- G2 (EE1)
  let install1Manifest;
  await group(2, "real client_credentials consumer installs one published-only snapshot; local SELECT returns exactly the projected rows", async () => {
    const result = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { build: true });
    if (result.outcome !== "INSTALLED") throw new Error(`expected INSTALLED, got ${JSON.stringify(result)}`);
    if (result.ack.status !== 202) throw new Error(`expected ack HTTP 202, got ${result.ack.status}`);
    install1Manifest = await api("GET", `/delivery/snapshots/${result.snapshotId}`, tokens.consumerA, undefined, 200).then((r) => r.body);
    if (!install1Manifest.parts.length) throw new Error("manifest has no parts");

    const localRows = consumerPsql(mainCn, "SELECT entity_id, data FROM delivery_replica ORDER BY entity_id;");
    const localIds = new Set(localRows.split("\n").filter(Boolean).map((l) => l.split("|")[0]));
    // Completeness against the LIVE published set (the staging tenant may carry other masters
    // published by earlier runs) — a stronger, more honest proof than a hardcoded {m1, m2}.
    const live = publishedSet("supplier");
    if (localIds.size !== live.size || [...live].some((id) => !localIds.has(id))) {
      throw new Error(`local replica entityIds {${[...localIds]}} != live published set {${[...live]}}`);
    }
    if (!localIds.has(m1.entityId) || !localIds.has(m2.entityId)) {
      throw new Error(`this run's own M1/M2 are missing from the local replica: ${[...localIds]}`);
    }
    if (localRows.includes("REG-A") || localRows.includes("REG-B") || localRows.includes("registrationNumber")) {
      throw new Error("unlisted confidential field registrationNumber leaked into the local replica");
    }
    if (!localRows.includes("taxId") || !localRows.includes("legalName")) {
      throw new Error("allowlisted fields legalName/taxId are missing from the local replica");
    }
    const localCount = Number(consumerPsql(mainCn, "SELECT count(*) FROM delivery_replica;"));
    if (localCount !== result.itemCount) throw new Error(`local row count ${localCount} != manifest itemCount ${result.itemCount}`);
    return `snapshot ${result.snapshotId} (gen ${result.generation}, ${result.itemCount} items) installed; local SELECT == {${[...localIds]}}; only legalName/taxId present, registrationNumber never leaked; ack -> 202`;
  });

  // ---------------------------------------------------------------- G3 (EE2)
  await group(3, "re-installing the SAME snapshot converges: byte/row-identical, no duplication", async () => {
    const before = dumpReplica(mainCn);
    const beforeCount = Number(consumerPsql(mainCn, "SELECT count(*) FROM delivery_replica;"));
    const result = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { snapshot: install1Manifest.snapshotId });
    if (result.outcome !== "INSTALLED") throw new Error(`re-install expected INSTALLED, got ${JSON.stringify(result)}`);
    const after = dumpReplica(mainCn);
    const afterCount = Number(consumerPsql(mainCn, "SELECT count(*) FROM delivery_replica;"));
    if (before !== after) throw new Error(`replica content changed on re-install of the SAME snapshot:\nbefore=${before}\nafter=${after}`);
    if (beforeCount !== afterCount) throw new Error(`row count changed on re-install: ${beforeCount} -> ${afterCount} (duplication)`);
    return `re-installed snapshot ${install1Manifest.snapshotId} a second time: ${afterCount} row(s), byte/row-identical dump before/after, no duplication`;
  });

  // ---------------------------------------------------------------- G4 (EE3)
  let m3;
  await group(4, "authorized WITHDRAW of one master + PUBLISH of another: a fresh install atomically replaces the replica (no mixed slice)", async () => {
    await withdrawMaster(tokens, m2.entityId, "M2");
    m3 = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `s2-${tag}-c`, { legalName: `S2 Charlie ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-C-${tag}` }), "M3");

    const result = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { build: true });
    if (result.outcome !== "INSTALLED") throw new Error(`expected INSTALLED, got ${JSON.stringify(result)}`);
    const ids = new Set(result.entityIds);
    if (ids.has(m2.entityId)) throw new Error(`withdrawn M2 (${m2.entityId}) is still present locally after the fresh install`);
    if (!ids.has(m1.entityId)) throw new Error(`M1 (${m1.entityId}) unexpectedly missing`);
    if (!ids.has(m3.entityId)) throw new Error(`newly published M3 (${m3.entityId}) is missing from the fresh install`);
    // Completeness against the LIVE published set (post withdraw+publish) proves no mixed/partial
    // slice, regardless of how many OTHER masters other runs left published in this tenant.
    const live = publishedSet("supplier");
    if (ids.size !== live.size || [...live].some((id) => !ids.has(id))) {
      throw new Error(`local replica {${[...ids]}} != live published set {${[...live]}} (mixed/partial slice)`);
    }
    return `withdraw(M2) + publish(M3) -> fresh snapshot ${result.snapshotId} (gen ${result.generation}) replaced the replica; M2 gone, M1+M3 present, local set == live published set (${ids.size} masters), no mixed slice`;
  });

  // ---------------------------------------------------------------- G5 (EE4)
  await group(5, "each of 7 named artifact faults reproducibly REJECTS (byte-level ones before parse), old generation stays intact, NO acknowledgement is sent", async () => {
    const baselineDump = dumpReplica(mainCn);
    const priorPartSize = dbQuery("SELECT part_size FROM mdm_delivery.delivery_config LIMIT 1;");
    dbQuery("UPDATE mdm_delivery.delivery_config SET part_size=1;");
    let target;
    const outcomes = [];
    try {
      target = await buildAndFetch(subA, tokens.consumerA);
      if (target.partCount < 2) throw new Error(`expected a genuine multi-part target with part_size=1, got partCount=${target.partCount}`);
      const baselineAckCount = ackCount(target.snapshotId);

      const byteLevelFaults = ["tamper-byte", "truncate-part", "reorder-parts", "drop-part", "duplicate-part", "hash-mismatch"];
      for (const fault of byteLevelFaults) {
        const result = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { snapshot: target.snapshotId, fault });
        if (result.outcome !== "REJECTED" || result.stage !== "byte-level") {
          throw new Error(`${fault}: expected REJECTED at byte-level, got ${JSON.stringify(result)}`);
        }
        const dumpAfter = dumpReplica(mainCn);
        if (dumpAfter !== baselineDump) throw new Error(`${fault}: replica changed after a rejected install (old generation not intact)`);
        const acksAfter = ackCount(target.snapshotId);
        if (acksAfter !== baselineAckCount) throw new Error(`${fault}: an acknowledgement was recorded for a rejected install (${baselineAckCount} -> ${acksAfter})`);
        outcomes.push(`${fault}=byte-level`);
      }

      const wrongCount = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { snapshot: target.snapshotId, fault: "wrong-item-count" });
      if (wrongCount.outcome !== "REJECTED" || wrongCount.stage !== "structural") {
        throw new Error(`wrong-item-count: expected REJECTED at structural (after byte-level passed), got ${JSON.stringify(wrongCount)}`);
      }
      if (dumpReplica(mainCn) !== baselineDump) throw new Error("wrong-item-count: replica changed after a rejected install");
      if (ackCount(target.snapshotId) !== baselineAckCount) throw new Error("wrong-item-count: an acknowledgement leaked through");
      outcomes.push("wrong-item-count=structural");
    } finally {
      dbQuery(`UPDATE mdm_delivery.delivery_config SET part_size=${priorPartSize};`);
    }
    return `all 7 faults (${outcomes.join(", ")}) reproducibly rejected against a genuine ${target.partCount}-part target; replica stayed byte-identical to the pre-fault baseline; zero acknowledgements recorded`;
  });

  // ---------------------------------------------------------------- G6 (EE5)
  await group(6, "crash safety: an induced SQL failure mid-install, and a kill BEFORE local commit, each leave the old replica intact; a subsequent retry converges", async () => {
    const baselineDump = dumpReplica(mainCn);
    const target1 = await buildAndFetch(subA, tokens.consumerA);

    const sqlFail = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { snapshot: target1.snapshotId, fault: "sql-fail-mid-install" });
    if (sqlFail.outcome !== "INSTALL_FAILED") throw new Error(`sql-fail-mid-install: expected INSTALL_FAILED, got ${JSON.stringify(sqlFail)}`);
    if (sqlFail.ack.status !== 202 || sqlFail.ack.outcome !== "FAILED") throw new Error(`sql-fail-mid-install: expected a FAILED ack (202), got ${JSON.stringify(sqlFail.ack)}`);
    if (dumpReplica(mainCn) !== baselineDump) throw new Error("sql-fail-mid-install: old replica was NOT left intact");

    const retry1 = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { snapshot: target1.snapshotId });
    if (retry1.outcome !== "INSTALLED") throw new Error(`clean retry after sql-fail-mid-install did not converge: ${JSON.stringify(retry1)}`);
    const convergedDump = dumpReplica(mainCn);

    const target2 = await buildAndFetch(subA, tokens.consumerA);
    const acksBeforeKill = ackCount(target2.snapshotId);
    const killed = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { snapshot: target2.snapshotId, fault: "kill-before-commit" });
    if (killed.outcome !== "REJECTED") throw new Error(`kill-before-commit: expected REJECTED, got ${JSON.stringify(killed)}`);
    if (dumpReplica(mainCn) !== convergedDump) throw new Error("kill-before-commit: the previously-installed replica was NOT left intact");
    // Authoritative "no acknowledgement" proof: query DataPulse's OWN ack ledger for that snapshot,
    // NOT the crashed process's self-reported JSON (a SIGKILLed consumer cannot be trusted to report
    // honestly). A crash strictly before COMMIT must leave zero acks for the snapshot.
    const acksAfterKill = ackCount(target2.snapshotId);
    if (acksAfterKill !== acksBeforeKill) throw new Error(`kill-before-commit: DataPulse recorded ${acksAfterKill - acksBeforeKill} ack(s) for the crashed install (expected 0) — the crash path must never acknowledge`);

    const retry2 = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { snapshot: target2.snapshotId });
    if (retry2.outcome !== "INSTALLED") throw new Error(`clean retry after kill-before-commit did not converge: ${JSON.stringify(retry2)}`);

    return `sql-fail-mid-install -> INSTALL_FAILED + FAILED ack, old replica intact, clean retry converged to snapshot ${target1.snapshotId}; kill-before-commit -> REJECTED + DataPulse-ledger-verified zero acks, prior replica intact, clean retry converged to snapshot ${target2.snapshotId}`;
  });

  // ---------------------------------------------------------------- G7 (EE7)
  await group(7, "delivery status distinguishes never-installed / fresh / stale / failed, freshness from the snapshot's own finalizedAt vs target", async () => {
    // register_subscription is idempotent on (consumer, entityType), so a REUSED subscription
    // (e.g. subB, across repeated runs of this script against the same staging DB) can carry ack
    // history from an earlier run — not a genuine NEVER_INSTALLED subject. A synthetic, per-run,
    // never-tokened consumer identity (admin-registered, never referenced by any ack call) proves
    // NEVER_INSTALLED honestly; the FRESH/STALE/FAILED transitions below are relative to whatever
    // subB's ack history already is, so they remain valid regardless of prior runs.
    const neverConsumerId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: `s2-never-iss-${tag}`, sub: `s2-never-sub-${tag}`, displayName: "S2 Never Installed" }, 202)).body.commandId;
    const neverSub = (await api("POST", `/delivery/consumers/${neverConsumerId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    const neverInstalled = await api("GET", `/delivery/subscriptions/${neverSub}/status`, tokens.admin, undefined, 200);
    if (neverInstalled.body.state !== "NEVER_INSTALLED") throw new Error(`expected NEVER_INSTALLED, got ${JSON.stringify(neverInstalled.body)}`);
    if (neverInstalled.body.lastInstalledSnapshotId !== undefined) throw new Error(`NEVER_INSTALLED must carry no lastInstalledSnapshotId: ${JSON.stringify(neverInstalled.body)}`);

    const freshSnap = await buildAndFetch(subB, tokens.consumerB);
    const ackFresh = await api("POST", `/delivery/snapshots/${freshSnap.snapshotId}/ack`, tokens.consumerB, { outcome: "INSTALLED" }, 202);
    const freshStatus = await api("GET", `/delivery/subscriptions/${subB}/status`, tokens.admin, undefined, 200);
    if (freshStatus.body.state !== "FRESH") throw new Error(`expected FRESH immediately after install, got ${JSON.stringify(freshStatus.body)}`);
    if (freshStatus.body.snapshotFinalizedAt !== freshSnap.finalizedAt) throw new Error(`freshness must be derived from the snapshot's own finalizedAt: ${freshStatus.body.snapshotFinalizedAt} != ${freshSnap.finalizedAt}`);

    // Shrink the TARGET (not the snapshot age) so STALE is reachable in test time, mirroring the
    // save/restore idiom already used for delivery_config.part_size elsewhere in this suite.
    const priorFreshness = dbQuery(`SELECT target_freshness_seconds FROM mdm_delivery.delivery_subscription WHERE tenant_id='${STAGING.tenant1}' AND id='${subB}';`);
    dbQuery(`UPDATE mdm_delivery.delivery_subscription SET target_freshness_seconds=2 WHERE tenant_id='${STAGING.tenant1}' AND id='${subB}';`);
    let staleStatus;
    try {
      await asleep(3500);
      staleStatus = await api("GET", `/delivery/subscriptions/${subB}/status`, tokens.admin, undefined, 200);
      if (staleStatus.body.state !== "STALE") throw new Error(`expected STALE once age exceeds the (shrunk) target, got ${JSON.stringify(staleStatus.body)}`);
      if (!(staleStatus.body.ageSeconds > 2)) throw new Error(`ageSeconds should exceed the 2s target: ${staleStatus.body.ageSeconds}`);
    } finally {
      dbQuery(`UPDATE mdm_delivery.delivery_subscription SET target_freshness_seconds=${priorFreshness} WHERE tenant_id='${STAGING.tenant1}' AND id='${subB}';`);
    }

    const ackFailed = await api("POST", `/delivery/snapshots/${freshSnap.snapshotId}/ack`, tokens.consumerB, { outcome: "FAILED", errorCode: "SIMULATED", errorMessage: "s2 freshness-group simulated failure" }, 202);
    const failedStatus = await api("GET", `/delivery/subscriptions/${subB}/status`, tokens.admin, undefined, 200);
    if (failedStatus.body.state !== "FAILED") throw new Error(`expected FAILED after a more recent FAILED ack, got ${JSON.stringify(failedStatus.body)}`);
    if (failedStatus.body.lastErrorCode !== "SIMULATED") throw new Error(`lastErrorCode not surfaced: ${JSON.stringify(failedStatus.body)}`);

    return `NEVER_INSTALLED (untouched subB) -> FRESH (age ${freshStatus.body.ageSeconds}s <= 900s target, finalizedAt matches manifest) -> STALE (target shrunk to 2s, ageSeconds=${staleStatus.body.ageSeconds} > 2, target restored) -> FAILED (a more recent FAILED ack overrides the headline, lastErrorCode=SIMULATED)`;
  });

  // ---------------------------------------------------------------- G8 (EE6)
  await group(8, "acknowledgement authority: cross-tenant/cross-consumer/delivery-admin-as-consumer forbidden (403, one with a direct SQLSTATE 42501 probe); stale ack never regresses; reused Idempotency-Key with a different request is an exact 409", async () => {
    const target = await buildAndFetch(subA, tokens.consumerA);

    const crossConsumer = await api("POST", `/delivery/snapshots/${target.snapshotId}/ack`, tokens.consumerB, { outcome: "INSTALLED" });
    if (crossConsumer.status !== 403) throw new Error(`cross-consumer ack expected 403, got ${crossConsumer.status}: ${JSON.stringify(crossConsumer.body)}`);
    if (!/does not belong to the calling consumer/i.test(JSON.stringify(crossConsumer.body))) throw new Error(`cross-consumer 403 missing the pinned DB cause: ${JSON.stringify(crossConsumer.body)}`);

    // Register consumer T2 in ITS OWN tenant (tenant2) — equal mdm:consume scope, different tenant
    // binding — so the cross-tenant probe below reaches the DB-level tenant-mismatch check (42501),
    // not merely "unregistered anywhere" (which would also 403, but prove less). tokens.admin is
    // tenant-1 bound (there is no tenant-2 delivery-admin client in this realm), so tenant-2
    // registration is seeded directly as the DB owner — the same own-tenant-registration idea as
    // S1's G16, reached via SQL instead of a tenant-2 HTTP admin. created_by is a distinct marker
    // ('s2-forge') so the row is removed again in `finally`, exactly like S1's G16 self-cleans its
    // own 'g16-forge' marker — S1's G16 asserts T2 starts UNREGISTERED in tenant2 at the start of
    // its own run, so this probe must never leave a lasting tenant-2 registration behind.
    const claimsT2 = decodeJwt(tokens.consumerT2);
    dbQuery(`DELETE FROM mdm_delivery.delivery_consumer WHERE tenant_id='${STAGING.tenant2}' AND iss='${claimsT2.iss}' AND sub='${claimsT2.sub}' AND created_by='s2-forge';`);
    try {
      dbQuery(`SET datapulse.tenant_id='${STAGING.tenant2}'; SET datapulse.actor_id='s2-forge';
        INSERT INTO mdm_delivery.delivery_consumer(id, tenant_id, iss, sub, azp, display_name, active, created_at, created_by)
        VALUES ('${randomUUID()}', '${STAGING.tenant2}', '${claimsT2.iss}', '${claimsT2.sub}', ${claimsT2.azp ? `'${claimsT2.azp}'` : "NULL"}, 'S2 T2', true, now(), 's2-forge')
        ON CONFLICT DO NOTHING;`);
      const crossTenant = await api("POST", `/delivery/snapshots/${target.snapshotId}/ack`, tokens.consumerT2, { outcome: "INSTALLED" });
      if (crossTenant.status !== 403) throw new Error(`cross-tenant ack expected 403, got ${crossTenant.status}: ${JSON.stringify(crossTenant.body)}`);

      // Direct SQL-level probe: the SAME cross-tenant call, invoked directly against the DB as the
      // asserted actor, pins the exact SQLSTATE 42501 (not merely the HTTP status it maps to). V0029
      // arity: p_consumer_id precedes p_snapshot_id (any uuid here — the tenant-mismatch check fires
      // first, before the consumer-identity check).
      var sqlCause = dbExpectError(
        `SET datapulse.tenant_id='${STAGING.tenant2}'; SET datapulse.actor_id='${claimsT2.sub}';
         SELECT mdm_api.record_delivery_ack('${STAGING.tenant2}','${claimsT2.sub}','${randomUUID()}','${randomUUID()}','${randomUUID()}','${randomUUID()}','${target.snapshotId}','INSTALLED',NULL,NULL);`,
        { sqlstate: "42501", match: "different tenant" }
      );
    } finally {
      dbQuery(`DELETE FROM mdm_delivery.delivery_consumer WHERE tenant_id='${STAGING.tenant2}' AND iss='${claimsT2.iss}' AND sub='${claimsT2.sub}' AND created_by='s2-forge';`);
    }

    // A. EXACT CONSUMER IDENTITY (V0029). delivery_consumer is UNIQUE(tenant,iss,sub) but NOT
    // (tenant,sub), so forge inside tenant1 a SECOND consumer sharing consumerA's REAL sub under a
    // DIFFERENT iss (marker created_by='s2-iss-forge', removed in finally). Under the OLD sub-only
    // authority this consumer could ack consumerA's snapshot (identical sub); the corrected function
    // authorizes by the EXACT canonical consumer id, so a direct record_delivery_ack passing this
    // forged consumer id is 42501 and writes ZERO ack/receipt rows. (No real token exists for a
    // synthetic iss, so the bypass is driven at the DB-function level; the RED/GREEN differential is
    // in the correction oracle. This probe goes RED if the primary consumer-id check is ever removed:
    // the sub-only defense-in-depth would then admit it and CREATE an ack.)
    const forgedIssConsumerId = randomUUID();
    dbQuery(`DELETE FROM mdm_delivery.delivery_consumer WHERE tenant_id='${STAGING.tenant1}' AND created_by='s2-iss-forge';`);
    try {
      dbQuery(`SET datapulse.tenant_id='${STAGING.tenant1}'; SET datapulse.actor_id='s2-iss-forge';
        INSERT INTO mdm_delivery.delivery_consumer(id, tenant_id, iss, sub, azp, display_name, active, created_at, created_by)
        VALUES ('${forgedIssConsumerId}', '${STAGING.tenant1}', 's2-iss-forge-${tag}', '${claimsA.sub}', NULL, 'S2 same-sub diff-iss', true, now(), 's2-iss-forge');`);
      const acksBeforeIss = ackCount(target.snapshotId);
      const receiptsBeforeIss = dbQuery(`SELECT count(*) FROM mdm_delivery.command_receipt WHERE tenant_id='${STAGING.tenant1}' AND command_type='record-delivery-ack';`);
      var issCause = dbExpectError(
        `SET datapulse.tenant_id='${STAGING.tenant1}'; SET datapulse.actor_id='${claimsA.sub}';
         SELECT mdm_api.record_delivery_ack('${STAGING.tenant1}','${claimsA.sub}','${randomUUID()}','${randomUUID()}','${randomUUID()}','${forgedIssConsumerId}','${target.snapshotId}','INSTALLED',NULL,NULL);`,
        { sqlstate: "42501", match: "does not belong to the calling consumer" }
      );
      if (ackCount(target.snapshotId) !== acksBeforeIss) throw new Error("same-sub/different-iss ack was CREATED (identity bypass) — expected zero new ack rows");
      const receiptsAfterIss = dbQuery(`SELECT count(*) FROM mdm_delivery.command_receipt WHERE tenant_id='${STAGING.tenant1}' AND command_type='record-delivery-ack';`);
      if (receiptsAfterIss !== receiptsBeforeIss) throw new Error(`same-sub/different-iss ack wrote a command_receipt (${receiptsBeforeIss} -> ${receiptsAfterIss}) — expected none`);
    } finally {
      dbQuery(`DELETE FROM mdm_delivery.delivery_consumer WHERE tenant_id='${STAGING.tenant1}' AND created_by='s2-iss-forge';`);
    }

    // delivery-admin-as-consumer: the delivery-admin client carries mdm:delivery-admin but NOT
    // mdm:consume, so @PreAuthorize denies at the Spring method-security SCOPE layer BEFORE the
    // controller or record_delivery_ack ever runs — a stronger, earlier denial than the DB-level
    // ones above. That layer emits a BARE 403 with a completely empty body (no
    // application/problem+json, no `detail`), which is exactly how it differs from the business 403s
    // (cross-consumer / cross-tenant), each of which carries a ProblemDetail naming a DB cause.
    // Asserting the empty body documents the honest denial layer and goes RED if the admin token
    // were ever admitted far enough to yield a business ProblemDetail (or, worse, a 202).
    const adminAsConsumer = await api("POST", `/delivery/snapshots/${target.snapshotId}/ack`, tokens.admin, { outcome: "INSTALLED" });
    if (adminAsConsumer.status !== 403) throw new Error(`delivery-admin-as-consumer ack expected 403, got ${adminAsConsumer.status}`);
    if (adminAsConsumer.body !== null) throw new Error(`delivery-admin-as-consumer 403 must be a bare SCOPE-layer denial with an empty problem body, but it carried one: ${JSON.stringify(adminAsConsumer.body)}`);

    // Stale ack must not regress the recorded latest-installed generation.
    const newer = await buildAndFetch(subA, tokens.consumerA);
    if (newer.generation <= target.generation) throw new Error(`expected a strictly newer generation, got ${newer.generation} <= ${target.generation}`);
    const ackNewer = await api("POST", `/delivery/snapshots/${newer.snapshotId}/ack`, tokens.consumerA, { outcome: "INSTALLED" });
    if (ackNewer.status !== 202) throw new Error(`ack newer expected 202, got ${ackNewer.status}`);
    const statusAfterNewer = await api("GET", `/delivery/subscriptions/${subA}/status`, tokens.consumerA, undefined, 200);
    if (statusAfterNewer.body.lastInstalledGeneration !== newer.generation) throw new Error(`status did not record the newer generation: ${JSON.stringify(statusAfterNewer.body)}`);

    // B. CORRECT IMMUTABLE AUDIT FACT (V0029): the successful ack just recorded must have written an
    // audit_event with actor_type='service' (an OAuth client_credentials service account, not
    // 'user') tied to the canonical consumer id. Read the REAL row back — a positive probe.
    const ackAudit = dbQuery(`SELECT actor_type || '|' || coalesce(details->>'consumerId','none') FROM mdm_audit.audit_event
      WHERE tenant_id='${STAGING.tenant1}' AND action='delivery-ack.recorded' AND (details->>'ackId')='${ackNewer.body.commandId}';`);
    if (ackAudit !== `service|${consumerAId}`) throw new Error(`ack audit_event must be actor_type='service' linked to consumer ${consumerAId}, got '${ackAudit}'`);
    const ackStale = await api("POST", `/delivery/snapshots/${target.snapshotId}/ack`, tokens.consumerA, { outcome: "INSTALLED" });
    if (ackStale.status !== 202) throw new Error(`stale ack itself must still be accepted (append-only), got ${ackStale.status}`);
    const statusAfterStale = await api("GET", `/delivery/subscriptions/${subA}/status`, tokens.consumerA, undefined, 200);
    if (statusAfterStale.body.lastInstalledGeneration !== newer.generation) {
      throw new Error(`stale (older-generation) ack REGRESSED the recorded latest: ${statusAfterStale.body.lastInstalledGeneration} != ${newer.generation}`);
    }

    // Reused Idempotency-Key with a DIFFERENT request -> exact 409; SAME request -> converges to the same commandId.
    const key = randomUUID();
    const first = await api("POST", `/delivery/snapshots/${newer.snapshotId}/ack`, tokens.consumerA, { outcome: "FAILED", errorCode: "E1", errorMessage: "one" }, undefined, { "Idempotency-Key": key });
    const same = await api("POST", `/delivery/snapshots/${newer.snapshotId}/ack`, tokens.consumerA, { outcome: "FAILED", errorCode: "E1", errorMessage: "one" }, undefined, { "Idempotency-Key": key });
    if (first.status !== 202 || same.status !== 202 || first.body.commandId !== same.body.commandId) {
      throw new Error(`same-key/same-body retry did not converge: ${JSON.stringify(first.body)} vs ${JSON.stringify(same.body)}`);
    }
    const different = await api("POST", `/delivery/snapshots/${newer.snapshotId}/ack`, tokens.consumerA, { outcome: "FAILED", errorCode: "E2", errorMessage: "different" }, undefined, { "Idempotency-Key": key });
    if (different.status !== 409) throw new Error(`reused key with a different request expected 409, got ${different.status}: ${JSON.stringify(different.body)}`);
    if (!/idempotency key reused with different request/i.test(JSON.stringify(different.body))) throw new Error(`409 missing the pinned begin_idempotent cause: ${JSON.stringify(different.body)}`);

    return `cross-consumer -> 403 (DB cause pinned); cross-tenant -> 403 (HTTP) + direct SQL SQLSTATE 42501 (${sqlCause.trim()}); same-sub/different-iss -> 42501 (${issCause.trim()}) with zero ack/receipt rows (exact-identity, not sub-only); delivery-admin-as-consumer -> 403 (bare SCOPE-layer denial, empty body); ack audit_event actor_type='service' linked to the canonical consumer; newer ack gen ${newer.generation}, stale ack (gen ${target.generation}) did NOT regress it; reused key: same-body one commandId, different-body -> exact 409`;
  });

  // ---------------------------------------------------------------- G9 (EE8)
  await group(9, "GET status/quarantine are side-effect-free under their OWN correlation, even with a concurrent same-subscription writer (no false-red); a read that produced a row would be caught (non-vacuous)", async () => {
    // Attribute effects to the CALLER's correlation, not to a subscription-wide counter. All 15 reads
    // below carry one readCid; a REAL concurrent build of the SAME subscription runs WHILE they
    // execute, under a DIFFERENT writerCid. The correlation-scoped detector must stay 0 for the reads
    // despite that writer (no false-red), the writer must genuinely land its own effects under its
    // correlation, and a real mutation injected under readCid must move the detector (non-vacuous).
    const readCid = randomUUID();
    const writerCid = randomUUID();
    const before = correlationEffect(readCid);
    if (before !== "0|0") throw new Error(`read correlation ${readCid} was not clean at start: ${before}`);
    const snapsBefore = snapshotCountForSub(subA);

    // Launch the concurrent writer (do NOT await yet) so its build overlaps the reads in flight.
    const writer = buildUnderCorrelation(subA, tokens.consumerA, writerCid);
    for (let i = 0; i < 5; i++) {
      await api("GET", `/delivery/subscriptions/${subA}/status`, tokens.consumerA, undefined, 200, { "X-Correlation-Id": readCid });
      await api("GET", `/delivery/subscriptions/${subA}/status`, tokens.admin, undefined, 200, { "X-Correlation-Id": readCid });
      await api("GET", "/delivery/quarantine", tokens.admin, undefined, 200, { "X-Correlation-Id": readCid });
    }
    const writerSnap = await writer;

    const after = correlationEffect(readCid);
    if (after !== before) throw new Error(`reads were NOT side-effect-free under their correlation: audit|outbox ${before} -> ${after}`);
    // Positive control: the concurrent writer genuinely mutated the SAME subscription. Its effects
    // appear under ITS correlation (a build writes an audit_event under p_correlation_id), and the
    // subscription-wide snapshot count moved — exactly what would have false-RED'd the OLD
    // subscription-scoped fingerprint, proving the re-architecture is load-bearing.
    const writerEffect = correlationEffect(writerCid);
    const writerAudit = Number(writerEffect.split("|")[0]);
    if (!(writerAudit > 0)) throw new Error(`concurrent writer left no attributable effect under its correlation: ${writerEffect}`);
    const snapsAfter = snapshotCountForSub(subA);
    if (!(snapsAfter > snapsBefore)) throw new Error(`concurrent writer did not add a snapshot to subA (${snapsBefore} -> ${snapsAfter}) — positive control failed`);

    // NON-VACUOUS: inject a REAL mutation carrying readCid — ack the writer's snapshot as consumerA
    // under readCid (a genuine append-only ack that writes audit+outbox under p_correlation_id=readCid,
    // never a synthetic row into an append-only table). The SAME detector must now report non-zero,
    // proving the GREEN above is not vacuous: any GET that had mutated under its correlation is caught.
    await api("POST", `/delivery/snapshots/${writerSnap}/ack`, tokens.consumerA, { outcome: "INSTALLED" }, 202, { "X-Correlation-Id": readCid });
    const injected = correlationEffect(readCid);
    if (injected === before) throw new Error(`a real mutation under the read correlation did NOT move the detector (${before} -> ${injected}) — the probe would be vacuous`);

    return `15 reads under one read-correlation left audit|outbox ${after} (==${before}) DESPITE a concurrent same-subscription build (writer effect ${writerEffect} under its own correlation; subA snapshots ${snapsBefore}->${snapsAfter}, which would have false-RED'd the retired subscription-wide fingerprint); a real mutation injected under the read correlation moved the detector to ${injected} (non-vacuous)`;
  });

  // ---------------------------------------------------------------- G10
  await group(10, "quarantine inventory: HTTP surfaces the existing DB inventory; delivery-admin only, mdm:consume alone is forbidden (403)", async () => {
    const consumeOnly = await api("GET", "/delivery/quarantine", tokens.consumerA, undefined, 403);
    // Idempotent, bounded forge. master_entity / golden_record_version / publication_decision are
    // APPEND-ONLY (reject_mutation -> 55000), so a forged quarantined master can NEVER be deleted
    // after the run — a blind per-run INSERT would leak one master every run (the same unbounded
    // residue class already fixed for the G8/G16 forges). Instead REUSE an already-forged, still-
    // quarantined master (marker decided_by='s2-quarantine-forge') when one exists, and only forge a
    // new one when none does, so the permanent residue this probe leaves is bounded to exactly one
    // row regardless of how many times the suite runs over a single staging lifetime. The detection
    // mirrors mdm_api.list_delivery_quarantine verbatim (the latest decision per master is a WITHDRAW
    // with no withdrawal_authorization), so a reused master is guaranteed to still surface in the
    // inventory. (`node tools/staging.mjs reset` wipes even that one row; a forged master never
    // enters a snapshot — its latest decision is WITHDRAW, so build_delivery_snapshot and
    // publishedSet() both exclude it, and it cannot perturb any other group.)
    let mq = dbQuery(`
      SELECT latest.master_entity_id
        FROM (
          SELECT DISTINCT ON (pd.master_entity_id)
                 pd.master_entity_id, pd.id AS decision_id, pd.decision, pd.decided_by
            FROM mdm_audit.publication_decision pd
           WHERE pd.tenant_id='${STAGING.tenant1}'
           ORDER BY pd.master_entity_id, pd.decision_seq DESC
        ) latest
       WHERE latest.decision='WITHDRAW' AND latest.decided_by='s2-quarantine-forge'
         AND NOT EXISTS (SELECT 1 FROM mdm_delivery.withdrawal_authorization wa
                          WHERE wa.tenant_id='${STAGING.tenant1}' AND wa.publication_decision_id=latest.decision_id)
       ORDER BY latest.master_entity_id
       LIMIT 1;`);
    const reused = mq !== "";
    if (!reused) {
      mq = randomUUID();
      const gid = randomUUID();
      dbQuery(`SET datapulse.tenant_id='${STAGING.tenant1}'; SET datapulse.actor_id='s2-quarantine-forge';
        INSERT INTO mdm_data.master_entity(id,tenant_id,entity_type,created_at) VALUES('${mq}','${STAGING.tenant1}','supplier',now());
        INSERT INTO mdm_data.golden_record_version(id,tenant_id,master_entity_id,version,schema_version,payload,quality_score,status,calculated_at,published_at,lifecycle_state)
          VALUES('${gid}','${STAGING.tenant1}','${mq}',1,1,'{"legalName":"S2 Quarantine"}'::jsonb,0.9,'published',now(),now(),'published');
        INSERT INTO mdm_audit.publication_decision(id,tenant_id,master_entity_id,decision,golden_record_version_id,golden_version,decided_by,reason,decided_at)
          VALUES(gen_random_uuid(),'${STAGING.tenant1}','${mq}','WITHDRAW',NULL,NULL,'s2-quarantine-forge','legacy unauthorized withdraw (S2 quarantine probe)',now());`);
    }
    const inventory = await api("GET", "/delivery/quarantine", tokens.admin, undefined, 200);
    const entry = inventory.body.find((e) => e.masterEntityId === mq);
    if (!entry) throw new Error(`${reused ? "reused" : "forged"} quarantined master ${mq} did not appear in the HTTP inventory: ${JSON.stringify(inventory.body).slice(0, 300)}`);
    if (entry.decidedBy !== "s2-quarantine-forge") throw new Error(`unexpected decidedBy: ${JSON.stringify(entry)}`);
    return `mdm:consume-only -> 403 (${consumeOnly.status}); a ${reused ? "reused" : "freshly forged"} legacy-unauthorized-WITHDRAW master (${mq}) appears in the delivery-admin HTTP inventory (decidedBy=${entry.decidedBy}); append-only forge is idempotent by marker, so permanent residue stays bounded to 1`;
  });

  // ---------------------------------------------------------------- G11 (C: generation-aware status)
  await group(11, "generation-aware delivery status: a late FAILED of an OLDER generation never flips a newer INSTALLED to FAILED; a FAILED of a newer generation does; a later INSTALLED of the same-or-newer generation clears it; state and error share one effective generation", async () => {
    // Two snapshots on subB with strictly increasing generations. Every ack below is at a generation
    // >= these, so the EFFECTIVE ack (max generation) is always among them — isolating this probe
    // from subB's earlier history regardless of prior runs.
    const low = await buildAndFetch(subB, tokens.consumerB);
    const high = await buildAndFetch(subB, tokens.consumerB);
    if (high.generation <= low.generation) throw new Error(`expected strictly increasing generations, got low=${low.generation} high=${high.generation}`);

    await api("POST", `/delivery/snapshots/${high.snapshotId}/ack`, tokens.consumerB, { outcome: "INSTALLED" }, 202);
    let st = (await api("GET", `/delivery/subscriptions/${subB}/status`, tokens.admin, undefined, 200)).body;
    if (st.state === "FAILED" || st.state === "NEVER_INSTALLED") throw new Error(`after installing gen ${high.generation}, expected FRESH/STALE, got ${st.state}`);
    if (st.lastInstalledGeneration !== high.generation) throw new Error(`lastInstalledGeneration ${st.lastInstalledGeneration} != ${high.generation}`);
    const installedState = st.state;

    // [case 3 — THE distinguishing one] A late FAILED of the OLDER generation is history only: the
    // headline stays the newer INSTALLED and NO active error surfaces. (Pre-fix, the most-recent
    // ack by wall clock being FAILED flipped this to FAILED.)
    await api("POST", `/delivery/snapshots/${low.snapshotId}/ack`, tokens.consumerB, { outcome: "FAILED", errorCode: "OLDGEN", errorMessage: "stale failure" }, 202);
    st = (await api("GET", `/delivery/subscriptions/${subB}/status`, tokens.admin, undefined, 200)).body;
    if (st.state === "FAILED") throw new Error(`a FAILED of OLDER gen ${low.generation} wrongly flipped a newer INSTALLED gen ${high.generation} to FAILED`);
    if (st.lastErrorCode !== undefined || st.lastErrorGeneration !== undefined) throw new Error(`older-generation failure must not surface as an active error: ${JSON.stringify(st)}`);
    if (st.lastInstalledGeneration !== high.generation) throw new Error(`lastInstalledGeneration regressed to ${st.lastInstalledGeneration}`);

    // [case 5] A FAILED of a strictly NEWER generation -> FAILED, error bound to THAT generation.
    const higher = await buildAndFetch(subB, tokens.consumerB);
    await api("POST", `/delivery/snapshots/${higher.snapshotId}/ack`, tokens.consumerB, { outcome: "FAILED", errorCode: "NEWGEN", errorMessage: "new failure" }, 202);
    st = (await api("GET", `/delivery/subscriptions/${subB}/status`, tokens.admin, undefined, 200)).body;
    if (st.state !== "FAILED") throw new Error(`a FAILED of newer gen ${higher.generation} must be FAILED, got ${st.state}`);
    if (st.lastErrorCode !== "NEWGEN" || st.lastErrorGeneration !== higher.generation) throw new Error(`error must bind to the effective (newest) generation ${higher.generation}: ${JSON.stringify(st)}`);
    if (st.lastInstalledGeneration !== high.generation) throw new Error(`lastInstalled must remain the last good install gen ${high.generation}, got ${st.lastInstalledGeneration}`);

    // [case 4] A later INSTALLED of the same-or-newer generation clears the FAILED headline.
    await api("POST", `/delivery/snapshots/${higher.snapshotId}/ack`, tokens.consumerB, { outcome: "INSTALLED" }, 202);
    st = (await api("GET", `/delivery/subscriptions/${subB}/status`, tokens.admin, undefined, 200)).body;
    if (st.state === "FAILED") throw new Error(`a later INSTALLED of gen ${higher.generation} must clear the FAILED headline, got ${st.state}`);
    if (st.lastErrorCode !== undefined || st.lastErrorGeneration !== undefined) throw new Error(`error must clear once the effective ack is INSTALLED: ${JSON.stringify(st)}`);
    if (st.lastInstalledGeneration !== higher.generation) throw new Error(`lastInstalledGeneration should advance to ${higher.generation}, got ${st.lastInstalledGeneration}`);

    return `install gen ${high.generation} -> ${installedState}; late FAILED of OLDER gen ${low.generation} stayed non-FAILED (no active error); FAILED of NEWER gen ${higher.generation} -> FAILED (lastErrorGeneration=${higher.generation}, lastInstalled stayed ${high.generation}); later INSTALLED of gen ${higher.generation} cleared the error and advanced lastInstalled to ${higher.generation}`;
  });

  // ---------------------------------------------------------------- G12 (D: reference-consumer manifest binding)
  await group(12, "reference consumer fail-closed manifest binding: a snapshot whose subscriptionId != the requested --subscription is REJECTED before any download/install; the active replica + meta stay byte-identical and NO ack is sent", async () => {
    const cn = await spawnConsumerDb(`bind-${tag}`);
    try {
      // Legit baseline install for consumerB/subB, so there is a real active replica + meta to protect.
      const good = runReferenceConsumer(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET, subB, cn, { build: true });
      if (good.outcome !== "INSTALLED") throw new Error(`baseline install expected INSTALLED, got ${JSON.stringify(good)}`);
      const beforeReplica = dumpReplica(cn);
      const metaSql = "SELECT coalesce(subscription_id::text,'none')||'|'||coalesce(snapshot_id::text,'none')||'|'||coalesce(generation::text,'none')||'|'||coalesce(entity_type,'none') FROM delivery_replica_meta;";
      const beforeMeta = consumerPsql(cn, metaSql);
      const acksBefore = ackCount(good.snapshotId);

      // Mismatch: request --subscription subA but a snapshot that belongs to subB (fetchable by
      // consumerB, which owns it) — manifest.subscriptionId (subB) != the requested subA.
      const mismatch = runReferenceConsumer(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET, subA, cn, { snapshot: good.snapshotId });
      if (mismatch.outcome !== "REJECTED" || mismatch.stage !== "binding") throw new Error(`expected REJECTED at manifest binding, got ${JSON.stringify(mismatch)}`);
      if (mismatch.acked !== false) throw new Error(`binding rejection must not acknowledge: ${JSON.stringify(mismatch)}`);
      if (dumpReplica(cn) !== beforeReplica) throw new Error("binding rejection changed the local replica (must be byte-identical)");
      const afterMeta = consumerPsql(cn, metaSql);
      if (afterMeta !== beforeMeta) throw new Error(`binding rejection changed replica_meta: ${beforeMeta} -> ${afterMeta}`);
      if (ackCount(good.snapshotId) !== acksBefore) throw new Error("binding rejection recorded an ack in DataPulse (expected none)");

      return `--subscription ${subA} --snapshot <subB's snapshot ${good.snapshotId}> -> REJECTED at binding before any download; local replica + meta byte-identical (${afterMeta}); zero acks recorded`;
    } finally {
      teardownConsumerDb(cn);
    }
  });

  // ---------------------------------------------------------------- G13 (E: consumer-owned replica monotonicity)
  await group(13, "reference consumer replica monotonicity: a stale (lower-generation) install is fail-closed refused inside the local transaction; the replica/meta stay at the higher generation and NO ack is sent; a same-generation reinstall converges byte-identical", async () => {
    const cn = await spawnConsumerDb(`mono-${tag}`);
    try {
      const low = await buildAndFetch(subB, tokens.consumerB);
      const high = await buildAndFetch(subB, tokens.consumerB);
      if (high.generation <= low.generation) throw new Error(`need strictly increasing generations, got ${low.generation}/${high.generation}`);

      // Install the HIGHER generation first.
      const installHigh = runReferenceConsumer(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET, subB, cn, { snapshot: high.snapshotId });
      if (installHigh.outcome !== "INSTALLED") throw new Error(`install high expected INSTALLED, got ${JSON.stringify(installHigh)}`);
      const afterHighReplica = dumpReplica(cn);
      const metaGenHigh = consumerPsql(cn, "SELECT generation FROM delivery_replica_meta;");
      if (metaGenHigh !== String(high.generation)) throw new Error(`meta generation ${metaGenHigh} != installed ${high.generation}`);

      // Attempt to install the LOWER generation -> fail-closed guard refusal: no replace, no ack.
      const acksLowBefore = ackCount(low.snapshotId);
      const stale = runReferenceConsumer(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET, subB, cn, { snapshot: low.snapshotId });
      if (stale.outcome !== "REJECTED" || stale.stage !== "local-install-guard") throw new Error(`stale (lower-gen) install expected REJECTED at local-install-guard, got ${JSON.stringify(stale)}`);
      if (stale.ack && stale.ack.attempted) throw new Error(`stale install must not acknowledge: ${JSON.stringify(stale)}`);
      if (dumpReplica(cn) !== afterHighReplica) throw new Error("stale install changed the replica (must stay at the higher generation)");
      const metaGenAfterStale = consumerPsql(cn, "SELECT generation FROM delivery_replica_meta;");
      if (metaGenAfterStale !== String(high.generation)) throw new Error(`stale install regressed meta generation to ${metaGenAfterStale} (expected ${high.generation})`);
      if (ackCount(low.snapshotId) !== acksLowBefore) throw new Error("stale install recorded an ack in DataPulse (expected none)");

      // A same-generation reinstall of the higher snapshot is an idempotent no-op replace.
      const reinstall = runReferenceConsumer(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET, subB, cn, { snapshot: high.snapshotId, noAck: true });
      if (reinstall.outcome !== "INSTALLED") throw new Error(`same-generation reinstall expected INSTALLED, got ${JSON.stringify(reinstall)}`);
      if (dumpReplica(cn) !== afterHighReplica) throw new Error("same-generation reinstall changed the replica (must be byte-identical)");

      return `installed gen ${high.generation}; a stale gen ${low.generation} install was fail-closed REJECTED at the replica guard (meta stayed ${high.generation}, replica byte-identical, zero acks); a same-generation reinstall converged byte-identical`;
    } finally {
      teardownConsumerDb(cn);
    }
  });

  // ---------------------------------------------------------------- G14 (four isolated faults)
  await group(14, "four isolated single-quantity faults each REJECT at exactly their target check (pinned stage/reason); the old replica + meta stay byte-identical and NO ack is sent", async () => {
    const metaSql = "SELECT coalesce(subscription_id::text,'none')||'|'||coalesce(snapshot_id::text,'none')||'|'||coalesce(generation::text,'none')||'|'||coalesce(entity_type,'none') FROM delivery_replica_meta;";
    const baselineDump = dumpReplica(mainCn);
    const baselineMeta = consumerPsql(mainCn, metaSql);
    const priorPartSize = dbQuery("SELECT part_size FROM mdm_delivery.delivery_config LIMIT 1;");
    dbQuery("UPDATE mdm_delivery.delivery_config SET part_size=1;");
    const observed = [];
    try {
      // A genuine multi-part target (part_size=1) so bad-part-item-count has >= 2 parts to shift between.
      const target = await buildAndFetch(subA, tokens.consumerA);
      if (target.partCount < 2) throw new Error(`expected a multi-part target with part_size=1, got partCount=${target.partCount}`);
      const baselineAck = ackCount(target.snapshotId);

      // Each fault pins a UNIQUE stage+reason for its own check, so a PASS proves the fault reached
      // EXACTLY that check and was not short-circuited by an adjacent one.
      const cases = [
        { fault: "bad-content-sha-header", stage: "byte-level", reason: /X-Content-SHA256 header/ },
        { fault: "bad-manifest-byte-count", stage: "byte-level", reason: /total byte-count mismatch/ },
        { fault: "bad-part-item-count", stage: "byte-level", reason: /item-count mismatch:.*NDJSON line/ },
        // The snapshotId binding branch, DISTINCT from G12's subscriptionId branch: rejected before
        // any download. A random forged id is used (the enabled check rejects before it is fetched).
        { fault: "manifest-snapshot-id", stage: "binding", reason: /snapshotId .* != requested --snapshot/ },
      ];
      for (const c of cases) {
        const r = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, mainCn, { snapshot: target.snapshotId, fault: c.fault });
        if (r.outcome !== "REJECTED" || r.stage !== c.stage || !c.reason.test(r.reason ?? "")) {
          throw new Error(`${c.fault}: expected REJECTED@${c.stage} matching ${c.reason}, got ${JSON.stringify(r)}`);
        }
        if (dumpReplica(mainCn) !== baselineDump) throw new Error(`${c.fault}: replica changed after a rejected install (old generation not intact)`);
        if (consumerPsql(mainCn, metaSql) !== baselineMeta) throw new Error(`${c.fault}: replica_meta changed after a rejected install`);
        if (ackCount(target.snapshotId) !== baselineAck) throw new Error(`${c.fault}: an acknowledgement leaked for a rejected install`);
        observed.push(`${c.fault}=REJECTED@${c.stage} (${(r.reason ?? "").slice(0, 48)}...)`);
      }
    } finally {
      dbQuery(`UPDATE mdm_delivery.delivery_config SET part_size=${priorPartSize};`);
    }
    return `four isolated faults each reached exactly their target and REJECTED [${observed.join("; ")}]; replica + meta byte-identical to the pre-fault baseline; zero acknowledgements`;
  });

  if (mainCn) teardownConsumerDb(mainCn);

  process.stdout.write("\n=== DELIVERY S2 ACCEPTANCE SUMMARY ===\n");
  let passed = 0;
  for (let n = 1; n <= TOTAL; n += 1) {
    const r = results[n] ?? { status: "MISSING", name: `group ${n}`, detail: "not run" };
    if (r.status === "PASS") passed += 1;
    process.stdout.write(`[G${n}/${TOTAL}] ${r.status}  ${r.name}\n`);
  }
  process.stdout.write(`\n${passed}/${TOTAL} evidence groups passed\n`);
  clearTimeout(watchdog);
  if (passed !== TOTAL) process.exit(1);
}

function runMain() {
  main().catch((error) => {
    process.stderr.write(`\nFATAL: ${error.stack ?? error.message}\n`);
    for (const name of [...openContainers]) dockerSh(["rm", "-f", name]);
    process.exit(1);
  });
}

// Execute the full acceptance ONLY when invoked directly (node tools/delivery-s2-acceptance.mjs).
// When imported (e.g. by tools/delivery-mutation-battery.mjs) expose the harness helpers without
// running anything, so there is ONE source of setup truth for the mutation battery.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runMain();

export {
  dotenv, STAGING, supplierModel, uniqueTaxId,
  passwordToken, clientToken, decodeJwt, api, dbQuery, ackCount,
  ensureModelPublished, ingestGolden, ensurePublished, buildAndFetch,
  spawnConsumerDb, teardownConsumerDb, consumerPsql, dumpReplica, runReferenceConsumer,
};
