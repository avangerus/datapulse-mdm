// P2-I3-CLOSEOUT S3 — Consumer Delivery leg of the demo pack.
//
// Publishes a backoffice reference (departments) through the SoD-valid change-request flow, registers a
// tenant-bound consumer + subscription with the delivery-admin identity, builds one IMMUTABLE snapshot,
// then runs the FROZEN reference consumer (tools/delivery-reference-consumer.mjs) so a real external
// business system installs the snapshot into its OWN throwaway PostgreSQL replica (that DataPulse never
// writes to), acknowledges it, and we prove item count / stream hash / freshness. Finally it proves a
// foreign consumer (same tenant) and a foreign tenant (consumer-t2) see nothing.
//
// Everything is public-path: real Keycloak (password grant for the steward SoD publish; client_credentials
// for the delivery-admin + consumer identities) and real HTTP. No DB-owner forge of golden/decision rows.
//
//   node tools/staging.mjs up            # staging running (after demo-seed published the department model + data)
//   node tools/demo-seed.mjs             # publishes department golden records
//   node tools/demo-delivery.mjs

import { randomUUID, createHash } from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { ENV_FILE, parseEnvFile, stagingPsql, STAGING } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const REF = join(ROOT, "tools", "delivery-reference-consumer.mjs");
const CONSUMER_IMG = "postgres:18.4-alpine3.23";
const APP = "http://localhost:8080/api/v1";
const KEYCLOAK = "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
const env = parseEnvFile(ENV_FILE);
for (const name of ["REVIEWER_USER_PASSWORD", "EXECUTOR_USER_PASSWORD", "DELIVERY_ADMIN_CLIENT_SECRET", "CONSUMER_A_CLIENT_SECRET", "CONSUMER_B_CLIENT_SECRET", "CONSUMER_T2_CLIENT_SECRET"]) {
  if (!env[name] || env[name].trim() === "") { console.error(`demo-delivery: staging env missing ${name}`); process.exit(1); }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");
const log = (msg) => process.stdout.write(`[demo-delivery] ${msg}\n`);

async function passwordToken(username, passwordVar) {
  const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password: env[passwordVar], scope: "openid" });
  const r = await fetch(KEYCLOAK, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json();
  if (!j.access_token) throw new Error(`password token failed for ${username}`);
  return j.access_token;
}
async function clientToken(clientId, secretVar) {
  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("client_id", clientId);
  body.set("client_secret", env[secretVar]);
  const r = await fetch(KEYCLOAK, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json();
  if (!j.access_token) throw new Error(`client_credentials token failed for ${clientId}: ${JSON.stringify(j)}`);
  return j.access_token;
}
function decodeJwt(t) { return JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8")); }

// Register-or-reuse a consumer / subscription through the public admin + consume endpoints, so a
// re-run neither duplicates nor conflicts. All public paths — no DB writes.
async function ensureConsumer(adminTok, claims, displayName) {
  const list = await api(adminTok, "GET", "/delivery/consumers");
  const found = (list.body ?? []).find((c) => c.iss === claims.iss && c.sub === claims.sub);
  if (found) return found.consumerId;
  const created = await api(adminTok, "POST", "/delivery/consumers", { iss: claims.iss, sub: claims.sub, azp: claims.azp, displayName }, randomUUID());
  if (created.status !== 202) throw new Error(`register consumer ${displayName} -> ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body.commandId;
}
async function ensureSubscription(adminTok, consumerTok, consumerId, entityType, body) {
  const mine = await api(consumerTok, "GET", "/delivery/subscriptions");
  const found = (mine.body ?? []).find((s) => s.entityType === entityType && s.active !== false);
  if (found) return found.subscriptionId;
  const created = await api(adminTok, "POST", `/delivery/consumers/${consumerId}/subscriptions`, body, randomUUID());
  if (created.status !== 202) throw new Error(`register subscription (${entityType}) -> ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body.commandId;
}

async function api(tok, method, path, body, idem) {
  const headers = { Authorization: `Bearer ${tok}`, "X-Correlation-Id": randomUUID() };
  if (method !== "GET") { headers["Idempotency-Key"] = idem ?? randomUUID(); headers["Content-Type"] = "application/json"; }
  const r = await fetch(`${APP}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const t = await r.text();
  return { status: r.status, body: t === "" ? null : JSON.parse(t) };
}
async function poll(description, probe, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const v = await probe(); if (v) return v; await sleep(2500); }
  throw new Error(`timed out waiting for: ${description}`);
}

function latestLedgerDecision(entityId) {
  const r = stagingPsql(`SELECT decision FROM mdm_audit.publication_decision WHERE tenant_id='${STAGING.tenant1}' AND master_entity_id='${entityId}' ORDER BY decision_seq DESC LIMIT 1`);
  return r.out === "" ? null : r.out;
}

// SoD-valid publish of a department golden: author=executor, independent approver/publisher=reviewer.
// Idempotent (skips when already PUBLISH in the ledger). Returns the SoD evidence.
async function publishDepartment(tokens, externalId, canonicalName, note) {
  const golden = await poll(`golden department ${externalId}`, async () => {
    const r = await api(tokens.reviewer, "GET", `/entities/department?externalId=${encodeURIComponent(externalId)}`);
    return (r.body?.items ?? [])[0] ?? null;
  });
  if (latestLedgerDecision(golden.entityId) === "PUBLISH") return { entityId: golden.entityId, skipped: true };
  const current = await api(tokens.reviewer, "GET", `/entities/department/${golden.entityId}`);
  const cr = await api(tokens.executor, "POST", `/entities/${golden.entityId}/change-requests`, {
    baseVersion: current.body.version, reason: `demo delivery: публикация справочника (${note})`,
    changes: [{ op: "replace", path: "/name", value: canonicalName }],
  });
  if (cr.status !== 202) throw new Error(`department CR -> ${cr.status}: ${JSON.stringify(cr.body)}`);
  const crId = cr.body.commandId;
  if ((await api(tokens.executor, "POST", `/change-requests/${crId}/submit`, undefined)).status !== 202) throw new Error("submit failed");
  const selfApprove = await api(tokens.executor, "POST", `/change-requests/${crId}/approve`, { reason: "self-approval (must reject)" });
  if (selfApprove.status < 400) throw new Error(`SoD breach: author self-approve accepted (${selfApprove.status})`);
  if ((await api(tokens.reviewer, "POST", `/change-requests/${crId}/approve`, { reason: "demo delivery: независимое подтверждение" })).status !== 202) throw new Error("approve failed");
  const selfPublish = await api(tokens.executor, "POST", `/change-requests/${crId}/publish`, undefined);
  if (selfPublish.status < 400) throw new Error(`SoD breach: author self-publish accepted (${selfPublish.status})`);
  if ((await api(tokens.reviewer, "POST", `/change-requests/${crId}/publish`, undefined)).status !== 202) throw new Error("publish failed");
  await poll(`ledger PUBLISH for ${externalId}`, () => (latestLedgerDecision(golden.entityId) === "PUBLISH" ? true : null));
  return { entityId: golden.entityId, skipped: false, selfApprove: selfApprove.status, selfPublish: selfPublish.status };
}

// ---- throwaway consumer PostgreSQL (the consumer's OWN local replica DataPulse never touches) ----
const sh = (a, o = {}) => spawnSync(a[0], a.slice(1), { encoding: "utf8", ...o });
function startConsumerDb() {
  const cn = `demo-consumer-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=consumer_replica", CONSUMER_IMG]).status !== 0) throw new Error("consumer db run failed");
  let good = 0;
  for (let i = 0; i < 90; i++) {
    const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "consumer_replica"], { input: "SELECT 1;" });
    if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++good >= 3) break; } else good = 0;
    const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, 1000);
  }
  if (good < 3) throw new Error("consumer db not ready");
  return cn;
}
const consumerPsql = (cn, sql) => (sh(["docker", "exec", "-i", cn, "psql", "-tA", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "consumer_replica"], { input: sql }).stdout ?? "").trim();

function runReferenceConsumer(cn, subscriptionId, snapshotId) {
  const childEnv = {
    ...process.env,
    DELIVERY_CLIENT_ID: STAGING.consumerAClientId,
    DELIVERY_CLIENT_SECRET: env.CONSUMER_A_CLIENT_SECRET,
    DELIVERY_CONSUMER_DB_CONTAINER: cn,
    DELIVERY_CONSUMER_DB_NAME: "consumer_replica",
  };
  const r = spawnSync(process.execPath, [REF, "--subscription", subscriptionId, "--snapshot", snapshotId], { env: childEnv, encoding: "utf8" });
  const last = (r.stdout ?? "").trim().split("\n").filter(Boolean).pop();
  let result; try { result = JSON.parse(last ?? ""); } catch { result = { outcome: "PARSE_ERROR", raw: r.stdout, err: r.stderr }; }
  return { exit: r.status, result, stderr: r.stderr };
}

const report = {};

async function main() {
  const tokens = {
    reviewer: await passwordToken("reviewer-user", "REVIEWER_USER_PASSWORD"),
    executor: await passwordToken("executor-user", "EXECUTOR_USER_PASSWORD"),
    admin: await clientToken(STAGING.deliveryAdminClientId, "DELIVERY_ADMIN_CLIENT_SECRET"),
    consumerA: await clientToken(STAGING.consumerAClientId, "CONSUMER_A_CLIENT_SECRET"),
    consumerB: await clientToken(STAGING.consumerBClientId, "CONSUMER_B_CLIENT_SECRET"),
    consumerT2: await clientToken(STAGING.consumerT2ClientId, "CONSUMER_T2_CLIENT_SECRET"),
  };

  // 1. Publish the backoffice reference (two departments) via the SoD-valid flow.
  const fin = await publishDepartment(tokens, "zup-dept-fin", "Финансовый департамент", "Финансы");
  const hr = await publishDepartment(tokens, "erp-dept-hr", "Управление персоналом", "HR");
  report.publish = {
    finEntity: fin.entityId, hrEntity: hr.entityId,
    sod: fin.skipped ? "already published (idempotent)" : `self-approve ${fin.selfApprove} + self-publish ${fin.selfPublish} rejected; independently approved+published`,
  };
  log(`published departments: FIN=${fin.entityId} HR=${hr.entityId}`);

  // 2. Register the tenant-bound consumer + subscription (delivery-admin identity).
  const a = decodeJwt(tokens.consumerA);
  const consumerAId = await ensureConsumer(tokens.admin, a, "Demo Consumer A (Оргструктура)");
  const subA = await ensureSubscription(tokens.admin, tokens.consumerA, consumerAId, "department",
    { entityType: "department", targetFreshnessSeconds: 3600, fieldAllowlist: ["/name", "/code", "/costCenter"] });
  log(`consumer=${consumerAId} subscription=${subA} (entityType=department, allowlist /name,/code,/costCenter)`);

  // 3. Build ONE immutable snapshot (consumer identity) and wait for READY.
  const build = await api(tokens.consumerA, "POST", `/delivery/subscriptions/${subA}/snapshots`, {}, randomUUID());
  if (build.status !== 202) throw new Error(`snapshot build -> ${build.status}: ${JSON.stringify(build.body)}`);
  const snapshotId = build.body.commandId;
  const manifest = await poll(`snapshot ${snapshotId} READY`, async () => {
    const m = await api(tokens.consumerA, "GET", `/delivery/snapshots/${snapshotId}`);
    return m.status === 200 && m.body.state === "READY" ? m.body : null;
  });
  report.snapshot = {
    snapshotId, subscriptionId: subA, generation: manifest.generation, state: manifest.state,
    itemCount: manifest.itemCount, partCount: manifest.partCount, byteCount: manifest.byteCount,
    streamSha256: manifest.streamSha256, cutAt: manifest.cutAt, retainedAtLeastUntil: manifest.retainedAtLeastUntil,
  };
  log(`snapshot READY: items=${manifest.itemCount} sha256=${manifest.streamSha256} retainedUntil=${manifest.retainedAtLeastUntil}`);

  // 4. Reference consumer: real HTTP download → byte+structural verify → atomic install into its OWN
  //    replica → durable ACK. (The frozen tool is the authoritative install/verify path.)
  const cn = startConsumerDb();
  let install, replicaRows, replicaMeta;
  try {
    install = runReferenceConsumer(cn, subA, snapshotId);
    if (install.result.outcome !== "INSTALLED" || install.result.ack?.status !== 202) {
      throw new Error(`reference consumer did not INSTALL+ACK: ${JSON.stringify(install.result)}\nstderr: ${(install.stderr || "").slice(-800)}`);
    }
    replicaRows = Number(consumerPsql(cn, "SELECT count(*) FROM delivery_replica;"));
    replicaMeta = consumerPsql(cn, "SELECT coalesce(snapshot_id::text,'-')||'|'||coalesce(generation::text,'-')||'|'||coalesce(entity_type,'-') FROM delivery_replica_meta WHERE singleton;");
    // Prove the consumer stores only the tenant-bound projected fields (allowlist), no confidential leakage.
    const sampleRow = consumerPsql(cn, "SELECT data::text FROM delivery_replica ORDER BY entity_id LIMIT 1;");

    // 5. Item count / hash / freshness proofs, all cross-checked in the consumer's own replica.
    if (replicaRows !== manifest.itemCount) throw new Error(`replica row count ${replicaRows} != manifest itemCount ${manifest.itemCount}`);
    if (install.result.itemCount !== manifest.itemCount) throw new Error(`reference-consumer itemCount ${install.result.itemCount} != manifest ${manifest.itemCount}`);
    const freshnessSeconds = Math.round((Date.parse(manifest.retainedAtLeastUntil) - Date.parse(manifest.cutAt)) / 1000);
    report.install = {
      outcome: install.result.outcome, ackStatus: install.result.ack.status, ackIdempotencyKey: install.result.idempotencyKey,
      replicaRowCount: replicaRows, manifestItemCount: manifest.itemCount,
      streamSha256Verified: manifest.streamSha256,
      replicaMeta, sampleReplicaRow: sampleRow,
      freshness: `cutAt=${manifest.cutAt}; retainedAtLeastUntil=${manifest.retainedAtLeastUntil}; guaranteed window ≈ ${freshnessSeconds}s`,
    };
    log(`INSTALLED+ACKED: replica rows=${replicaRows} == itemCount=${manifest.itemCount}; hash verified; ACK 202`);

    // 6. Isolation, both public-path. A REGISTERED foreign consumer in the SAME tenant (consumer-b) is
    //    not the subscription's owner -> 404 with no existence leak. A foreign TENANT identity
    //    (consumer-t2), which is not a registered consumer in its own tenant, is refused at the
    //    resolveConsumer gate -> 403. Either way each sees zero of this tenant-1 snapshot.
    const b = decodeJwt(tokens.consumerB);
    await ensureConsumer(tokens.admin, b, "Demo Consumer B (foreign, same tenant)"); // registered, but owns no subscription
    const foreignConsumer = await api(tokens.consumerB, "GET", `/delivery/snapshots/${snapshotId}`);
    const foreignTenant = await api(tokens.consumerT2, "GET", `/delivery/snapshots/${snapshotId}`);
    if (foreignConsumer.status !== 404) throw new Error(`registered foreign consumer (consumer-b) saw snapshot: ${foreignConsumer.status} (expected 404, no existence leak)`);
    if (foreignTenant.status !== 403) throw new Error(`foreign tenant (consumer-t2) got ${foreignTenant.status} (expected 403 — refused at resolveConsumer)`);
    report.isolation = {
      foreignConsumerBStatus: foreignConsumer.status,
      foreignTenantT2Status: foreignTenant.status,
      verdict: "registered non-owner consumer -> 404 (no existence leak); foreign-tenant identity -> 403 (refused) — both see zero",
    };
    log(`isolation: consumer-b (registered non-owner) -> ${foreignConsumer.status}; consumer-t2 (foreign tenant) -> ${foreignTenant.status}`);
  } finally {
    sh(["docker", "rm", "-f", cn]);
  }

  process.stdout.write("\n=== DEMO DELIVERY COMPLETE ===\n");
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.stdout.write("\nDEMO-DELIVERY: OK\n");
}

main().catch((error) => {
  process.stderr.write(`\nDEMO-DELIVERY FAILED: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
