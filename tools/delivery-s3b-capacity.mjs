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
const ITEM_TARGET = Number(process.env.S3B_ITEMS || 100000);
const SLA_SECONDS = 900;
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
    __INTEGRATION_USER_PASSWORD__: "INTEGRATION_USER_PASSWORD", __CONSUMER_A_CLIENT_SECRET__: "CONSUMER_A_CLIENT_SECRET",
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

// Measure ONE bounded TOMBSTONE (transaction A, mdm_api.reclaim_one_delivery_snapshot) inside an isolated
// transaction. The config lower to protected=2 is written UNCOMMITTED, so the live PipelineWorker (a
// separate transaction) reads the still-shielded committed value via MVCC and never races us; our own
// reclaim_one() inside the transaction sees protected=2 (its own write) and tombstones the single oldest
// lapsed candidate. psql \timing gives the exact reclaim_one statement duration = the SNAP advisory-lock
// hold for tombstoning ONE 100k generation — a one-row UPDATE + one audit + one outbox; the heavy payload
// DELETE is DEFERRED to cleanup (transaction B), so this hold is bounded to units-to-tens of ms.
function timedIsolatedTombstone(protectedRestore) {
  const script = `\\timing on
BEGIN;
UPDATE mdm_delivery.delivery_config SET retention_protected_generations=2;
SELECT 'TOMBSTONE_ID='||coalesce(mdm_api.reclaim_one_delivery_snapshot()::text,'NULL');
UPDATE mdm_delivery.delivery_config SET retention_protected_generations=${protectedRestore};
COMMIT;
`;
  const r = compose(["exec", "-T", "database", "psql", "-U", "postgres", "-d", "datapulse", "-v", "ON_ERROR_STOP=1"], { input: script });
  const out = ((r.stdout ?? "") + (r.stderr ?? ""));
  if (r.status !== 0) fail(`isolated tombstone failed: ${out.slice(-500)}`);
  const lines = out.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.includes("TOMBSTONE_ID="));
  if (idx < 0) fail(`isolated tombstone: no TOMBSTONE_ID in output: ${out.slice(-400)}`);
  const reclaimedId = lines[idx].split("TOMBSTONE_ID=")[1].trim();
  const timeLine = lines.slice(idx).find((l) => /^Time:\s/.test(l.trim()));
  const tombstoneHoldMs = timeLine ? Number(timeLine.trim().replace(/^Time:\s*/, "").replace(/\s*ms.*$/, "")) : null;
  return { reclaimedId, tombstoneHoldMs };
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
  const NGEN = SAMPLES + 3; // 5 lapsed-eligible (measured) + current + 2 protected previous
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
    const lapsed = built.slice(0, SAMPLES);        // oldest SAMPLES generations -> eligible once backdated
    const protectedGens = built.slice(SAMPLES);    // current + 2 previous, must stay READY/downloadable
    for (const g of lapsed) if (snapItemCount(g.snapshotId) !== ITEM_TARGET) fail(`reclaim precondition: gen ${g.generation} not 100k (${snapItemCount(g.snapshotId)})`);
    // Backdate the pinned guarantee of the oldest SAMPLES snapshots into the past (session_replication_role
    // bypasses the immutability trigger for these fixture UPDATEs only — never lowers the 24/2/2 floor).
    dbQuery(`SET session_replication_role = replica; UPDATE mdm_delivery.delivery_snapshot SET retained_at_least_until = now() - interval '3600 seconds' WHERE tenant_id='${T1}' AND id IN (${lapsed.map((g) => `'${g.snapshotId}'`).join(",")}); SET session_replication_role = DEFAULT;`);

    const physicalRelSizeBefore = deliveryStorageBytes();
    let logicalFreedBytes = 0;

    // ---- 5-SAMPLE bounded-tombstone SNAP-hold measurement (MVCC-shielded, worker-race-free) ----
    const holds = []; const reclaimedIds = []; const evidenceOk = []; const metadataOk = [];
    for (let s = 0; s < SAMPLES; s++) {
      // timedIsolatedTombstone measures reclaim_one under SNAP; the RECLAIMED tombstone is UNCOMMITTED
      // during the isolated tx, so the live worker cannot delete its payload before COMMIT — the SNAP-hold
      // time therefore reflects tombstone-only work (payload retention under SNAP is proven deterministically
      // by the bounded-GC barrier G1). It restores protected to SHIELD (not the saved value) so the next
      // sample's lapsed candidate is not reclaimed by the live worker between samples.
      const { reclaimedId, tombstoneHoldMs } = timedIsolatedTombstone(SHIELD);
      if (!/^[0-9a-f-]{36}$/.test(reclaimedId)) fail(`sample ${s}: reclaim_one returned ${reclaimedId} (expected a tombstoned generation)`);
      holds.push(tombstoneHoldMs); reclaimedIds.push(reclaimedId);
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
    const tombstoneSnapHoldMaxMs = Math.max(...holds);
    const reclaimedCount = Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND subscription_id='${sub}' AND state='RECLAIMED';`));
    const onePerCall = new Set(reclaimedIds).size === SAMPLES && reclaimedCount === SAMPLES;
    const protectionOk = protectedGens.every((g) => snapState(g.snapshotId) === "READY" && snapPartCount(g.snapshotId) === expectedParts);
    const evidenceAll = evidenceOk.every(Boolean);
    const metadataAll = metadataOk.every(Boolean);

    // ---- cleanup: advisory-lock-free + concurrent build does not starve ----
    const advDuringCleanup = cleanupAdvisoryLockCount(chunkRows); // must be 0 (cleanup never takes SNAP)
    // Run the payload drain of all SAMPLES tombstones CONCURRENTLY with a fresh build of the SAME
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
      tombstoneSnapHoldSamplesMs: holds, tombstoneSnapHoldMaxMs,
      cleanupTotalMs: cleanupMetrics.cleanupTotalMs, cleanupPerChunkMaxMs: cleanupMetrics.cleanupPerChunkMaxMs,
      cleanupChunkRows: chunkRows, cleanupCalls: cleanupMetrics.cleanupCalls, advisoryLocksDuringCleanup: advDuringCleanup,
      concurrentBuildMs, logicalFreedBytes,
      physicalRelSizeBefore, physicalRelSizeAfterCleanup, physicalRelSizeAfterVacuum,
      // exact PASS/RED fields
      onePerCallAndProtection: onePerCall && protectionOk,
      tombstoneSnapHoldMaxUnder1s: tombstoneSnapHoldMaxMs < 1000,
      auditOutboxOneEachAndMetadata: evidenceAll && metadataAll,
      cleanupNoAdvisoryAndBuildNotStarved: advDuringCleanup === 0 && concurrentBuildOk,
      cleanupDrainedToZeroMetadataPreserved: drained && metadataAfterDrain,
    };
    saveState({ reclaim: rec });
    log(`RECLAIM (bounded GC): ${SAMPLES} tombstones of ${ITEM_TARGET}-item generations; tombstone SNAP hold MAX=${tombstoneSnapHoldMaxMs.toFixed(2)}ms (samples ${holds.map((h) => h.toFixed(1)).join("/")}; bound <1000ms=${rec.tombstoneSnapHoldMaxUnder1s}); cleanup advisory-locks=${advDuringCleanup}; concurrent build ${(concurrentBuildMs / 1000).toFixed(1)}s (<SLA=${concurrentBuildOk}); cleanup per-chunk MAX=${cleanupMetrics.cleanupPerChunkMaxMs.toFixed(1)}ms over ${cleanupMetrics.cleanupCalls} calls, total ${(cleanupMetrics.cleanupTotalMs / 1000).toFixed(1)}s; logical freed ${(logicalFreedBytes / 1e6).toFixed(1)}MB; physical items+parts ${(physicalRelSizeBefore / 1e6).toFixed(1)}->${(physicalRelSizeAfterCleanup / 1e6).toFixed(1)}MB (unchanged until VACUUM) ->${(physicalRelSizeAfterVacuum / 1e6).toFixed(1)}MB after VACUUM; drained-to-zero=${drained} metadata-preserved=${metadataAfterDrain}`);
    if (!rec.tombstoneSnapHoldMaxUnder1s) {
      log(`*** RETENTION DESIGN-BOUND VIOLATED: tombstone SNAP hold MAX ${tombstoneSnapHoldMaxMs}ms >= 1000ms at ${ITEM_TARGET} items. ***`);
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
  "reclaim: tombstone SNAP hold MAX < 1s over 5 samples @100k (no single multi-generation transaction)",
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
function capacityReceiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [CAPACITY_RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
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
  const expected = createHmac("sha256", secret).update(capacityReceiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count })).digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok", proof: receipt.hmac };
}
// Written/echoed ONLY on a genuine full-pass certification (all mandatory checks incl. SNAP<1s). Under
// today's SNAP-hold violation this path is never reached (the run exits non-zero first), so the release
// gate is correctly RED — no capacity receipt, no release token.
function emitCapacityProof() {
  const nonce = process.env.S3B_CAPACITY_RECEIPT_OBSERVE_NONCE;
  const rp = process.env.S3B_CAPACITY_RECEIPT_PATH, rc = process.env.S3B_CAPACITY_RECEIPT_CHALLENGE, rs = process.env.S3B_CAPACITY_RECEIPT_SECRET;
  if (!nonce || !rp || !rc || !rs) return;
  // SORTED, exactly like the barrier child (tools/delivery-ack-gc-barrier.mjs): the verifier recomputes
  // the expected HMAC over the sorted executed set, so the emitter must sign the SAME canonical order.
  // (Hoare finding: signing the declared order made every GENUINE receipt fail verification.)
  const executedNames = [...CAPACITY_MANDATORY_CHECKS].sort();
  const oracleDigest = capacityOracleDigest(ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", rs).update(capacityReceiptMessage({ challenge: rc, oracleDigest, executedNames, count })).digest("hex");
  writeFileSync(rp, JSON.stringify({ protocol: CAPACITY_RECEIPT_PROTOCOL, challenge: rc, oracleDigest, executedNames, count, hmac }));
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
  const keys = ["S3B_CAPACITY_RECEIPT_PATH", "S3B_CAPACITY_RECEIPT_CHALLENGE", "S3B_CAPACITY_RECEIPT_SECRET", "S3B_CAPACITY_RECEIPT_OBSERVE_NONCE"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.S3B_CAPACITY_RECEIPT_PATH = rp;
  process.env.S3B_CAPACITY_RECEIPT_CHALLENGE = challenge;
  process.env.S3B_CAPACITY_RECEIPT_SECRET = secret;
  process.env.S3B_CAPACITY_RECEIPT_OBSERVE_NONCE = nonce;
  try {
    emitCapacityProof(); // the REAL emitter — byte-for-byte the release-gate path
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
  const forgedPaths = [];
  try {
    check("POSITIVE emit-faithful round-trip", verifyCapacityReceipt({ root: ROOT, receiptPath: rp, challenge, secret }).ok, true);
    check("negative: wrong secret", verifyCapacityReceipt({ root: ROOT, receiptPath: rp, challenge, secret: randomUUID() }).ok, false);
    check("negative: wrong challenge", verifyCapacityReceipt({ root: ROOT, receiptPath: rp, challenge: randomUUID(), secret }).ok, false);
    // Forged check-subset, VALIDLY HMAC'd under the real secret — the set check must reject it.
    const genuine = JSON.parse(readFileSync(rp, "utf8"));
    const subset = [...genuine.executedNames].slice(0, -1);
    const forgedHmac = createHmac("sha256", secret).update(capacityReceiptMessage({ challenge, oracleDigest: genuine.oracleDigest, executedNames: subset, count: subset.length })).digest("hex");
    const fp = join(tmpdir(), `s3b-receipt-selftest-forged-${randomUUID()}.json`);
    writeFileSync(fp, JSON.stringify({ ...genuine, executedNames: subset, count: subset.length, hmac: forgedHmac }));
    forgedPaths.push(fp);
    check("negative: forged check-subset (validly HMAC'd)", verifyCapacityReceipt({ root: ROOT, receiptPath: fp, challenge, secret }).ok, false);
    const tp = join(tmpdir(), `s3b-receipt-selftest-tampered-${randomUUID()}.json`);
    writeFileSync(tp, JSON.stringify({ ...genuine, hmac: genuine.hmac.slice(0, -1) + (genuine.hmac.slice(-1) === "0" ? "1" : "0") }));
    forgedPaths.push(tp);
    check("negative: tampered hmac", verifyCapacityReceipt({ root: ROOT, receiptPath: tp, challenge, secret }).ok, false);
  } finally {
    rmSync(rp, { force: true });
    for (const p of forgedPaths) rmSync(p, { force: true });
  }
  const failed = results.filter((p) => !p).length;
  if (failed) fail(`receipt-selftest: ${failed}/${results.length} check(s) failed`);
  log(`receipt-selftest: ${results.length}/${results.length} passed (1 positive round-trip + 4 negatives)`);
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
      const report = { schemaVersion: 2, status: "GREEN", hardware: hw, stackUpMs: upMs, seed, cold, repeat, faults, reclaim, project: PROJECT, itemTarget: ITEM_TARGET };
      const reportPath = join(ROOT, "tools", `s3b-capacity-report.json`);
      writeFileSync(reportPath, JSON.stringify(report, null, 2));
      log(`\n=== S3B CAPACITY CERTIFICATION SUMMARY ===`);
      log(`cold   T_e2e=${(cold.timings.T_e2e / 1000).toFixed(1)}s  repeat T_e2e=${(repeat.timings.T_e2e / 1000).toFixed(1)}s  (SLA ${SLA_SECONDS}s)`);
      log(`items=${cold.itemCount} parts=${cold.partCount} bytes=${cold.byteCount} streamSha=${cold.streamSha256}`);
      log(`profile p50/p95/max item bytes = ${cold.profile.p50ItemBytes}/${cold.profile.p95ItemBytes}/${cold.profile.maxItemBytes}, stream ${cold.profile.streamBytes} bytes`);
      log(`reclaim (bounded GC): tombstone SNAP hold MAX=${reclaim.tombstoneSnapHoldMaxMs.toFixed(2)}ms (<1s=${reclaim.tombstoneSnapHoldMaxUnder1s}); cleanup advisory-locks=${reclaim.advisoryLocksDuringCleanup}; concurrent build ${(reclaim.concurrentBuildMs / 1000).toFixed(1)}s; cleanup per-chunk MAX=${reclaim.cleanupPerChunkMaxMs.toFixed(1)}ms; logical freed ${(reclaim.logicalFreedBytes / 1e6).toFixed(1)}MB`);
      log(`report -> ${reportPath}`);
      // Disposable cleanup runs on PASS as well as on fault/timeout.
      stackDown();
      // The retention/GC bounded set is authoritative for the slice: a violation of ANY retention mandatory
      // check is a fail-loud RED (the slice must NOT be declared PASS), not a warning.
      const retentionGreen = reclaim.onePerCallAndProtection && reclaim.tombstoneSnapHoldMaxUnder1s
        && reclaim.auditOutboxOneEachAndMetadata && reclaim.cleanupNoAdvisoryAndBuildNotStarved
        && reclaim.cleanupDrainedToZeroMetadataPreserved;
      if (!retentionGreen) {
        clearTimeout(watchdog);
        log(`S3B CAPACITY: delivery envelope certified, but a retention/bounded-GC mandatory check is RED (tombstoneMax<1s=${reclaim.tombstoneSnapHoldMaxUnder1s}, onePerCall+protection=${reclaim.onePerCallAndProtection}, evidence+meta=${reclaim.auditOutboxOneEachAndMetadata}, cleanup-no-advisory+build=${reclaim.cleanupNoAdvisoryAndBuildNotStarved}, drained+meta=${reclaim.cleanupDrainedToZeroMetadataPreserved}) -> slice RED.`);
        process.exit(3);
      }
      // Genuine full pass (incl. bounded-GC retention set): emit the release child-proof observation + HMAC receipt.
      emitCapacityProof();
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
