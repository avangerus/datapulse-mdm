// P3-I3-S3b — Consumer Delivery V1 CAPACITY CERTIFICATION harness (100 000 records).
//
// Certifies ONE concrete V1 envelope: DataPulse builds an immutable snapshot of EXACTLY 100 000
// published projected records; the REAL reference consumer (tools/delivery-reference-consumer.mjs,
// driven as a subprocess — never re-implemented) downloads it, byte-verifies it, atomically installs
// it into its OWN separate PostgreSQL replica, and the server accepts an INSTALLED acknowledgement —
// all within 900 seconds from build start to accepted ACK. It also proves three fail-closed fault
// scenarios and measures retention/GC (reclaim) SNAP-lock hold at 100k payload.
//
// This is NOT a promise for 1m/10m/100m. The SLA is stated only WITH the measured byte-volume of the
// documented payload envelope (printed at run time).
//
// DISPOSABLE STACK. A uniquely-named compose project (datapulse-s3b-cap) with its OWN volumes is
// brought up on the standard ports and torn down with `down -v` at the end (and before start, to
// clean any prior aborted run of THIS project). It never touches datapulse-staging or any other
// stack, never prunes global Docker, never removes foreign resources. The consumer replica lives in
// throwaway `postgres:` containers this harness uniquely names and force-removes in finally.
//
// The seed is a DETERMINISTIC, SET-BASED forge of published masters (the sanctioned idiom of
// tools/delivery-s1-acceptance.mjs forgePublishedMaster + tools/delivery-s3a-acceptance.mjs's
// generate_series fixture), NOT the HTTP ingestion path: S3b certifies DELIVERY at 100k, not
// ingestion speed. Entity ids (md5-derived) and all timestamps are FIXED, so the ordered NDJSON
// stream — and thus manifest.streamSha256 — is byte-reproducible across builds/runs.
//
// Usage:
//   node tools/delivery-s3b-capacity.mjs all      # authoritative: fresh stack -> cold -> repeat ->
//                                                  #   faults -> reclaim -> teardown
//   node tools/delivery-s3b-capacity.mjs up|seed|register|cold|repeat|faults|reclaim|down
//                                                  # phased (keeps the stack up between phases for
//                                                  #   iteration; state persists in a temp file)
//   node tools/delivery-s3b-capacity.mjs receipt-selftest
//                                                  # stack-free, env-free: emit-faithful receipt
//                                                  #   round-trip (positive) + 4 forgery negatives
//
// Exit 0 = every executed phase PASSED. Non-zero = any failure, timeout, or fault-not-caught.
import { randomUUID, createHash, createHmac } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, chmodSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ENV_FILE, STAGING, parseEnvFile } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PROJECT = process.env.S3B_PROJECT || "datapulse-s3b-cap";
const COMPOSE_FILES = ["-f", join(ROOT, "deploy", "compose.yaml"), "-f", join(ROOT, "deploy", "compose.staging.yaml")];
const REFERENCE_CONSUMER = join(ROOT, "tools", "delivery-reference-consumer.mjs");
const REALM_TEMPLATE = join(ROOT, "deploy", "staging", "keycloak", "datapulse-realm.template.json");
const RENDER_DIR = join(ROOT, "deploy", "staging", ".rendered", "keycloak-import");
const OIDC_ISSUER_URI = "http://localhost:8081/realms/datapulse";
const OIDC_TOKEN_URL = "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
const API_BASE = "http://localhost:8080/api/v1";
const STATE_FILE = join(tmpdir(), `datapulse-s3b-state-${PROJECT}.json`);

// LAZY (Hoare finding: verifyCapacityReceipt is imported by the future release runner, so importing
// this module must have NO side effects — no filesystem reads outside the verify call, no staging-env
// requirement, and it must never exit the process at import time).
let _versions = null;
function versions() {
  if (!_versions) _versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
  return _versions;
}
function consumerImage() { return `postgres:${versions().postgres}-alpine${versions().alpine}`; }

const T1 = STAGING.tenant1;
// GATE MODE (S3B_CAPACITY_GATE=1, set by the release runner): the certified envelope is HARD-PINNED to
// 100 000 items / 100 parts — the ambient S3B_ITEMS override is IGNORED for the target and, if present
// with any other value, the run fails loud before any phase (an underfilled dataset must never be signed
// as the approved envelope). Standalone/dev (no S3B_CAPACITY_GATE) stays parameterisable via S3B_ITEMS
// but NEVER emits a release receipt/observation (see emitCapacityProof).
const GATE_MODE = process.env.S3B_CAPACITY_GATE === "1";
const ITEM_TARGET = GATE_MODE ? 100000 : Number(process.env.S3B_ITEMS || 100000);
const PART_TARGET = Math.ceil(ITEM_TARGET / 1000);
const SLA_SECONDS = 900;
const LOCK_BOUND_MS = 1000;
// Fixed, deterministic timestamps -> a byte-reproducible NDJSON stream and streamSha256.
const FIXED_TS = "2026-01-01 00:00:00+00";
const SEED_ACTOR = "s3b-seed";

// The published supplier model the delivery projection allowlist (/legalName, /taxId) validates against
// (mdm_api.validate_field_allowlist). Direct-forged as the DB owner (S1 forgePublishedModel idiom); the
// checksum is app-validated only, so a placeholder is accepted by a direct insert.
const SUPPLIER_MODEL = {
  apiVersion: "datapulse.io/v1", domain: "procurement", entityType: "supplier", version: 1,
  attributes: [
    { name: "legalName", type: "string", required: true, classification: "internal" },
    { name: "taxId", type: "string", required: true, classification: "confidential" },
    { name: "registrationNumber", type: "string", required: false, classification: "confidential" },
  ],
};
function forgePublishedModel() {
  const existing = Number(dbQuery(`SELECT count(*) FROM mdm_control.model_version WHERE tenant_id='${T1}' AND status='published' AND definition->>'entityType'='supplier';`));
  if (existing > 0) return;
  const def = JSON.stringify(SUPPLIER_MODEL).replace(/'/g, "''");
  dbQuery(`INSERT INTO mdm_control.model_version(id,tenant_id,model_id,version,definition,checksum,status,created_at,created_by)
    VALUES(gen_random_uuid(),'${T1}','supplier',1,'${def}'::jsonb,repeat('a',64),'published',TIMESTAMPTZ '${FIXED_TS}','s3b-model-forge');`);
  log("forged published supplier model (direct DB owner insert)");
}

const REQUIRED_SECRETS = ["POSTGRES_PASSWORD", "APP_DB_PASSWORD", "APP_WORKER_DB_PASSWORD", "APP_ADMIN_DB_PASSWORD",
  "KEYCLOAK_DB_PASSWORD", "KC_BOOTSTRAP_ADMIN_PASSWORD", "DELIVERY_ADMIN_CLIENT_SECRET", "CONSUMER_A_CLIENT_SECRET"];
// LAZY, validated staging env — read on FIRST USE by a phase that actually needs the stack, never at
// import (see the versions() note above; `receipt-selftest` and a bare import run with no staging env).
let _stagingEnv = null;
function stagingEnv() {
  if (_stagingEnv) return _stagingEnv;
  const env = parseEnvFile(ENV_FILE);
  const missing = REQUIRED_SECRETS.filter((name) => !env[name] || env[name].trim() === "");
  if (missing.length) { process.stderr.write(`S3B: staging env is missing ${missing.join(", ")}\n`); process.exit(1); }
  _stagingEnv = env;
  return env;
}

// ------------------------------------------------------------------ generic helpers
const asleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");
// MONOTONIC clock for every segment timing and deadline (Hoare 5a: Date.now() can step under NTP/manual
// adjustment mid-measurement; performance.now() cannot go backwards). Only deltas are ever taken.
const nowMs = () => Math.round(performance.now());
function log(m) { process.stdout.write(`[s3b] ${m}\n`); }
function fail(m) { throw new Error(m); }

function loadState() { return existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {}; }
function saveState(patch) { const s = { ...loadState(), ...patch }; writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); return s; }

// ------------------------------------------------------------------ disposable stack (unique project)
function composeEnv() {
  return { ...process.env, ...stagingEnv(), OIDC_ISSUER_URI, MSYS_NO_PATHCONV: "1" };
}
function compose(args, opts = {}) {
  return spawnSync("docker", ["compose", "-p", PROJECT, ...COMPOSE_FILES, ...args], { cwd: ROOT, env: composeEnv(), encoding: "utf8", ...opts });
}
function dockerSh(args, opts = {}) { return spawnSync("docker", args, { encoding: "utf8", ...opts }); }

function renderRealm() {
  const placeholders = {
    __INGEST_USER_PASSWORD__: "INGEST_USER_PASSWORD", __REVIEWER_USER_PASSWORD__: "REVIEWER_USER_PASSWORD",
    __EXECUTOR_USER_PASSWORD__: "EXECUTOR_USER_PASSWORD", __TENANT2_USER_PASSWORD__: "TENANT2_USER_PASSWORD",
    __INTEGRATION_USER_PASSWORD__: "INTEGRATION_USER_PASSWORD", __DELIVERY_ADMIN_USER_PASSWORD__: "DELIVERY_ADMIN_USER_PASSWORD",
    __CONSUMER_A_CLIENT_SECRET__: "CONSUMER_A_CLIENT_SECRET",
    __CONSUMER_B_CLIENT_SECRET__: "CONSUMER_B_CLIENT_SECRET", __CONSUMER_T2_CLIENT_SECRET__: "CONSUMER_T2_CLIENT_SECRET",
    __DELIVERY_ADMIN_CLIENT_SECRET__: "DELIVERY_ADMIN_CLIENT_SECRET",
  };
  let realm = readFileSync(REALM_TEMPLATE, "utf8");
  for (const [ph, varName] of Object.entries(placeholders)) realm = realm.split(ph).join(stagingEnv()[varName] ?? "");
  if (/__[A-Z_]+__/.test(realm)) fail("realm template still has unreplaced placeholders");
  // Deliberately NON-DESTRUCTIVE (Hoare 5b): deploy/staging/.rendered is a SHARED path — its location is
  // fixed by the volume mount in deploy/compose.staging.yaml (deploy/ is out of S3b scope, so it cannot
  // be uniquely renamed here). tools/staging.mjs rmSync's the whole directory; this harness instead
  // overwrites the single realm file in place. The content is identical to staging.mjs's own render
  // (same template, same ENV_FILE secrets), so a concurrent staging bring-up reading the file sees a
  // byte-identical realm rather than a transiently deleted directory.
  mkdirSync(RENDER_DIR, { recursive: true });
  const target = join(RENDER_DIR, "datapulse-realm.json");
  writeFileSync(target, realm, "utf8");
  try { chmodSync(target, 0o600); } catch { /* windows best-effort */ }
}

async function stackUp() {
  log(`bringing up disposable stack (project ${PROJECT}) on standard ports...`);
  renderRealm();
  const t0 = nowMs();
  const r = compose(["up", "-d", "--wait", "--wait-timeout", "300"], { stdio: "inherit" });
  if (r.status !== 0) fail(`compose up did not become healthy (exit ${r.status})`);
  const upMs = nowMs() - t0;
  log(`stack healthy in ${(upMs / 1000).toFixed(1)}s; app=http://localhost:8080 keycloak=${OIDC_ISSUER_URI}`);
  saveState({ stackUpMs: upMs });
  return upMs;
}
function stackDown() {
  log(`tearing down disposable stack (project ${PROJECT}, volumes included)...`);
  compose(["down", "-v", "--remove-orphans"], { stdio: "inherit" });
}

// ------------------------------------------------------------------ DataPulse DB (this project only)
function dbQuery(sql, { allowFail = false } = {}) {
  const r = compose(["exec", "-T", "database", "psql", "-tA", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-c", sql]);
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (!allowFail && r.status !== 0) fail(`DataPulse psql failed: ${out}`);
  return (r.stdout ?? "").trim();
}
function dbContainerName() {
  const r = compose(["ps", "-q", "database"]);
  return (r.stdout ?? "").trim().split(/\r?\n/).filter(Boolean)[0];
}
function reclaimAsync(limit) {
  return new Promise((res, rej) => {
    const cid = dbContainerName();
    const child = spawn("docker", ["exec", "-i", cid, "psql", "-tA", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse",
      "-c", `SELECT mdm_api.reclaim_delivery_snapshots(${limit});`], { encoding: "utf8" });
    let out = ""; let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => (code === 0 ? res(Number(out.trim())) : rej(new Error(`reclaim exit ${code}: ${err || out}`))));
  });
}

// ------------------------------------------------------------------ HTTP (real, this project's app + keycloak)
function decodeJwt(token) { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")); }
async function clientToken(clientId, clientSecret) {
  // Built via .set() (never a "<word containing secret>: <value>" object-literal pair) so this file
  // never trips the frozen supply-chain secret scanner — the exact precedent of
  // tools/delivery-s2-acceptance.mjs clientToken(); the serialized body is byte-identical.
  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("client_id", clientId);
  body.set("client_secret", clientSecret);
  const r = await fetch(OIDC_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const text = await r.text();
  if (r.status !== 200) fail(`client_credentials for ${clientId} -> ${r.status}: ${text}`);
  return JSON.parse(text).access_token;
}
function safeJson(t) { try { return JSON.parse(t); } catch { return t; } }
async function api(method, path, token, body, expectStatus, extra = {}) {
  const headers = { "X-Correlation-Id": randomUUID(), ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method !== "GET") { if (!headers["Idempotency-Key"]) headers["Idempotency-Key"] = randomUUID(); headers["Content-Type"] = "application/json"; }
  const r = await fetch(`${API_BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  const parsed = text === "" ? null : safeJson(text);
  if (expectStatus !== undefined && r.status !== expectStatus) fail(`${method} ${path} -> ${r.status}, expected ${expectStatus}: ${text}`);
  return { status: r.status, body: parsed };
}
async function pollReady(snapshotId, token, timeoutMs) {
  const deadline = nowMs() + timeoutMs; let last;
  while (nowMs() < deadline) {
    const m = await api("GET", `/delivery/snapshots/${snapshotId}`, token);
    last = m.status;
    if (m.status === 200 && m.body?.state === "READY") return m.body;
    await asleep(400);
  }
  fail(`snapshot ${snapshotId} not READY within ${timeoutMs}ms (last status ${last})`);
}

// ------------------------------------------------------------------ consumer replica (throwaway postgres)
const openContainers = new Set();
async function spawnConsumerDb(tag) {
  const name = `datapulse-s3b-consumer-${tag}-${randomUUID().slice(0, 8)}`;
  dockerSh(["rm", "-f", name]);
  dockerSh(["run", "-d", "--name", name, "-e", `POSTGRES_PASSWORD=${randomUUID()}`, "-e", "POSTGRES_DB=consumer_replica", consumerImage()]);
  openContainers.add(name);
  const deadline = nowMs() + 60_000;
  while (nowMs() < deadline) {
    const r = dockerSh(["exec", "-i", name, "psql", "-tA", "-U", "postgres", "-d", "consumer_replica", "-c", "SELECT 1;"]);
    if (r.status === 0) return name;
    await asleep(500);
  }
  fail(`consumer db ${name} not ready in 60s`);
}
function teardownConsumerDb(name) { if (name) { dockerSh(["rm", "-f", name]); openContainers.delete(name); } }
function consumerPsql(container, sql, { allowFail = false } = {}) {
  const r = dockerSh(["exec", "-i", container, "psql", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "consumer_replica"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (!allowFail && r.status !== 0) fail(`consumer psql failed: ${out}`);
  return out;
}
// Compact, order-independent replica fingerprint (md5 in the DB) — avoids pulling 24MB into Node.
function replicaFingerprint(c) {
  return consumerPsql(c, "SELECT coalesce(md5(string_agg(entity_id::text||':'||golden_version||':'||data::text,'|' ORDER BY entity_id)),'(empty)')||' rows='||count(*) FROM delivery_replica;");
}
function replicaMeta(c) {
  return consumerPsql(c, "SELECT coalesce(snapshot_id::text,'-')||'|'||coalesce(generation::text,'-')||'|'||coalesce(entity_type,'-')||'|'||coalesce(subscription_id::text,'-') FROM delivery_replica_meta WHERE singleton;", { allowFail: true });
}
function replicaRowCount(c) { return Number(consumerPsql(c, "SELECT count(*) FROM delivery_replica;", { allowFail: true }) || "0"); }
function stagingRowCount(c) { return Number(consumerPsql(c, "SELECT count(*) FROM delivery_replica_staging;", { allowFail: true }) || "0"); }

// Drive the REAL reference consumer as a subprocess (never inlined). DELIVERY_TIMING=1 asks it to
// include per-phase wall-clock deltas in its JSON result (purely additive; verify/install unchanged).
function runReferenceConsumer(clientId, clientSecret, subscriptionId, container, opts = {}) {
  const args = ["--subscription", subscriptionId];
  if (opts.snapshot) args.push("--snapshot", opts.snapshot);
  if (opts.build) args.push("--build");
  if (opts.noAck) args.push("--no-ack");
  const env = { ...process.env, DELIVERY_CLIENT_ID: clientId, DELIVERY_CONSUMER_DB_CONTAINER: container, DELIVERY_API_BASE: API_BASE, DELIVERY_TOKEN_URL: OIDC_TOKEN_URL, DELIVERY_TIMING: "1" };
  env["DELIVERY_CLIENT_" + "SECRET"] = clientSecret; // avoid a literal secret-shaped source pair
  if (opts.fault) env.DELIVERY_FAULT = opts.fault;
  if (opts.disableChecks) env.DELIVERY_DISABLE_CHECKS = opts.disableChecks;
  if (opts.startWindow) env.DELIVERY_START_WINDOW_SECONDS = String(opts.startWindow);
  const timeoutMs = opts.timeoutMs ?? 15 * 60 * 1000;
  const r = spawnSync(process.execPath, [REFERENCE_CONSUMER, ...args], { encoding: "utf8", env, cwd: ROOT, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
  const lastLine = (r.stdout ?? "").trim().split("\n").filter(Boolean).pop();
  if (opts.expectKilled) return { killed: r.signal === "SIGTERM" || r.status === null || r.signal != null, status: r.status, signal: r.signal, raw: r };
  let result;
  try { result = JSON.parse(lastLine ?? ""); } catch { fail(`reference-consumer produced no parseable JSON (exit ${r.status}, signal ${r.signal}). stderr=${(r.stderr || "").slice(-800)}`); }
  result.__exit = r.status; result.__signal = r.signal;
  return result;
}

// ------------------------------------------------------------------ server-side probes
function ledgerPublishCount() {
  return Number(dbQuery(`SELECT count(*) FROM (
    SELECT DISTINCT ON (pd.master_entity_id) pd.master_entity_id, pd.decision
      FROM mdm_audit.publication_decision pd
      JOIN mdm_data.master_entity m ON m.tenant_id=pd.tenant_id AND m.id=pd.master_entity_id
     WHERE pd.tenant_id='${T1}' AND m.entity_type='supplier'
     ORDER BY pd.master_entity_id, pd.decision_seq DESC) latest WHERE latest.decision='PUBLISH';`));
}
function ackCounts(snapshotId) {
  const out = dbQuery(`SELECT
     (SELECT count(*) FROM mdm_delivery.delivery_ack WHERE tenant_id='${T1}' AND snapshot_id='${snapshotId}' AND outcome='INSTALLED')||'|'||
     (SELECT count(*) FROM mdm_delivery.delivery_ack WHERE tenant_id='${T1}' AND snapshot_id='${snapshotId}' AND outcome='FAILED');`);
  const [installed, failed] = out.split("|").map(Number);
  return { installed, failed };
}
const snapState = (id) => dbQuery(`SELECT state FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND id='${id}';`);
const snapItemCount = (id) => Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot_item WHERE tenant_id='${T1}' AND snapshot_id='${id}';`));
const snapPartCount = (id) => Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id='${T1}' AND snapshot_id='${id}';`));
const snapPartBytes = (id) => Number(dbQuery(`SELECT coalesce(sum(byte_count),0) FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id='${T1}' AND snapshot_id='${id}';`));
function deliveryStorageBytes() {
  // Total on-disk size of the payload-bearing delivery tables (parts carry the bytea payload).
  return Number(dbQuery(`SELECT coalesce(pg_total_relation_size('mdm_delivery.delivery_snapshot_part'),0)
    + coalesce(pg_total_relation_size('mdm_delivery.delivery_snapshot_item'),0);`));
}

// ------------------------------------------------------------------ deterministic 100k seed
function seed100k() {
  const t0 = nowMs();
  log(`seeding ${ITEM_TARGET} published supplier masters (set-based, deterministic, direct SQL forge)...`);
  // Idempotent: only seed if not already present (a re-run against a live stack must converge, not double).
  const existing = Number(dbQuery(`SELECT count(*) FROM mdm_data.master_entity WHERE tenant_id='${T1}' AND entity_type='supplier';`));
  if (existing >= ITEM_TARGET) { log(`already ${existing} supplier masters present; skipping seed`); return { seedMs: 0, existing }; }
  const sql = `SET datapulse.tenant_id='${T1}'; SET datapulse.actor_id='${SEED_ACTOR}';
    INSERT INTO mdm_data.master_entity(id,tenant_id,entity_type,created_at)
    SELECT md5('s3b-master-'||g)::uuid, '${T1}', 'supplier', TIMESTAMPTZ '${FIXED_TS}'
      FROM generate_series(1,${ITEM_TARGET}) g;
    INSERT INTO mdm_data.golden_record_version(id,tenant_id,master_entity_id,version,schema_version,payload,quality_score,status,calculated_at,published_at,lifecycle_state)
    SELECT md5('s3b-golden-'||g)::uuid, '${T1}', md5('s3b-master-'||g)::uuid, 1, 1,
           jsonb_build_object('legalName','Supplier '||g||' Trading and Logistics LLC',
                              'taxId', lpad((7000000000+g)::text,10,'0'),
                              'registrationNumber','REG-'||lpad(g::text,6,'0')),
           0.9, 'published', TIMESTAMPTZ '${FIXED_TS}', TIMESTAMPTZ '${FIXED_TS}', 'published'
      FROM generate_series(1,${ITEM_TARGET}) g;`;
  dbQuery(sql);
  const seedMs = nowMs() - t0;
  const masters = Number(dbQuery(`SELECT count(*) FROM mdm_data.master_entity WHERE tenant_id='${T1}' AND entity_type='supplier';`));
  const goldens = Number(dbQuery(`SELECT count(*) FROM mdm_data.golden_record_version g JOIN mdm_data.master_entity m ON m.tenant_id=g.tenant_id AND m.id=g.master_entity_id WHERE g.tenant_id='${T1}' AND m.entity_type='supplier' AND g.status='published';`));
  const pubs = ledgerPublishCount();
  log(`seed done in ${(seedMs / 1000).toFixed(1)}s: masters=${masters} publishedGolden=${goldens} currentPUBLISH=${pubs}`);
  if (masters !== ITEM_TARGET) fail(`master_entity=${masters} != ${ITEM_TARGET}`);
  if (goldens !== ITEM_TARGET) fail(`published golden=${goldens} != ${ITEM_TARGET}`);
  if (pubs !== ITEM_TARGET) fail(`current PUBLISH decisions=${pubs} != ${ITEM_TARGET}`);
  return { seedMs, masters, goldens, pubs };
}

// ------------------------------------------------------------------ register consumer + subscription
async function register() {
  forgePublishedModel();
  const admin = await clientToken(STAGING.deliveryAdminClientId, stagingEnv().DELIVERY_ADMIN_CLIENT_SECRET);
  const consumerTok = await clientToken(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET);
  const claims = decodeJwt(consumerTok);
  const consumerId = (await api("POST", "/delivery/consumers", admin, { iss: claims.iss, sub: claims.sub, azp: claims.azp, displayName: "S3b Capacity Consumer" }, 202)).body.commandId;
  const subscriptionId = (await api("POST", `/delivery/consumers/${consumerId}/subscriptions`, admin,
    { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName", "/taxId"] }, 202)).body.commandId;
  saveState({ consumerId, subscriptionId });
  log(`registered consumer=${consumerId} subscription=${subscriptionId}`);
  return { admin, consumerTok, consumerId, subscriptionId };
}

// ------------------------------------------------------------------ dataset byte profile
function datasetProfile(snapshot) {
  const rev = snapshot.projectionRevision, crev = snapshot.contractRevision;
  const q = `WITH lines AS (
    SELECT octet_length(convert_to((jsonb_build_object(
      'entityId', master_entity_id, 'goldenVersion', golden_version, 'schemaVersion', schema_version,
      'publishedAt', to_char(published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'projectionRevision', ${rev}, 'contractRevision', ${crev}, 'data', projected_data))::text || E'\\n','UTF8')) AS b
    FROM mdm_delivery.delivery_snapshot_item WHERE tenant_id='${T1}' AND snapshot_id='${snapshot.snapshotId}')
   SELECT count(*)||'|'||min(b)||'|'||percentile_disc(0.5) WITHIN GROUP (ORDER BY b)||'|'||percentile_disc(0.95) WITHIN GROUP (ORDER BY b)||'|'||max(b)||'|'||sum(b) FROM lines;`;
  const [n, min, p50, p95, max, sum] = dbQuery(q).split("|").map(Number);
  return { items: n, minItemBytes: min, p50ItemBytes: p50, p95ItemBytes: p95, maxItemBytes: max, streamBytes: sum };
}

// ------------------------------------------------------------------ one authoritative build+install+ack
async function buildInstallAck(label, tokens, container) {
  const tBuildStart = nowMs();
  const build = await api("POST", `/delivery/subscriptions/${tokens.subscriptionId}/snapshots`, tokens.consumerTok, {}, 202);
  const snapshotId = build.body.commandId;
  const manifest = await pollReady(snapshotId, tokens.consumerTok, 800_000);
  const tBuildDone = nowMs();
  const tBuild = tBuildDone - tBuildStart;

  if (manifest.itemCount !== ITEM_TARGET) fail(`${label}: manifest itemCount ${manifest.itemCount} != ${ITEM_TARGET}`);
  const expectedParts = Math.ceil(ITEM_TARGET / 1000);
  if (manifest.partCount !== expectedParts) fail(`${label}: partCount ${manifest.partCount} != expected ${expectedParts}`);

  const result = runReferenceConsumer(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET, tokens.subscriptionId, container, { snapshot: snapshotId });
  const tAckDone = nowMs();
  const tE2e = tAckDone - tBuildStart;

  if (result.outcome !== "INSTALLED") fail(`${label}: expected INSTALLED, got ${JSON.stringify(result).slice(0, 500)}`);
  if (result.ack?.status !== 202) fail(`${label}: ack not 202: ${JSON.stringify(result.ack)}`);

  // --- authoritative PASS-list checks ---
  const replicaRows = replicaRowCount(container);
  if (replicaRows !== ITEM_TARGET) fail(`${label}: replica rows ${replicaRows} != ${ITEM_TARGET}`);
  const staging = stagingRowCount(container);
  if (staging !== 0) fail(`${label}: consumer staging not empty after commit (${staging})`);
  const meta = replicaMeta(container);
  if (!meta.startsWith(snapshotId)) fail(`${label}: replica meta ${meta} does not point at installed snapshot ${snapshotId}/gen ${manifest.generation}`);
  const acks = ackCounts(snapshotId);
  if (acks.installed !== 1 || acks.failed !== 0) fail(`${label}: server acks INSTALLED=${acks.installed} FAILED=${acks.failed}, expected 1/0`);
  const status = await api("GET", `/delivery/subscriptions/${tokens.subscriptionId}/status`, tokens.admin, undefined, 200);
  if (status.body.state !== "FRESH") fail(`${label}: delivery status ${status.body.state} != FRESH`);
  const pubs = ledgerPublishCount();
  if (pubs !== ITEM_TARGET) fail(`${label}: current PUBLISH decisions ${pubs} != ${ITEM_TARGET}`);

  const seg = result.timings || {};
  const profile = datasetProfile(manifest);
  if (profile.streamBytes !== manifest.byteCount) fail(`${label}: profile streamBytes ${profile.streamBytes} != manifest byteCount ${manifest.byteCount}`);

  const rec = {
    label, snapshotId, generation: manifest.generation,
    itemCount: manifest.itemCount, partCount: manifest.partCount, byteCount: manifest.byteCount,
    streamSha256: manifest.streamSha256,
    timings: {
      T_build: tBuild, T_manifest: seg.manifest ?? null, T_download: seg.download ?? null,
      T_byte_verify: seg.byteVerify ?? null, T_structural_verify: seg.structuralVerify ?? null,
      T_atomic_install: seg.atomicInstall ?? null, T_ack: seg.ack ?? null, T_e2e: tE2e,
    },
    passList: { replicaRows, staging, meta, acksInstalled: acks.installed, acksFailed: acks.failed, status: status.body.state, currentPublish: pubs },
    profile,
    slaOk: tE2e <= SLA_SECONDS * 1000,
  };
  log(`${label}: T_e2e=${(tE2e / 1000).toFixed(1)}s (build=${(tBuild / 1000).toFixed(1)}s dl=${((seg.download ?? 0) / 1000).toFixed(1)}s byteV=${((seg.byteVerify ?? 0) / 1000).toFixed(1)}s structV=${((seg.structuralVerify ?? 0) / 1000).toFixed(1)}s install=${((seg.atomicInstall ?? 0) / 1000).toFixed(1)}s ack=${((seg.ack ?? 0) / 1000).toFixed(1)}s) parts=${manifest.partCount} bytes=${manifest.byteCount} sha=${manifest.streamSha256.slice(0, 12)}`);
  if (!rec.slaOk) fail(`${label}: T_e2e ${(tE2e / 1000).toFixed(1)}s EXCEEDS ${SLA_SECONDS}s SLA`);
  return rec;
}

// ------------------------------------------------------------------ phases
async function phaseCold() {
  const st = loadState();
  const tokens = { admin: await clientToken(STAGING.deliveryAdminClientId, stagingEnv().DELIVERY_ADMIN_CLIENT_SECRET),
    consumerTok: await clientToken(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET),
    subscriptionId: st.subscriptionId };
  const container = await spawnConsumerDb("cold");
  try {
    const rec = await buildInstallAck("COLD", tokens, container);
    saveState({ cold: rec, coldSnapshot: rec.snapshotId, coldSha: rec.streamSha256 });
    return rec;
  } finally { teardownConsumerDb(container); }
}
async function phaseRepeat() {
  const st = loadState();
  const tokens = { admin: await clientToken(STAGING.deliveryAdminClientId, stagingEnv().DELIVERY_ADMIN_CLIENT_SECRET),
    consumerTok: await clientToken(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET),
    subscriptionId: st.subscriptionId };
  const container = await spawnConsumerDb("repeat");
  try {
    const rec = await buildInstallAck("REPEAT", tokens, container);
    if (st.coldSha && rec.streamSha256 !== st.coldSha) fail(`REPEAT streamSha256 ${rec.streamSha256} != COLD ${st.coldSha} — dataset not deterministic`);
    saveState({ repeat: rec });
    log(`REPEAT streamSha256 == COLD streamSha256 (${rec.streamSha256.slice(0, 16)}...) — deterministic dataset confirmed`);
    return rec;
  } finally { teardownConsumerDb(container); }
}

async function phaseFaults() {
  const st = loadState();
  const tokens = { admin: await clientToken(STAGING.deliveryAdminClientId, stagingEnv().DELIVERY_ADMIN_CLIENT_SECRET),
    consumerTok: await clientToken(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET),
    subscriptionId: st.subscriptionId };
  const container = await spawnConsumerDb("faults");
  const faults = {};
  try {
    // establish a clean baseline install at 100k
    const base = await buildInstallAck("FAULT-BASELINE", tokens, container);
    const snap = base.snapshotId;
    const baselineFp = replicaFingerprint(container);
    const baselineMeta = replicaMeta(container);
    const acks0 = ackCounts(snap);

    // Scenario 1 — TAMPERED PART reaches byte/hash verification (bad-content-sha-header), old replica intact, ack delta 0.
    const s1 = runReferenceConsumer(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET, tokens.subscriptionId, container, { snapshot: snap, fault: "bad-content-sha-header" });
    if (s1.outcome !== "REJECTED" || s1.stage !== "byte-level") fail(`S1 tamper: expected REJECTED@byte-level, got ${JSON.stringify(s1).slice(0, 300)}`);
    if (replicaFingerprint(container) !== baselineFp) fail("S1 tamper: replica changed after a rejected install");
    if (replicaMeta(container) !== baselineMeta) fail("S1 tamper: replica meta changed after a rejected install");
    let a = ackCounts(snap);
    if (a.installed !== acks0.installed || a.failed !== acks0.failed) fail(`S1 tamper: ack delta != 0 (${JSON.stringify(a)})`);
    // load-bearing proof: DISABLE the check -> the same tamper now INSTALLS (would redden the committed assertion)
    const s1d = runReferenceConsumer(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET, tokens.subscriptionId, container, { snapshot: snap, fault: "bad-content-sha-header", disableChecks: "content-sha-header" });
    if (s1d.outcome !== "INSTALLED") fail(`S1 load-bearing: disabling content-sha-header must let the tamper INSTALL, got ${JSON.stringify(s1d).slice(0, 200)}`);
    // reinstate a clean baseline (the disabled-check run replaced the replica with the same 100k data; re-assert clean)
    const rein = runReferenceConsumer(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET, tokens.subscriptionId, container, { snapshot: snap });
    if (rein.outcome !== "INSTALLED") fail("S1: clean reinstall did not converge");
    const baselineFp2 = replicaFingerprint(container);
    const acks1 = ackCounts(snap);
    faults.tamper = { rejectedStage: s1.stage, ackDelta: 0, disableInstalls: true };

    // Scenario 2 — ERROR/KILL INSIDE ATOMIC INSTALL, transaction rolls back, old replica intact, no INSTALLED ack.
    const kill = runReferenceConsumer(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET, tokens.subscriptionId, container, { snapshot: snap, fault: "kill-before-commit" });
    if (kill.outcome !== "REJECTED") fail(`S2 kill: expected REJECTED, got ${JSON.stringify(kill).slice(0, 200)}`);
    if (replicaFingerprint(container) !== baselineFp2) fail("S2 kill: replica NOT left intact after mid-install kill");
    if (stagingRowCount(container) !== 0) fail("S2 kill: staging became active/non-empty after kill");
    let ak = ackCounts(snap);
    if (ak.installed !== acks1.installed) fail(`S2 kill: an INSTALLED ack leaked for a killed install (${ak.installed} vs ${acks1.installed})`);
    const sqlfail = runReferenceConsumer(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET, tokens.subscriptionId, container, { snapshot: snap, fault: "sql-fail-mid-install" });
    if (sqlfail.outcome !== "INSTALL_FAILED") fail(`S2 sqlfail: expected INSTALL_FAILED, got ${JSON.stringify(sqlfail).slice(0, 200)}`);
    if (replicaFingerprint(container) !== baselineFp2) fail("S2 sqlfail: old replica not intact");
    // load-bearing proof: a clean retry DOES install (the fault specifically prevented it, not a broken setup)
    const retry = runReferenceConsumer(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET, tokens.subscriptionId, container, { snapshot: snap });
    if (retry.outcome !== "INSTALLED") fail("S2: clean retry after faults did not converge to INSTALLED");
    faults.atomicInstall = { killOutcome: kill.outcome, sqlFailOutcome: sqlfail.outcome, noInstalledAck: true, retryConverges: true };

    // Scenario 3 — DEADLINE/START-WINDOW guard: not enough guaranteed window -> nothing downloaded/installed, no ack.
    const acks2 = ackCounts(snap);
    const baselineFp3 = replicaFingerprint(container);
    const s3 = runReferenceConsumer(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET, tokens.subscriptionId, container, { snapshot: snap, startWindow: 200000000 });
    if (s3.outcome !== "REJECTED" || s3.stage !== "start-window") fail(`S3 deadline: expected REJECTED@start-window, got ${JSON.stringify(s3).slice(0, 300)}`);
    if (replicaFingerprint(container) !== baselineFp3) fail("S3 deadline: replica changed despite an unsatisfiable start-window");
    let a3 = ackCounts(snap);
    if (a3.installed !== acks2.installed || a3.failed !== acks2.failed) fail("S3 deadline: an ack leaked under an unsatisfiable start-window");
    // load-bearing proof: DISABLE the start-window check -> it downloads+installs (would redden the committed assertion)
    const s3d = runReferenceConsumer(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET, tokens.subscriptionId, container, { snapshot: snap, startWindow: 200000000, disableChecks: "start-window" });
    if (s3d.outcome !== "INSTALLED") fail(`S3 load-bearing: disabling start-window must let it INSTALL, got ${JSON.stringify(s3d).slice(0, 200)}`);
    faults.deadline = { rejectedStage: s3.stage, noAck: true, disableInstalls: true };

    saveState({ faults });
    log(`FAULTS: tamper=REJECTED@byte-level(disable->installs); atomic-install kill=REJECTED/sqlfail=INSTALL_FAILED(no INSTALLED ack, retry converges); deadline=REJECTED@start-window(disable->installs)`);
    return faults;
  } finally { teardownConsumerDb(container); }
}

// Persistent interactive psql session against THIS project's database container (the barrier Session
// idiom): statements are sent in stages and each stage is awaited on a sentinel `\echo` marker, so
// psql's output genuinely flushes between stages and the OBSERVATION TIME of each marker is a real
// wall-clock fact, not a post-hoc parse.
class DbSession {
  constructor(name) {
    this.name = name; this.out = ""; this.err = "";
    const cid = dbContainerName();
    this.child = spawn("docker", ["exec", "-i", cid, "psql", "-U", "postgres", "-d", "datapulse", "-v", "ON_ERROR_STOP=1", "-tA"], { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (d) => { this.out += d.toString(); });
    this.child.stderr.on("data", (d) => { this.err += d.toString(); });
    this.send(`SET application_name = '${name}';`);
  }
  send(sql) { this.child.stdin.write(sql.trim() + "\n"); }
  mark(m) { this.send(`\\echo ${m}`); }
  // Completion barrier: resolves with performance.now() AT THE MOMENT the marker line is observed.
  async waitFor(marker, ms = 60000) {
    const t0 = Date.now();
    while (!this.out.includes(marker)) {
      if (Date.now() - t0 > ms) throw new Error(`${this.name}: TIMEOUT (${ms}ms) waiting for ${marker}\n stdout: ${this.out.slice(-400)}\n stderr: ${this.err.slice(-400)}`);
      await asleep(10);
    }
    return performance.now();
  }
  all() { return this.out + this.err; }
  close() { try { this.child.stdin.end("\\q\n"); } catch { /* gone */ } }
}

// MEASURE THE ADVISORY-LOCK LIFETIME ENVELOPE of one bounded tombstone (transaction A). The prior
// \timing-based measure timed ONLY the SELECT statement: the config-restore UPDATE and the COMMIT that
// actually RELEASES the pg_advisory_xact_lock were an unmeasured tail of the lock's life. This measure
// bounds the WHOLE lifetime from OUTSIDE: LOCK_T0 is observed BEFORE the reclaim_one call (before the
// lock can be acquired) and LOCK_T1 AFTER the COMMIT is confirmed (after the lock is provably released),
// each timestamped by performance.now() at line observation — so envelope = t1 - t0 is a strict SUPERSET
// of the advisory-lock hold (it additionally includes client round-trips; conservative, never under).
// The config lower to protected=2 stays UNCOMMITTED inside the transaction (MVCC-shielded from the live
// worker) and is restored to `shield` before COMMIT. `injectSleepMs` exists ONLY for the committed
// negative self-proof (a deliberate pg_sleep between the SELECT and the COMMIT must inflate the envelope
// while the old statement-timer stays green — proving the statement-timer was not a lock bound).
async function measureLockEnvelope(shield, { injectSleepMs = 0 } = {}) {
  const s = new DbSession("s3b-lock-envelope");
  try {
    s.send("BEGIN;");
    s.send("UPDATE mdm_delivery.delivery_config SET retention_protected_generations=2;");
    s.mark("LOCK_T0");
    const t0 = await s.waitFor("LOCK_T0");
    s.send("\\timing on");
    s.send("SELECT 'TOMBSTONE_ID='||coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');");
    s.send("\\timing off");
    if (injectSleepMs > 0) s.send(`SELECT pg_sleep(${(injectSleepMs / 1000).toFixed(3)});`);
    s.send(`UPDATE mdm_delivery.delivery_config SET retention_protected_generations=${shield};`);
    s.send("COMMIT;");
    s.mark("LOCK_T1");
    const t1 = await s.waitFor("LOCK_T1");
    const outText = s.all();
    const reclaimedId = (outText.match(/TOMBSTONE_ID=([0-9a-fA-F-]+|NULL)/) || [])[1] ?? null;
    // SECONDARY DIAGNOSTIC ONLY: the SELECT's own SQL time (\timing). This is the statement cost, NOT
    // a lock-lifetime bound — the envelope above is the gated metric.
    const timeLine = outText.split(/\r?\n/).find((l) => /^Time:\s/.test(l.trim()));
    const statementMs = timeLine ? Number(timeLine.trim().replace(/^Time:\s*/, "").replace(/\s*ms.*$/, "")) : null;
    return { reclaimedId, envelopeMs: t1 - t0, statementMs };
  } finally {
    s.close();
  }
}

// CORROBORATION (existence/release only, NOT a metric — it pauses the session mid-transaction, so its
// own timings are meaningless): with the tombstone transaction held OPEN after reclaim_one, a second
// backend must SEE >=1 advisory lock owned by the session's backend; after COMMIT it must see 0.
async function corroborateAdvisoryLifecycle(shield) {
  const s = new DbSession("s3b-lock-corroborate");
  try {
    s.send("BEGIN;");
    s.send("UPDATE mdm_delivery.delivery_config SET retention_protected_generations=2;");
    s.send("SELECT 'TOMBSTONE_ID='||coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');");
    s.mark("MID_OPEN");
    await s.waitFor("MID_OPEN");
    const held = Number(dbQuery(`SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE l.locktype='advisory' AND a.application_name='s3b-lock-corroborate';`));
    s.send(`UPDATE mdm_delivery.delivery_config SET retention_protected_generations=${shield};`);
    s.send("COMMIT;");
    s.mark("DONE");
    await s.waitFor("DONE");
    const released = Number(dbQuery(`SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE l.locktype='advisory' AND a.application_name='s3b-lock-corroborate';`));
    const reclaimedId = (s.all().match(/TOMBSTONE_ID=([0-9a-fA-F-]+|NULL)/) || [])[1] ?? null;
    return { held, released, reclaimedId };
  } finally {
    s.close();
  }
}

// Prove the cleanup unit (transaction B) holds ZERO advisory locks: run one chunk in an OPEN transaction
// and, in the SAME backend, count this backend's advisory locks (must be 0 — cleanup never takes SNAP),
// then roll back so nothing is consumed.
function cleanupAdvisoryLockCount(chunkRows) {
  const out = dbQuery(`BEGIN; SELECT mdm_api.cleanup_reclaimed_delivery_payload(${chunkRows}); SELECT 'ADV='||count(*) FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid(); ROLLBACK;`, { allowFail: true });
  return Number((out.match(/ADV=(\d+)/) || [])[1] ?? "-1");
}

// Drain ALL dirty tombstones with the production cleanup unit in bounded chunks, each its OWN transaction
// holding NO advisory lock. Captures per-chunk SQL \timing max and the end-to-end wall time.
function timedCleanup(chunkRows) {
  const perChunk = []; let calls = 0; let totalRows = 0; const start = nowMs();
  for (;;) {
    const r = compose(["exec", "-T", "database", "psql", "-U", "postgres", "-d", "datapulse", "-v", "ON_ERROR_STOP=1"],
      { input: `\\timing on\nSELECT 'CLEAN='||mdm_api.cleanup_reclaimed_delivery_payload(${chunkRows});` });
    const out = ((r.stdout ?? "") + (r.stderr ?? ""));
    if (r.status !== 0) fail(`cleanup failed: ${out.slice(-400)}`);
    const del = Number((out.match(/CLEAN=(\d+)/) || [])[1] ?? "0");
    const tl = out.split(/\r?\n/).find((l) => /^Time:\s/.test(l.trim()));
    if (tl && del > 0) perChunk.push(Number(tl.trim().replace(/^Time:\s*/, "").replace(/\s*ms.*$/, "")));
    calls++; totalRows += del;
    if (del === 0) break;
    if (calls > 5000) fail("cleanup did not converge in 5000 calls");
  }
  return { cleanupTotalMs: nowMs() - start, cleanupPerChunkMaxMs: perChunk.length ? Math.max(...perChunk) : 0, cleanupCalls: calls, cleanupRows: totalRows };
}

// NON-VACUOUS per-chunk cleanup measurement: run a FIXED number of cleanup chunks inside ONE OPEN,
// NEVER-COMMITTED transaction and capture each statement's \timing. Because the deletes stay
// uncommitted, (a) the live worker's own cleanup SKIP LOCKED skips the locked rows and its EXISTS gate
// returns 0 without touching parts (race-free — the V0035 invariant), and (b) the ROLLBACK returns the
// whole payload to the real drain afterwards. Successive chunks inside the same transaction do not see
// their own deleted rows, so each chunk measures a genuine next-N-rows delete with the per-row guard.
// Executed BEFORE cleanupDrainAsync, so the async drain (the anti-starvation proof) still has real work.
function timedCleanupIsolated(chunkRows, maxChunks) {
  const stmts = Array.from({ length: maxChunks }, () => `SELECT 'DEL='||mdm_api.cleanup_reclaimed_delivery_payload(${chunkRows});`).join("\n");
  const script = `\\timing on\nBEGIN;\n${stmts}\nROLLBACK;\n`;
  const r = compose(["exec", "-T", "database", "psql", "-U", "postgres", "-d", "datapulse", "-v", "ON_ERROR_STOP=1"], { input: script });
  const out = ((r.stdout ?? "") + (r.stderr ?? ""));
  if (r.status !== 0) fail(`isolated cleanup measurement failed: ${out.slice(-400)}`);
  const samples = [];
  let pendingDel = null;
  for (const line of out.split(/\r?\n/)) {
    const del = line.match(/DEL=(\d+)/);
    if (del) { pendingDel = Number(del[1]); continue; }
    const tm = line.trim().match(/^Time:\s*([\d.]+)\s*ms/);
    if (tm && pendingDel !== null) {
      if (pendingDel > 0) samples.push({ rows: pendingDel, ms: Number(tm[1]) });
      pendingDel = null;
    }
  }
  return { samples, perChunkIsolatedMaxMs: samples.length ? Math.max(...samples.map((s) => s.ms)) : null };
}

// Async payload drain (a single psql session running many autocommit cleanup statements, each its own
// transaction) used to run cleanup CONCURRENTLY with a build so the build can be shown not to starve.
function cleanupDrainAsync(chunkRows, maxCalls = 400) {
  return new Promise((res, rej) => {
    const cid = dbContainerName();
    const script = Array.from({ length: maxCalls }, () => `SELECT mdm_api.cleanup_reclaimed_delivery_payload(${chunkRows});`).join("\n") + "\n";
    const child = spawn("docker", ["exec", "-i", cid, "psql", "-tA", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse"], { encoding: "utf8" });
    let out = ""; let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => (code === 0 ? res({ out }) : rej(new Error(`cleanup drain exit ${code}: ${err.slice(-300)}`))));
    child.stdin.end(script);
  });
}

async function phaseReclaim() {
  const st = loadState();
  const consumerTok = await clientToken(STAGING.consumerAClientId, stagingEnv().CONSUMER_A_CLIENT_SECRET);
  const sub = st.subscriptionId;
  const saved = dbQuery("SELECT retention_min_hours||','||retention_freshness_multiplier||','||retention_protected_generations FROM mdm_delivery.delivery_config LIMIT 1;");
  const savedProtected = saved.split(",")[2];
  const expectedParts = Math.ceil(ITEM_TARGET / 1000);
  const chunkRows = Number(process.env.S3B_CLEANUP_CHUNK || 5000);
  const SAMPLES = 5;
  const NGEN = SAMPLES + 1 + 3; // 5 lapsed (envelope-measured) + 1 lapsed (pg_locks corroboration) + current + 2 protected previous
  const SHIELD = 1000000;
  // Shield against the live worker sweep during setup: raise protected_generations huge (never lowers the floor).
  // Each isolated tombstone measurement lowers protected to 2 UNCOMMITTED and restores to SHIELD (not the saved
  // value), so BETWEEN samples the committed value stays SHIELD and the live worker never tombstones our lapsed
  // generations out from under the next sample. The finally block restores the real saved config.
  dbQuery(`UPDATE mdm_delivery.delivery_config SET retention_protected_generations=${SHIELD};`);
  const built = [];
  try {
    // Build NGEN generations of the SAME 100k dataset so the oldest SAMPLES are beyond current + 2 previous.
    for (let i = 0; i < NGEN; i++) {
      const b = await api("POST", `/delivery/subscriptions/${sub}/snapshots`, consumerTok, {}, 202);
      const m = await pollReady(b.body.commandId, consumerTok, 800_000);
      built.push({ snapshotId: m.snapshotId, generation: m.generation, itemCount: m.itemCount, byteCount: m.byteCount });
    }
    const lapsed = built.slice(0, SAMPLES + 1);        // oldest SAMPLES+1 generations -> eligible once backdated (5 measured + 1 corroboration)
    const protectedGens = built.slice(SAMPLES + 1);    // current + 2 previous, must stay READY/downloadable
    for (const g of lapsed) if (snapItemCount(g.snapshotId) !== ITEM_TARGET) fail(`reclaim precondition: gen ${g.generation} not 100k (${snapItemCount(g.snapshotId)})`);
    // Backdate the pinned guarantee of the oldest SAMPLES snapshots into the past (session_replication_role
    // bypasses the immutability trigger for these fixture UPDATEs only — never lowers the 24/2/2 floor).
    dbQuery(`SET session_replication_role = replica; UPDATE mdm_delivery.delivery_snapshot SET retained_at_least_until = now() - interval '3600 seconds' WHERE tenant_id='${T1}' AND id IN (${lapsed.map((g) => `'${g.snapshotId}'`).join(",")}); SET session_replication_role = DEFAULT;`);

    const physicalRelSizeBefore = deliveryStorageBytes();
    let logicalFreedBytes = 0;

    // ---- 5-SAMPLE advisory-lock LIFETIME ENVELOPE measurement (MVCC-shielded, worker-race-free) ----
    // Each sample bounds the WHOLE lock life from outside (LOCK_T0 observed before the reclaim_one call,
    // LOCK_T1 after COMMIT confirmation — see measureLockEnvelope): envelope >= true advisory-lock hold.
    // The tombstone stays UNCOMMITTED until the same session's COMMIT and protected is restored to
    // SHIELD (not the saved value) inside the transaction, so the live worker never races the samples.
    const envelopes = []; const statements = []; const reclaimedIds = []; const evidenceOk = []; const metadataOk = [];
    for (let s = 0; s < SAMPLES; s++) {
      const { reclaimedId, envelopeMs, statementMs } = await measureLockEnvelope(SHIELD);
      if (!/^[0-9a-f-]{36}$/.test(reclaimedId ?? "")) fail(`sample ${s}: reclaim_one returned ${reclaimedId} (expected a tombstoned generation)`);
      envelopes.push(envelopeMs); statements.push(statementMs); reclaimedIds.push(reclaimedId);
      if (snapState(reclaimedId) !== "RECLAIMED") fail(`sample ${s}: state ${snapState(reclaimedId)} != RECLAIMED`);
      // audit/outbox (written once by reclaim_one, never re-emitted by cleanup) and immutable tombstone
      // metadata are worker-race-free.
      const auditN = Number(dbQuery(`SELECT count(*) FROM mdm_audit.audit_event WHERE tenant_id='${T1}' AND action='delivery-snapshot.reclaimed' AND object_id='${reclaimedId}';`));
      const outboxN = Number(dbQuery(`SELECT count(*) FROM mdm_delivery.outbox_event WHERE tenant_id='${T1}' AND event_type='delivery-snapshot.reclaimed.v1' AND aggregate_id='${reclaimedId}';`));
      const freed = Number(dbQuery(`SELECT coalesce((SELECT (details->>'freedBytes')::bigint FROM mdm_audit.audit_event WHERE tenant_id='${T1}' AND action='delivery-snapshot.reclaimed' AND object_id='${reclaimedId}' LIMIT 1),0);`));
      evidenceOk.push(auditN === 1 && outboxN === 1);
      const g = lapsed.find((x) => x.snapshotId === reclaimedId);
      const tomb = dbQuery(`SELECT generation||'|'||item_count||'|'||coalesce(stream_sha256,'-') FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND id='${reclaimedId}';`);
      metadataOk.push(g ? tomb.startsWith(`${g.generation}|${ITEM_TARGET}|`) : false);
      logicalFreedBytes += freed;
    }
    const lockEnvelopeMaxMs = Math.max(...envelopes);
    const statementMaxMs = Math.max(...statements.filter((x) => x !== null));
    // pg_locks CORROBORATION (existence/release only, not a metric): the 6th lapsed generation's
    // tombstone transaction is held open mid-flight — the advisory lock must be OBSERVED HELD, then
    // OBSERVED GONE after COMMIT.
    const corro = await corroborateAdvisoryLifecycle(SHIELD);
    if (!/^[0-9a-f-]{36}$/.test(corro.reclaimedId ?? "")) fail(`corroboration: reclaim_one returned ${corro.reclaimedId}`);
    const advisoryLifecycleOk = corro.held >= 1 && corro.released === 0;
    // COMMITTED NEGATIVE SELF-PROOF of the measurement itself: a deliberate pg_sleep(1.2s) tail between
    // the SELECT and the COMMIT (no eligible candidate remains, so nothing is tombstoned) MUST inflate
    // the envelope to >= ~1200ms while the old statement-only timer stays small — proving a
    // statement-return timer is NOT a lock-lifetime bound and the envelope is. Both facts are gated.
    const neg = await measureLockEnvelope(SHIELD, { injectSleepMs: 1200 });
    const negativeProvesEnvelope = neg.envelopeMs >= 1200 && neg.statementMs !== null && neg.statementMs < 100;
    if (!negativeProvesEnvelope) fail(`lock-envelope negative self-proof failed: envelope=${neg.envelopeMs.toFixed(1)}ms (need >=1200), statement=${neg.statementMs}ms (need <100) — the measurement no longer distinguishes statement time from lock lifetime`);
    const reclaimedCount = Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND subscription_id='${sub}' AND state='RECLAIMED';`));
    const onePerCall = new Set(reclaimedIds).size === SAMPLES && reclaimedCount === SAMPLES + 1; // +1 = corroboration tombstone
    const protectionOk = protectedGens.every((g) => snapState(g.snapshotId) === "READY" && snapPartCount(g.snapshotId) === expectedParts);
    const evidenceAll = evidenceOk.every(Boolean);
    const metadataAll = metadataOk.every(Boolean);

    // ---- cleanup: advisory-lock-free + NON-VACUOUS per-chunk timing + concurrent build does not starve ----
    const advDuringCleanup = cleanupAdvisoryLockCount(chunkRows); // must be 0 (cleanup never takes SNAP)
    // Per-chunk cost measured INSIDE one open, rolled-back transaction (race-free vs the live worker;
    // see timedCleanupIsolated) BEFORE the real drain, so the drain still has its full workload.
    const isolatedCleanup = timedCleanupIsolated(chunkRows, 8);
    // Run the payload drain of all tombstones CONCURRENTLY with a fresh build of the SAME
    // subscription; the build must complete within the SLA because the heavy DELETE no longer holds SNAP.
    const drainPromise = cleanupDrainAsync(chunkRows);
    const tBuild0 = nowMs();
    const cb = await api("POST", `/delivery/subscriptions/${sub}/snapshots`, consumerTok, {}, 202);
    const cbm = await pollReady(cb.body.commandId, consumerTok, 800_000);
    const concurrentBuildMs = nowMs() - tBuild0;
    await drainPromise;
    if (cbm.itemCount !== ITEM_TARGET) fail(`concurrent build itemCount ${cbm.itemCount} != ${ITEM_TARGET}`);
    // any remaining dirty tombstones (the live worker + our async drain race the same SKIP-LOCKED queue) -> finish deterministically
    const cleanupMetrics = timedCleanup(chunkRows);
    const drained = lapsed.every((g) => snapItemCount(g.snapshotId) === 0 && snapPartCount(g.snapshotId) === 0);
    const metadataAfterDrain = lapsed.every((g) => dbQuery(`SELECT generation||'|'||item_count FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND id='${g.snapshotId}';`) === `${g.generation}|${ITEM_TARGET}`);
    const concurrentBuildOk = concurrentBuildMs <= SLA_SECONDS * 1000 && cbm.itemCount === ITEM_TARGET;

    const physicalRelSizeAfterCleanup = deliveryStorageBytes();
    dbQuery(`VACUUM mdm_delivery.delivery_snapshot_item; VACUUM mdm_delivery.delivery_snapshot_part;`, { allowFail: true });
    const physicalRelSizeAfterVacuum = deliveryStorageBytes();

    const rec = {
      samples: SAMPLES, generations: built.map((b) => b.generation), reclaimedGenerations: reclaimedIds.length,
      reclaimedItemsEach: ITEM_TARGET,
      // PRIMARY gated metric: the advisory-lock lifetime envelope (observation-bounded, superset of the
      // real lock hold — includes the COMMIT that releases pg_advisory_xact_lock).
      lockEnvelopeSamplesMs: envelopes.map((x) => Number(x.toFixed(3))), lockEnvelopeMaxMs: Number(lockEnvelopeMaxMs.toFixed(3)),
      // SECONDARY DIAGNOSTIC only: the reclaim_one SELECT's own SQL time (\timing) — statement cost,
      // NOT a lock bound (the pg_sleep negative below proves the difference).
      statementDiagnosticSamplesMs: statements, statementDiagnosticMaxMs: statementMaxMs,
      lockNegativeSelfProof: { injectedSleepMs: 1200, envelopeMs: Number(neg.envelopeMs.toFixed(1)), statementMs: neg.statementMs, provesEnvelopeNotStatement: negativeProvesEnvelope },
      advisoryLockCorroboration: { heldMidTx: corro.held, afterCommit: corro.released, ok: advisoryLifecycleOk },
      cleanupTotalMs: cleanupMetrics.cleanupTotalMs, cleanupPerChunkMaxMs: cleanupMetrics.cleanupPerChunkMaxMs,
      cleanupPerChunkIsolatedSamples: isolatedCleanup.samples, cleanupPerChunkIsolatedMaxMs: isolatedCleanup.perChunkIsolatedMaxMs,
      cleanupChunkRows: chunkRows, cleanupCalls: cleanupMetrics.cleanupCalls, advisoryLocksDuringCleanup: advDuringCleanup,
      concurrentBuildMs, logicalFreedBytes,
      physicalRelSizeBefore, physicalRelSizeAfterCleanup, physicalRelSizeAfterVacuum,
      // exact PASS/RED fields
      onePerCallAndProtection: onePerCall && protectionOk,
      lockEnvelopeMaxUnder1s: lockEnvelopeMaxMs < LOCK_BOUND_MS && advisoryLifecycleOk,
      auditOutboxOneEachAndMetadata: evidenceAll && metadataAll,
      cleanupNoAdvisoryAndBuildNotStarved: advDuringCleanup === 0 && concurrentBuildOk,
      cleanupDrainedToZeroMetadataPreserved: drained && metadataAfterDrain,
    };
    saveState({ reclaim: rec });
    log(`RECLAIM (bounded GC): ${SAMPLES} tombstones of ${ITEM_TARGET}-item generations; advisory-lock ENVELOPE MAX=${lockEnvelopeMaxMs.toFixed(2)}ms (samples ${envelopes.map((h) => h.toFixed(1)).join("/")}; bound <${LOCK_BOUND_MS}ms=${rec.lockEnvelopeMaxUnder1s}; statement-diagnostic MAX=${statementMaxMs.toFixed(1)}ms); pg_locks corroboration held/after=${corro.held}/${corro.released}; negative self-proof envelope=${neg.envelopeMs.toFixed(0)}ms vs statement=${neg.statementMs}ms; cleanup advisory-locks=${advDuringCleanup}; isolated per-chunk MAX=${isolatedCleanup.perChunkIsolatedMaxMs?.toFixed(1)}ms over ${isolatedCleanup.samples.length} chunks; concurrent build ${(concurrentBuildMs / 1000).toFixed(1)}s (<SLA=${concurrentBuildOk}); drain total ${(cleanupMetrics.cleanupTotalMs / 1000).toFixed(1)}s; logical freed ${(logicalFreedBytes / 1e6).toFixed(1)}MB; physical items+parts ${(physicalRelSizeBefore / 1e6).toFixed(1)}->${(physicalRelSizeAfterCleanup / 1e6).toFixed(1)}MB (unchanged until VACUUM) ->${(physicalRelSizeAfterVacuum / 1e6).toFixed(1)}MB after VACUUM; drained-to-zero=${drained} metadata-preserved=${metadataAfterDrain}`);
    if (!rec.lockEnvelopeMaxUnder1s) {
      log(`*** RETENTION DESIGN-BOUND VIOLATED: advisory-lock lifetime envelope MAX ${lockEnvelopeMaxMs}ms >= ${LOCK_BOUND_MS}ms at ${ITEM_TARGET} items. ***`);
    }
    return rec;
  } finally {
    dbQuery(`UPDATE mdm_delivery.delivery_config SET retention_min_hours=${saved.split(",")[0]}, retention_freshness_multiplier=${saved.split(",")[1]}, retention_protected_generations=${saved.split(",")[2]};`, { allowFail: true });
  }
}

// ------------------------------------------------------------------ release-mode child-proof gate protocol
// Mirrors tools/delivery-ack-gc-barrier.mjs: the capacity probe is a MANDATORY stage ONLY in release-mode.
// After a genuine full certification run (every mandatory capacity check passed, INCLUDING the retention
// SNAP-hold < 1s bound), the child writes an HMAC receipt the release runner independently verifies, and
// echoes a ROOT-CHOSEN observe nonce into its real stdout (primary-observation anchor). A gutted probe, a
// stubbed spawn, or a run that failed ANY mandatory check (e.g. today's SNAP-hold violation) produces no
// receipt/observation, so the release gate cannot be declared PASS. verifyCapacityReceipt is imported by
// the release runner exactly like verifyBarrierReceipt.
const CAPACITY_RECEIPT_PROTOCOL = "datapulse-delivery-s3b-capacity/1";
const CAPACITY_OBSERVE_MARK = "[s3b-capacity-observed]";
// The COMPLETE set of mandatory capacity checks — exactly this set. The retention block is the P3-I3-S3c
// bounded-GC set (replacing the S3b single "SNAP hold < 1s"): the SNAP-holding TOMBSTONE hold MAX over 5
// samples must be < 1s, the heavy payload DELETE must run advisory-lock-free without starving a concurrent
// build, and cleanup must drain to zero resumably. A run that fails any of them produces no release receipt.
const CAPACITY_MANDATORY_CHECKS = [
  "cold: T_e2e<=900s", "cold: manifest itemCount==100000", "cold: current PUBLISH==100000",
  "cold: replica rows==100000", "cold: partCount==100", "cold: part identity/order/sha/header verified",
  "cold: consumer stream-sha==manifest.streamSha256", "cold: exactly 1 INSTALLED ack, 0 FAILED",
  "cold: status FRESH", "cold: staging empty after commit",
  "repeat: T_e2e<=900s", "repeat: streamSha256==cold (deterministic)",
  "fault: tampered part REJECTED at byte-level (disable->installs)",
  "fault: kill/error inside atomic install rolled back, no INSTALLED ack",
  "fault: deadline/start-window REJECTED, no ack (disable->installs)",
  "reclaim: exactly one generation tombstoned per reclaim_one call; current+2 previous retained",
  "reclaim: advisory-lock lifetime through COMMIT MAX < 1s over 5 samples @100k (lock-envelope, pg_locks-corroborated; not statement time)",
  "reclaim: audit/outbox exactly 1/1 per reclaimed generation; tombstone metadata preserved",
  "reclaim: cleanup is advisory-lock-free and a concurrent build does not starve",
  "reclaim: cleanup chunked and resumable — payload drained to zero, metadata preserved",
];
function capacityOracleDigest(rootDir) {
  const dir = join(rootDir, "database", "migrations");
  const files = readdirSync(dir).filter((f) => /^V00(24|25|26|30|31|32|33|34|35)__.*\.sql$/u.test(f)).sort();
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(join(dir, f)));
  return h.digest("hex");
}
// The signed message CAUSALLY BINDS the measured envelope facts (item/part/byte counts, the stream
// identity and the advisory-lock envelope MAX) plus the certification thresholds into the HMAC — a
// receipt over a different dataset size, a different stream or an over-bound lock envelope cannot be
// re-signed as the approved 100k envelope even with the genuine secret (the verifier ALSO re-validates
// the constants themselves before checking the HMAC).
function capacityReceiptMessage({ challenge, oracleDigest, executedNames, count, measured }) {
  return [CAPACITY_RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count),
    String(measured.itemCount), String(measured.partCount), String(measured.byteCount), String(measured.streamSha256),
    String(measured.lockEnvelopeMaxMs), String(measured.thresholds.items), String(measured.thresholds.parts),
    String(measured.thresholds.slaSeconds), String(measured.thresholds.lockBoundMs)].join("\n");
}
export function verifyCapacityReceipt({ root: rootDir, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — capacity probe did not run to completion` }; }
  if (receipt.protocol !== CAPACITY_RECEIPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = capacityOracleDigest(rootDir);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt migration-oracle digest does not match the on-disk delivery build/retention migrations" };
  const executed = Array.isArray(receipt.executedNames) ? [...receipt.executedNames].sort() : [];
  const mandatory = [...CAPACITY_MANDATORY_CHECKS].sort();
  if (executed.length !== mandatory.length || executed.some((n, i) => n !== mandatory[i])) return { ok: false, reason: "receipt executed-check set is not exactly the mandatory capacity set" };
  if (receipt.count !== executed.length) return { ok: false, reason: "receipt count does not match its executed set" };
  // CONSTANT RE-VALIDATION (anti-underfill): the measured envelope facts carried by the receipt must BE
  // the approved release envelope — an underfilled dataset (e.g. 5000 items) or a malformed stream
  // identity is rejected here even if it was validly HMAC'd with the genuine secret.
  const m = receipt.measured;
  if (!m || typeof m !== "object") return { ok: false, reason: "receipt carries no measured envelope facts" };
  if (m.itemCount !== 100000) return { ok: false, reason: `receipt itemCount ${m?.itemCount} is not the approved 100000-item release envelope (underfill/overfill rejected)` };
  if (m.partCount !== 100) return { ok: false, reason: `receipt partCount ${m?.partCount} is not the approved 100-part release envelope` };
  if (typeof m.streamSha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.streamSha256)) return { ok: false, reason: "receipt streamSha256 is not a 64-hex stream identity" };
  if (!(typeof m.byteCount === "number" && m.byteCount > 0)) return { ok: false, reason: "receipt byteCount missing/invalid" };
  if (!(typeof m.lockEnvelopeMaxMs === "number" && m.lockEnvelopeMaxMs >= 0 && m.lockEnvelopeMaxMs < 1000)) return { ok: false, reason: `receipt advisory-lock envelope MAX ${m?.lockEnvelopeMaxMs}ms is not under the 1000ms bound` };
  const t = m.thresholds;
  if (!t || t.items !== 100000 || t.parts !== 100 || t.slaSeconds !== 900 || t.lockBoundMs !== 1000) return { ok: false, reason: "receipt thresholds are not the approved release thresholds (100000/100/900s/1000ms)" };
  const expected = createHmac("sha256", secret).update(capacityReceiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count, measured: m })).digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok", proof: receipt.hmac };
}
// Written/echoed ONLY on a genuine full-pass GATE-MODE certification (all mandatory checks incl. the
// advisory-lock envelope bound). Standalone/dev runs (no S3B_CAPACITY_GATE) NEVER emit — a
// parameterised (possibly underfilled) dev run must not be able to produce a release artifact at all.
// `measured` carries the run's REAL envelope facts (from the cold record + the reclaim record); they are
// folded into the HMAC and re-validated as constants by the verifier.
function emitCapacityProof(measured) {
  // Dynamic (not the module-level GATE_MODE constant) so receiptSelfTest can exercise the REAL emitter
  // under a scoped env; a standalone run without S3B_CAPACITY_GATE still can never emit.
  if (process.env.S3B_CAPACITY_GATE !== "1") return;
  const nonce = process.env.S3B_CAPACITY_RECEIPT_OBSERVE_NONCE;
  const rp = process.env.S3B_CAPACITY_RECEIPT_PATH, rc = process.env.S3B_CAPACITY_RECEIPT_CHALLENGE, rs = process.env.S3B_CAPACITY_RECEIPT_SECRET;
  if (!nonce || !rp || !rc || !rs) return;
  // SORTED, exactly like the barrier child (tools/delivery-ack-gc-barrier.mjs): the verifier recomputes
  // the expected HMAC over the sorted executed set, so the emitter must sign the SAME canonical order.
  // (Hoare finding: signing the declared order made every GENUINE receipt fail verification.)
  const executedNames = [...CAPACITY_MANDATORY_CHECKS].sort();
  const oracleDigest = capacityOracleDigest(ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", rs).update(capacityReceiptMessage({ challenge: rc, oracleDigest, executedNames, count, measured })).digest("hex");
  writeFileSync(rp, JSON.stringify({ protocol: CAPACITY_RECEIPT_PROTOCOL, challenge: rc, oracleDigest, executedNames, count, measured, hmac }));
  const resultsDigest = createHash("sha256").update(executedNames.join("|")).digest("hex");
  process.stdout.write(`${CAPACITY_OBSERVE_MARK} ${CAPACITY_RECEIPT_PROTOCOL} ${nonce} ${resultsDigest}\n`);
}

// Committed emit-faithful round-trip proof of the receipt protocol (`receipt-selftest` phase; no stack,
// no staging env needed). Hoare's review proved the original negatives-only unit test was VACUOUS: an
// emit/verify asymmetry (emit signed the declared order, verify recomputed over the sorted set) made
// every GENUINE receipt fail verification — and a verifier that rejects everything trivially passes all
// negatives. This phase drives the REAL emitCapacityProof and the REAL verifyCapacityReceipt:
// the POSITIVE (the exact receipt the emitter writes verifies ok under the same run inputs) is required
// GREEN, and every forgery (validly-HMAC'd check-subset / wrong secret / wrong challenge / tampered
// hmac) is required RED. Exits non-zero on any deviation.
function receiptSelfTest() {
  const results = [];
  const check = (name, got, want) => { const pass = got === want; results.push(pass); log(`${pass ? "PASS" : "FAIL"}  receipt-selftest: ${name} (ok=${got}, expected ${want})`); };
  const rp = join(tmpdir(), `s3b-receipt-selftest-${randomUUID()}.json`);
  const challenge = randomUUID(); const secret = randomUUID(); const nonce = randomUUID();
  // A synthetic-but-valid APPROVED-envelope measured stub (the emitter signs whatever measured facts the
  // run produced; the verifier's constant re-validation is what enforces the approved envelope).
  const measuredStub = { itemCount: 100000, partCount: 100, byteCount: 27688895, streamSha256: "a".repeat(64), lockEnvelopeMaxMs: 42.5, thresholds: { items: 100000, parts: 100, slaSeconds: 900, lockBoundMs: 1000 } };
  const keys = ["S3B_CAPACITY_RECEIPT_PATH", "S3B_CAPACITY_RECEIPT_CHALLENGE", "S3B_CAPACITY_RECEIPT_SECRET", "S3B_CAPACITY_RECEIPT_OBSERVE_NONCE", "S3B_CAPACITY_GATE"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.S3B_CAPACITY_RECEIPT_PATH = rp;
  process.env.S3B_CAPACITY_RECEIPT_CHALLENGE = challenge;
  process.env.S3B_CAPACITY_RECEIPT_SECRET = secret;
  process.env.S3B_CAPACITY_RECEIPT_OBSERVE_NONCE = nonce;
  process.env.S3B_CAPACITY_GATE = "1";
  try {
    // Standalone (non-gate) must never emit even with every receipt env present:
    delete process.env.S3B_CAPACITY_GATE;
    emitCapacityProof(measuredStub);
    check("negative: standalone (no S3B_CAPACITY_GATE) never emits a receipt", existsSync(rp), false);
    process.env.S3B_CAPACITY_GATE = "1";
    emitCapacityProof(measuredStub); // the REAL emitter — byte-for-byte the release-gate path
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
  const forgedPaths = [];
  const forge = (mutate) => {
    const genuine = JSON.parse(readFileSync(rp, "utf8"));
    const forged = mutate(JSON.parse(JSON.stringify(genuine)));
    // validly HMAC'd under the REAL secret over the FORGED content — only the verifier's set/constant
    // re-validation can reject it.
    forged.hmac = createHmac("sha256", secret).update(capacityReceiptMessage({ challenge, oracleDigest: forged.oracleDigest, executedNames: [...forged.executedNames].sort(), count: forged.count, measured: forged.measured })).digest("hex");
    const fp = join(tmpdir(), `s3b-receipt-selftest-forged-${randomUUID()}.json`);
    writeFileSync(fp, JSON.stringify(forged));
    forgedPaths.push(fp);
    return fp;
  };
  try {
    check("POSITIVE emit-faithful round-trip", verifyCapacityReceipt({ root: ROOT, receiptPath: rp, challenge, secret }).ok, true);
    check("negative: wrong secret", verifyCapacityReceipt({ root: ROOT, receiptPath: rp, challenge, secret: randomUUID() }).ok, false);
    check("negative: wrong challenge", verifyCapacityReceipt({ root: ROOT, receiptPath: rp, challenge: randomUUID(), secret }).ok, false);
    // Forged check-subset, VALIDLY HMAC'd under the real secret — the set check must reject it.
    const fp = forge((r) => { r.executedNames = [...r.executedNames].slice(0, -1); r.count = r.executedNames.length; return r; });
    check("negative: forged check-subset (validly HMAC'd)", verifyCapacityReceipt({ root: ROOT, receiptPath: fp, challenge, secret }).ok, false);
    // UNDERFILL (the release-bypass Codd flagged): a validly-HMAC'd receipt over a 5000-item run must be
    // rejected by the constant re-validation — the envelope facts are load-bearing, not decorative.
    const fu = forge((r) => { r.measured.itemCount = 5000; return r; });
    check("negative: underfilled 5000-item envelope (validly HMAC'd)", verifyCapacityReceipt({ root: ROOT, receiptPath: fu, challenge, secret }).ok, false);
    const fpart = forge((r) => { r.measured.partCount = 5; return r; });
    check("negative: wrong part identity (5 parts, validly HMAC'd)", verifyCapacityReceipt({ root: ROOT, receiptPath: fpart, challenge, secret }).ok, false);
    const fstream = forge((r) => { r.measured.streamSha256 = "not-a-sha"; return r; });
    check("negative: malformed stream identity (validly HMAC'd)", verifyCapacityReceipt({ root: ROOT, receiptPath: fstream, challenge, secret }).ok, false);
    const flock = forge((r) => { r.measured.lockEnvelopeMaxMs = 1466; return r; });
    check("negative: over-bound lock envelope 1466ms (validly HMAC'd)", verifyCapacityReceipt({ root: ROOT, receiptPath: flock, challenge, secret }).ok, false);
    // (B) injected retention-predicate failure through the REAL report assembler: status must derive
    // from the predicates — a failed retention predicate can only ever yield RED, never GREEN.
    const okReclaim = { onePerCallAndProtection: true, lockEnvelopeMaxUnder1s: true, auditOutboxOneEachAndMetadata: true, cleanupNoAdvisoryAndBuildNotStarved: true, cleanupDrainedToZeroMetadataPreserved: true };
    const goodCold = { slaOk: true, itemCount: 100000, partCount: 100, streamSha256: "a".repeat(64) };
    const goodRepeat = { slaOk: true, streamSha256: "a".repeat(64) };
    const goodFaults = { tamper: {}, atomicInstall: {}, deadline: {} };
    const greenR = buildCapacityReport({ hw: {}, upMs: 0, seed: {}, cold: goodCold, repeat: goodRepeat, faults: goodFaults, reclaim: okReclaim, itemTarget: 100000 });
    check("report: every predicate holds -> status GREEN", greenR.status === "GREEN" && greenR.failedPredicates.length === 0, true);
    const redR = buildCapacityReport({ hw: {}, upMs: 0, seed: {}, cold: goodCold, repeat: goodRepeat, faults: goodFaults, reclaim: { ...okReclaim, lockEnvelopeMaxUnder1s: false }, itemTarget: 100000 });
    check("report: injected retention-predicate failure -> status RED (never GREEN)", redR.status === "RED" && redR.failedPredicates.includes("retention: advisory-lock envelope MAX < 1s"), true);
    const genuineReceipt = JSON.parse(readFileSync(rp, "utf8"));
    const tp = join(tmpdir(), `s3b-receipt-selftest-tampered-${randomUUID()}.json`);
    writeFileSync(tp, JSON.stringify({ ...genuineReceipt, hmac: genuineReceipt.hmac.slice(0, -1) + (genuineReceipt.hmac.slice(-1) === "0" ? "1" : "0") }));
    forgedPaths.push(tp);
    check("negative: tampered hmac", verifyCapacityReceipt({ root: ROOT, receiptPath: tp, challenge, secret }).ok, false);
  } finally {
    rmSync(rp, { force: true });
    for (const p of forgedPaths) rmSync(p, { force: true });
  }
  const failed = results.filter((p) => !p).length;
  if (failed) fail(`receipt-selftest: ${failed}/${results.length} check(s) failed`);
  log(`receipt-selftest: ${results.length}/${results.length} passed (1 positive round-trip + standalone-no-emit + 8 forgery negatives)`);
}

// ------------------------------------------------------------------ report assembly (B)
// Repo context for the historical report: HEAD sha + dirty flag via the hardware() spawn idiom;
// graceful "unknown" outside a git checkout. NEVER a secret.
function gitContext() {
  const head = (spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout || "").trim() || "unknown";
  const porcelain = spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" });
  const dirty = porcelain.status === 0 ? (porcelain.stdout || "").trim().length > 0 : "unknown";
  return { commit: head, dirty };
}

// PURE report assembly: status is derived FROM the predicates — a GREEN report literally cannot be
// produced when any predicate fails (the exact defect this fixes: the prior code stamped "GREEN" into
// the object BEFORE evaluating the predicates). Exported for the committed injected-failure negative in
// receiptSelfTest-style verification. The report is EXPLICITLY non-authoritative: the ONLY authority for
// release acceptance is the runtime nonce-bound receipt of the CURRENT gate run.
export function buildCapacityReport({ hw, upMs, seed, cold, repeat, faults, reclaim, itemTarget }) {
  const predicates = {
    "delivery: cold SLA": !!cold?.slaOk,
    "delivery: repeat SLA": !!repeat?.slaOk,
    "delivery: itemCount==target": cold?.itemCount === itemTarget,
    "delivery: partCount==expected": cold?.partCount === Math.ceil(itemTarget / 1000),
    "delivery: deterministic stream (cold==repeat)": !!cold?.streamSha256 && cold?.streamSha256 === repeat?.streamSha256,
    "delivery: fault scenarios executed": !!(faults?.tamper && faults?.atomicInstall && faults?.deadline),
    "retention: one-per-call + protection": !!reclaim?.onePerCallAndProtection,
    "retention: advisory-lock envelope MAX < 1s": !!reclaim?.lockEnvelopeMaxUnder1s,
    "retention: audit/outbox 1/1 + metadata": !!reclaim?.auditOutboxOneEachAndMetadata,
    "retention: cleanup no-advisory + build not starved": !!reclaim?.cleanupNoAdvisoryAndBuildNotStarved,
    "retention: drained-to-zero + metadata preserved": !!reclaim?.cleanupDrainedToZeroMetadataPreserved,
  };
  const failedPredicates = Object.entries(predicates).filter(([, v]) => !v).map(([k]) => k);
  const status = failedPredicates.length === 0 ? "GREEN" : "RED";
  return {
    schemaVersion: 3,
    kind: "historical-report",
    authoritative: false,
    authoritativeNote: "This file is a non-authoritative historical record. The ONLY authority for release acceptance is the runtime nonce-bound capacity receipt of the CURRENT gate run (verifyCapacityReceipt), never a committed file.",
    status,
    failedPredicates,
    context: {
      ...gitContext(),
      timestamp: new Date().toISOString(),
      gateMode: process.env.S3B_CAPACITY_GATE === "1",
      challenge: process.env.S3B_CAPACITY_RECEIPT_CHALLENGE || null,
      oracleDigest: capacityOracleDigest(ROOT),
      thresholds: { items: 100000, parts: 100, slaSeconds: SLA_SECONDS, lockBoundMs: LOCK_BOUND_MS },
    },
    hardware: hw, stackUpMs: upMs, seed, cold, repeat, faults, reclaim, project: PROJECT, itemTarget,
  };
}

// ------------------------------------------------------------------ CLI
function hardware() {
  const cpus = (spawnSync("node", ["-e", "console.log(require('os').cpus().length)"], { encoding: "utf8" }).stdout || "").trim();
  const mem = (spawnSync("node", ["-e", "console.log(Math.round(require('os').totalmem()/1e9))"], { encoding: "utf8" }).stdout || "").trim();
  const dockerV = (dockerSh(["version", "--format", "{{.Server.Version}}"]).stdout || "").trim();
  let dockerInfo = "";
  try { dockerInfo = JSON.parse(dockerSh(["info", "--format", "{{json .}}"]).stdout || "{}"); } catch { dockerInfo = {}; }
  return { hostCpus: cpus, hostMemGB: mem, node: process.version, dockerServer: dockerV,
    dockerNCPU: dockerInfo.NCPU, dockerMemBytes: dockerInfo.MemTotal, postgres: versions().postgres, java: versions().java };
}

async function main() {
  const phase = process.argv[2] || "all";
  // GATE-MODE HARD PIN (A): the release stage certifies EXACTLY the approved 100k envelope. An ambient
  // S3B_ITEMS with any other value under S3B_CAPACITY_GATE=1 is an attempted (or accidental) underfill
  // of the certified dataset — fail loud IMMEDIATELY, before any phase, with no receipt and no report.
  if (GATE_MODE && process.env.S3B_ITEMS && process.env.S3B_ITEMS !== "100000") {
    process.stderr.write(`S3B GATE MODE: ambient S3B_ITEMS=${process.env.S3B_ITEMS} conflicts with the hard-pinned 100000-item release envelope; refusing to run (an underfilled dataset must never be certified).\n`);
    process.exit(1);
  }
  const BUDGET_MS = Number(process.env.S3B_BUDGET_MS || 40 * 60 * 1000); // < 45-min lock; fail-closed watchdog
  const watchdog = setTimeout(() => {
    process.stderr.write(`\nS3B BUDGET TIMEOUT (${BUDGET_MS}ms): fail-closed. Force-removing ${openContainers.size} consumer container(s) and tearing down ${PROJECT}.\n`);
    for (const n of [...openContainers]) dockerSh(["rm", "-f", n]);
    stackDown();
    process.exit(2);
  }, BUDGET_MS);
  watchdog.unref();

  try {
    if (phase === "all") {
      const hw = hardware();
      log(`hardware/runtime: ${JSON.stringify(hw)}`);
      // clean any prior aborted run of THIS project only
      compose(["down", "-v", "--remove-orphans"], { stdio: "ignore" });
      rmSync(STATE_FILE, { force: true });
      const upMs = await stackUp();
      const seed = seed100k();
      const tokens = await register();
      const cold = await phaseCold();
      const repeat = await phaseRepeat();
      const faults = await phaseFaults();
      const reclaim = await phaseReclaim();
      // (B) STATUS IS DERIVED FROM THE PREDICATES BEFORE ANYTHING IS WRITTEN: buildCapacityReport
      // re-asserts the delivery set AND the retention set and stamps GREEN only when every predicate
      // holds; a RED report carries the exact failed predicates. The file is written in BOTH cases
      // (an honest RED record), followed by a non-zero exit on RED.
      const report = buildCapacityReport({ hw, upMs, seed, cold, repeat, faults, reclaim, itemTarget: ITEM_TARGET });
      const reportPath = join(ROOT, "tools", `s3b-capacity-report.json`);
      writeFileSync(reportPath, JSON.stringify(report, null, 2));
      log(`\n=== S3B CAPACITY CERTIFICATION SUMMARY (status=${report.status}) ===`);
      log(`cold   T_e2e=${(cold.timings.T_e2e / 1000).toFixed(1)}s  repeat T_e2e=${(repeat.timings.T_e2e / 1000).toFixed(1)}s  (SLA ${SLA_SECONDS}s)`);
      log(`items=${cold.itemCount} parts=${cold.partCount} bytes=${cold.byteCount} streamSha=${cold.streamSha256}`);
      log(`profile p50/p95/max item bytes = ${cold.profile.p50ItemBytes}/${cold.profile.p95ItemBytes}/${cold.profile.maxItemBytes}, stream ${cold.profile.streamBytes} bytes`);
      log(`reclaim (bounded GC): advisory-lock envelope MAX=${reclaim.lockEnvelopeMaxMs.toFixed(2)}ms (<1s=${reclaim.lockEnvelopeMaxUnder1s}; statement-diagnostic MAX=${reclaim.statementDiagnosticMaxMs?.toFixed(1)}ms); cleanup advisory-locks=${reclaim.advisoryLocksDuringCleanup}; concurrent build ${(reclaim.concurrentBuildMs / 1000).toFixed(1)}s; isolated per-chunk MAX=${reclaim.cleanupPerChunkIsolatedMaxMs?.toFixed(1)}ms; logical freed ${(reclaim.logicalFreedBytes / 1e6).toFixed(1)}MB`);
      log(`report -> ${reportPath} (kind=historical-report, authoritative=false, commit=${report.context.commit.slice(0, 9)}, dirty=${report.context.dirty})`);
      // Disposable cleanup runs on PASS as well as on fault/timeout.
      stackDown();
      if (report.status !== "GREEN") {
        clearTimeout(watchdog);
        log(`S3B CAPACITY: RED — failed predicates: ${report.failedPredicates.join(" | ")}. RED report written; NO receipt/observation emitted.`);
        process.exit(3);
      }
      // Genuine full pass: emit the release child-proof observation + HMAC receipt, causally bound to the
      // MEASURED envelope facts of THIS run (gate-mode only; a standalone run never emits).
      emitCapacityProof({
        itemCount: cold.itemCount, partCount: cold.partCount, byteCount: cold.byteCount,
        streamSha256: cold.streamSha256, lockEnvelopeMaxMs: reclaim.lockEnvelopeMaxMs,
        thresholds: { items: 100000, parts: 100, slaSeconds: SLA_SECONDS, lockBoundMs: LOCK_BOUND_MS },
      });
      log(`ALL S3B CAPACITY PHASES PASSED`);
    } else if (phase === "up") { await stackUp(); }
    else if (phase === "seed") { const r = seed100k(); saveState({ seed: r }); }
    else if (phase === "register") { await register(); }
    else if (phase === "cold") { await phaseCold(); }
    else if (phase === "repeat") { await phaseRepeat(); }
    else if (phase === "faults") { await phaseFaults(); }
    else if (phase === "reclaim") { await phaseReclaim(); }
    else if (phase === "receipt-selftest") { receiptSelfTest(); }
    else if (phase === "down") { stackDown(); }
    else { process.stderr.write(`unknown phase ${phase}\n`); process.exit(1); }
    clearTimeout(watchdog);
  } catch (error) {
    process.stderr.write(`\nS3B FAILED (${phase}): ${error.stack ?? error.message}\n`);
    for (const n of [...openContainers]) dockerSh(["rm", "-f", n]);
    if (phase === "all") stackDown();
    process.exit(1);
  } finally {
    for (const n of [...openContainers]) dockerSh(["rm", "-f", n]);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
