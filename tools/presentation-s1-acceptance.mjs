// presentation-s1-acceptance.mjs
//
// Live acceptance for P2-I3-CLOSEOUT S1 (published model presentation contract). It builds a
// throwaway postgres from the REAL migrations (V0001..V0037), provisions the app_runtime login
// role, and drives the domain-label publication invariant end-to-end through the actual
// mdm_api.publish_model_version function -- no structural/grep shortcuts.
//
// Proven live:
//   N5  a conflicting domainLabel for an already-published domain is rejected (23514) with NO
//       side effect: no new model_version 'published' row, no model.published audit_event, no
//       model.published.v1 outbox_event for the rejected model.
//   N5c TOCTOU-free under REAL concurrency: two concurrent first-publishers into an empty domain
//       with different labels serialize on the per-(tenant,'domain') advisory lock; the follower
//       BLOCKS until the leader commits, then is rejected -- both can never slip through.
//   N7  cross-tenant isolation: another tenant publishing the same domain with a DIFFERENT label
//       succeeds and does not affect, or become visible to, the first tenant.
//   consistency: a second model in the same domain with the SAME normalized label publishes fine.
//
// Usage: node tools/presentation-s1-acceptance.mjs

import { createHash, createHmac, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import {
  startDatabase, stopDatabase, setRolePasswords, roleUrl,
  psql, psqlValue, sha256Hex, parseError, PsqlSession, observeBlocked, lastLine,
} from "./probe-concurrency.mjs";

const uuid = () => randomUUID();
const RUNTIME_PW = "runtime_" + randomUUID().replaceAll("-", "");
let CONTAINER;

const results = [];
function record(name, passed, detail) {
  results.push({ name, passed });
  process.stdout.write(`[${passed ? "PASS" : "FAIL"}] ${name}${detail ? " -- " + detail : ""}\n`);
}

// =====================================================================
// P2-I4 promotion: child-proof completion receipt + primary-observation line (the exact
// tools/delivery-v0034-upgrade.mjs discipline), so this probe can be a MANDATORY full-gate
// stage whose acceptance is anchored on the runner OBSERVING a real spawn, not on a receipt
// that a parent holding the same inputs could compute without running anything.
// =====================================================================
const PRES_ACCEPT_PROTOCOL = "datapulse-presentation-s1-acceptance/1";
const PRES_ACCEPT_ROOT = resolvePath(import.meta.dirname, "..");

// sha256 over the exact bytes of the migrations whose live behaviour this probe certifies.
export function presentationS1AcceptanceOracleDigest(root) {
  const dir = join(root, "database", "migrations");
  const files = readdirSync(dir).filter((f) => /^V00(37|38)__.*\.sql$/u.test(f)).sort();
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(join(dir, f)));
  return h.digest("hex");
}

const PRES_ACCEPT_MANDATORY_CHECKS = [
  "consistency: two models in one domain with the same domainLabel both publish",
  "N5: conflicting domainLabel is rejected before side effects (23514, 0 published/audit/outbox)",
  "N5c: concurrent first-publishers serialize on the domain lock; the loser is rejected (23514)",
  "N7: another tenant may use a different domainLabel for the same domain, isolated from tenant A",
  "search: declared attributes are searchable, undeclared payload fields are NOT (allowlist)",
  "V0038: publish with an undeclared approval policy is rejected (22023, fail-closed)",
  "database/verify-invariants.sql passes on the full chain V0001..V0038",
];

function presAcceptReceiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [PRES_ACCEPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
}

export function verifyPresentationS1AcceptanceReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — the acceptance probe did not run to completion` }; }
  if (receipt.protocol !== PRES_ACCEPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = presentationS1AcceptanceOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt migration-oracle digest does not match the on-disk V0037/V0038" };
  const executed = Array.isArray(receipt.executedNames) ? [...receipt.executedNames].sort() : [];
  const mandatory = [...PRES_ACCEPT_MANDATORY_CHECKS].sort();
  if (executed.length !== mandatory.length || executed.some((n, i) => n !== mandatory[i])) {
    return { ok: false, reason: "receipt executed-check set is not exactly the mandatory set" };
  }
  if (receipt.count !== executed.length) return { ok: false, reason: "receipt count does not match its executed set" };
  const expected = createHmac("sha256", secret)
    .update(presAcceptReceiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count }))
    .digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok", proof: receipt.hmac };
}

const PRES_ACCEPT_OBSERVE_MARK = "[presentation-s1-acceptance-observed]";
function emitPresAcceptObservation(checks) {
  const nonce = process.env.PRESENTATION_S1_ACCEPTANCE_RECEIPT_OBSERVE_NONCE;
  if (!nonce) return;
  const resultsDigest = createHash("sha256").update(Buffer.from(checks.map((c) => `${c.name}=${c.passed}`).join("|"), "utf8")).digest("hex");
  process.stdout.write(`${PRES_ACCEPT_OBSERVE_MARK} ${PRES_ACCEPT_PROTOCOL} ${nonce} ${resultsDigest}\n`);
}

function writePresAcceptReceipt(checks) {
  const passedNames = new Set(checks.filter((c) => c.passed).map((c) => c.name));
  const executedNames = [...PRES_ACCEPT_MANDATORY_CHECKS].filter((n) => passedNames.has(n)).sort();
  const allPassed = checks.every((c) => c.passed) && executedNames.length === PRES_ACCEPT_MANDATORY_CHECKS.length;
  const rp = process.env.PRESENTATION_S1_ACCEPTANCE_RECEIPT_PATH;
  const rc = process.env.PRESENTATION_S1_ACCEPTANCE_RECEIPT_CHALLENGE;
  const rs = process.env.PRESENTATION_S1_ACCEPTANCE_RECEIPT_SECRET;
  if (!allPassed || !rp || !rc || !rs) return null;
  const oracleDigest = presentationS1AcceptanceOracleDigest(PRES_ACCEPT_ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", rs)
    .update(presAcceptReceiptMessage({ challenge: rc, oracleDigest, executedNames, count })).digest("hex");
  writeFileSync(rp, JSON.stringify({ protocol: PRES_ACCEPT_PROTOCOL, challenge: rc, oracleDigest, executedNames, count, hmac }));
  return rp;
}

// A minimal but real published-model definition carrying presentation.domainLabel.
function modelDef(domain, entityType, domainLabel) {
  return JSON.stringify({
    apiVersion: "datapulse.io/v1",
    domain,
    entityType,
    version: 1,
    attributes: [{ name: "legalName", type: "string", required: true, classification: "internal", searchable: true }],
    presentation: {
      domainLabel,
      singularLabel: "X",
      pluralLabel: "Xs",
      titleAttribute: "legalName",
      listAttributes: ["legalName"],
    },
  });
}
const jb = (json) => `$j$${json}$j$::jsonb`;
function withIdentity(tenant, actor, sql) {
  return `SET datapulse.tenant_id = '${tenant}'; SET datapulse.actor_id = '${actor}'; ${sql}`;
}
function callFnAs(url, tenant, actor, sql) {
  const out = psql(CONTAINER, withIdentity(tenant, actor, sql), { url, tuplesOnly: true });
  const lines = (out.stdout || "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}
function callErrAs(url, tenant, actor, sql) {
  const out = psql(CONTAINER, withIdentity(tenant, actor, sql), { url, onErrorStop: false, tuplesOnly: true, allowFail: true });
  return parseError((out.stdout || "") + (out.stderr || ""));
}
// Create a draft model version and return nothing (id is not needed downstream).
function createModel(url, tenant, actor, modelId, definition) {
  callFnAs(url, tenant, actor,
    `SELECT mdm_api.create_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${modelId}', ${jb(definition)}, '${sha256Hex(definition)}', 'draft ${modelId}')`);
}
function publishModel(url, tenant, actor, modelId, baseVersion) {
  return callFnAs(url, tenant, actor,
    `SELECT mdm_api.publish_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${modelId}', ${baseVersion}, 'publish ${modelId}')`);
}
function publishModelErr(url, tenant, actor, modelId, baseVersion) {
  return callErrAs(url, tenant, actor,
    `SELECT mdm_api.publish_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${modelId}', ${baseVersion}, 'publish ${modelId}')`);
}
const countPublished = (tenant, modelId) =>
  psqlValue(CONTAINER, `SELECT count(*) FROM mdm_control.model_version WHERE tenant_id='${tenant}' AND model_id='${modelId}' AND status='published'`, { tuplesOnly: true });
const countPublishAudit = (tenant, modelId) =>
  psqlValue(CONTAINER, `SELECT count(*) FROM mdm_audit.audit_event WHERE tenant_id='${tenant}' AND action='model.published' AND details->>'modelId'='${modelId}'`, { tuplesOnly: true });
const countPublishOutbox = (tenant, modelId) =>
  psqlValue(CONTAINER, `SELECT count(*) FROM mdm_delivery.outbox_event WHERE tenant_id='${tenant}' AND event_type='model.published.v1' AND payload->>'modelId'='${modelId}'`, { tuplesOnly: true });

async function main() {
  process.stdout.write("[presentation-s1] building throwaway database from migrations (V0001..V0037)...\n");
  CONTAINER = startDatabase();
  process.stdout.write(`[presentation-s1] database ready: ${CONTAINER}\n`);
  setRolePasswords(CONTAINER, { app_runtime: RUNTIME_PW });
  const runtime = roleUrl("app_runtime", RUNTIME_PW);

  const tenantA = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
  const tenantB = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
  const actor = "model-designer";

  // ---- consistency: same domain, same label across two models publishes cleanly ----
  createModel(runtime, tenantA, actor, "supplier", modelDef("procurement", "supplier", "Закупки"));
  const pub1 = publishModel(runtime, tenantA, actor, "supplier", 1);
  createModel(runtime, tenantA, actor, "supplier-eu", modelDef("procurement", "supplier-eu", "Закупки"));
  const pub2 = publishModel(runtime, tenantA, actor, "supplier-eu", 1);
  record("consistency: two models in one domain with the same domainLabel both publish",
    /^[0-9a-f-]{36}$/.test(pub1) && /^[0-9a-f-]{36}$/.test(pub2),
    `supplier=${pub1} supplier-eu=${pub2}`);

  // ---- N5: conflicting label rejected (23514) with NO side effect ----
  createModel(runtime, tenantA, actor, "supplier-bad", modelDef("procurement", "supplier-bad", "Снабжение"));
  const err5 = publishModelErr(runtime, tenantA, actor, "supplier-bad", 1);
  const published = countPublished(tenantA, "supplier-bad");
  const audit = countPublishAudit(tenantA, "supplier-bad");
  const outbox = countPublishOutbox(tenantA, "supplier-bad");
  record("N5: conflicting domainLabel is rejected before side effects (23514, 0 published/audit/outbox)",
    err5 !== null && err5.sqlstate === "23514" && published === "0" && audit === "0" && outbox === "0",
    `sqlstate=${err5 ? err5.sqlstate : "none"} published=${published} audit=${audit} outbox=${outbox}; msg="${err5 ? err5.message : ""}"`);

  // ---- N5c: TOCTOU-free under real concurrency (two first-publishers, empty domain) ----
  createModel(runtime, tenantA, actor, "alpha-model", modelDef("d-concurrent", "alpha-e", "Alpha"));
  createModel(runtime, tenantA, actor, "beta-model", modelDef("d-concurrent", "beta-e", "Beta"));
  const A = new PsqlSession(CONTAINER, runtime, { label: "pub-A" });
  const B = new PsqlSession(CONTAINER, runtime, { label: "pub-B" });
  let concurrencyDetail = "";
  let concurrencyPass = false;
  try {
    const setId = (t, a) => `SET datapulse.tenant_id = '${t}'; SET datapulse.actor_id = '${a}';`;
    await A.runTo(setId(tenantA, actor));
    await B.runTo(setId(tenantA, actor));
    await A.runTo("BEGIN;");
    const segA = await A.runTo(
      `SELECT mdm_api.publish_model_version('${tenantA}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'alpha-model', 1, 'publish alpha');`);
    const uuidA = lastLine(segA);
    if (!/^[0-9a-f-]{36}$/.test(uuidA)) throw new Error(`leader A did not publish: ${JSON.stringify(segA)}`);
    await B.runTo("BEGIN;");
    const pidB = lastLine(await B.runTo("SELECT pg_backend_pid();"));
    const markB = B.fireAndForget(
      `SELECT mdm_api.publish_model_version('${tenantA}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'beta-model', 1, 'publish beta');`);
    const blocked = await observeBlocked(CONTAINER, pidB);
    if (!blocked) throw new Error("follower B never blocked on the domain advisory lock");
    await A.runTo("COMMIT;");
    const segB = await B.awaitMark(markB);
    // PsqlSession merges the child's stdout and stderr pipes without ordering guarantees:
    // under load the stdout sentinel can outrun the stderr ERROR text, leaving segB without
    // the raise. The COMMIT segment then carries the late stderr; and as a deterministic
    // belt, the SAME publish re-driven sequentially must raise the SAME 23514 (the invariant
    // is state-based, so the loser's retry is rejected identically).
    const segCommit = await B.runTo("COMMIT;");
    let errB = parseError(segB) ?? parseError(segCommit);
    if (errB === null) {
      errB = publishModelErr(runtime, tenantA, actor, "beta-model", 1);
    }
    const betaPublished = countPublished(tenantA, "beta-model");
    concurrencyPass = blocked.startsWith("Lock|") && errB !== null && errB.sqlstate === "23514" && betaPublished === "0";
    concurrencyDetail = `leaderA=${uuidA} B-wait=${blocked} B-error=${errB ? errB.sqlstate : "none"} beta-published=${betaPublished}`;
  } finally {
    A.close();
    B.close();
  }
  record("N5c: concurrent first-publishers serialize on the domain lock; the loser is rejected (23514)",
    concurrencyPass, concurrencyDetail);

  // ---- N7: cross-tenant isolation ----
  createModel(runtime, tenantB, actor, "supplier", modelDef("procurement", "supplier", "Снабжение"));
  const pubB = publishModel(runtime, tenantB, actor, "supplier", 1);
  // Tenant A is unchanged and cannot see tenant B (RLS on model_version under the runtime role).
  // Read under tenant A's identity; take the last non-empty line so the SET command tags that
  // precede the tuple output are not mistaken for the value.
  const aLabel = callFnAs(runtime, tenantA, actor,
    `SELECT definition->'presentation'->>'domainLabel' FROM mdm_control.model_version WHERE model_id='supplier' AND status='published' ORDER BY version DESC LIMIT 1`);
  const aSeesB = callFnAs(runtime, tenantA, actor,
    `SELECT count(*) FROM mdm_control.model_version WHERE model_id='supplier' AND definition->'presentation'->>'domainLabel'='Снабжение'`);
  record("N7: another tenant may use a different domainLabel for the same domain, isolated from tenant A",
    /^[0-9a-f-]{36}$/.test(pubB) && aSeesB === "0",
    `tenantB-published=${pubB} tenantA-sees-B-label=${aSeesB} (tenantA current label visible=${aLabel || "?"})`);

  // ---- generic search: the declared-attribute allowlist vs the whole-payload fallback ----
  // Publish a model whose searchable attributes are exactly {legalName, taxId} (title=legalName),
  // then seed golden rows (superuser INSERT, RLS bypassed) whose payloads also carry an UNDECLARED
  // "memo" field. The predicate below is EXACTLY the one JdbcMasterDataReadPort builds for this
  // projection's search attributes -- proving live that a declared field is searchable while an
  // undeclared field is not, and that the legacy whole-payload fallback would have matched it.
  const sdModel = JSON.stringify({
    apiVersion: "datapulse.io/v1", domain: "catalog", entityType: "sd", version: 1,
    attributes: [
      { name: "legalName", type: "string", required: true, classification: "internal", searchable: true },
      { name: "taxId", type: "string", required: true, classification: "confidential", searchable: true },
      { name: "memo", type: "string", required: false, classification: "internal", searchable: false },
    ],
    presentation: { domainLabel: "Каталог", singularLabel: "Запись", pluralLabel: "Записи", titleAttribute: "legalName", listAttributes: ["taxId"] },
  });
  createModel(runtime, tenantA, actor, "sd", sdModel);
  publishModel(runtime, tenantA, actor, "sd", 1);
  // Raw fixture seed (superuser, RLS bypassed). Each golden version also gets an author-set row so
  // the seed satisfies the audit-8 fail-closed invariant (verify-invariants: every golden version has
  // either an author set or a quarantine record) -- the fixture must not fabricate a permissive gap.
  const seedGolden = (payload) => {
    const masterId = uuid();
    const goldenId = uuid();
    psql(CONTAINER, `
      INSERT INTO mdm_data.master_entity(id,tenant_id,entity_type,created_at)
       VALUES ('${masterId}'::uuid,'${tenantA}'::uuid,'sd',now());
      INSERT INTO mdm_data.golden_record_version(id,tenant_id,master_entity_id,version,schema_version,payload,quality_score,status,calculated_at)
       VALUES ('${goldenId}'::uuid,'${tenantA}'::uuid,'${masterId}'::uuid,1,1,${jb(payload)},0.9,'calculated',now());
      INSERT INTO mdm_audit.golden_version_author(tenant_id,golden_record_version_id,author,author_kind)
       VALUES ('${tenantA}'::uuid,'${goldenId}'::uuid,'seed-ingester','source');`);
  };
  seedGolden(JSON.stringify({ legalName: "Ромашка Лтд", taxId: "7707083893", memo: "zzsecretzz" }));
  seedGolden(JSON.stringify({ legalName: "Лютик", taxId: "5001234567", memo: "public" }));

  const declaredPredicate = "to_tsvector('simple', concat_ws(' ', payload->>'legalName', payload->>'taxId')) @@ plainto_tsquery('simple', $q$__Q__$q$)";
  const wholePayloadPredicate = "to_tsvector('simple', (payload)::text) @@ plainto_tsquery('simple', $q$__Q__$q$)";
  const searchCount = (predicate, term) => psqlValue(CONTAINER,
    `SELECT count(*) FROM mdm_data.golden_record_version WHERE tenant_id='${tenantA}' AND ${predicate.replace("__Q__", term)}`, { tuplesOnly: true });

  const declaredHit = searchCount(declaredPredicate, "Ромашка");
  const declaredUndeclaredMiss = searchCount(declaredPredicate, "zzsecretzz");
  const fallbackHit = searchCount(wholePayloadPredicate, "zzsecretzz");
  record("search: declared attributes are searchable, undeclared payload fields are NOT (allowlist)",
    declaredHit === "1" && declaredUndeclaredMiss === "0" && fallbackHit === "1",
    `declared 'Ромашка'=${declaredHit} declared 'zzsecretzz'=${declaredUndeclaredMiss} whole-payload 'zzsecretzz'=${fallbackHit}`);

  // ---- V0038 restored validations: undeclared approval policy is rejected (fail-closed) ----
  const ghostDef = JSON.stringify({
    apiVersion: "datapulse.io/v1", domain: "ghostdom", entityType: "ghost-e", version: 1,
    attributes: [{ name: "legalName", type: "string", required: true, classification: "internal", searchable: true }],
    approvalPolicies: { declaredPolicy: { requiredRoles: ["data_steward"], minApprovals: 1 } },
    lifecycle: {
      initialState: "draft", states: ["draft", "published"],
      transitions: [{ event: "publish", from: "draft", to: "published", guards: ["reasonRequired"], approvalPolicy: "ghostPolicy" }],
    },
  });
  createModel(runtime, tenantA, actor, "ghost-policy-model", ghostDef);
  const ghostErr = publishModelErr(runtime, tenantA, actor, "ghost-policy-model", 1);
  const ghostPublished = countPublished(tenantA, "ghost-policy-model");
  record("V0038: publish with an undeclared approval policy is rejected (22023, fail-closed)",
    ghostErr !== null && ghostErr.sqlstate === "22023" && /undeclared approval policy/.test(ghostErr.message) && ghostPublished === "0",
    `sqlstate=${ghostErr ? ghostErr.sqlstate : "none"} published=${ghostPublished}`);

  // ---- the full-gate database oracle on the complete chain V0001..V0038 ----
  const { spawnSync } = await import("node:child_process");
  const { join, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = resolve(fileURLToPath(import.meta.url), "..", "..");
  const dockerEnv = { ...process.env, MSYS_NO_PATHCONV: "1" };
  spawnSync("docker", ["cp", join(root, "database", "verify-invariants.sql"), `${CONTAINER}:/tmp/verify.sql`], { env: dockerEnv });
  const verify = spawnSync("docker", ["exec", CONTAINER, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/verify.sql"], { encoding: "utf8", env: dockerEnv });
  record("database/verify-invariants.sql passes on the full chain V0001..V0038",
    verify.status === 0, verify.status === 0 ? "exit 0" : `exit ${verify.status}: ${(verify.stderr || verify.stdout || "").slice(0, 300)}`);

  const passed = results.filter((r) => r.passed).length;
  emitPresAcceptObservation(results);
  writePresAcceptReceipt(results);
  process.stdout.write(`\nPRESENTATION-S1: ${passed}/${results.length} ${passed === results.length ? "PASS" : "FAIL"}\n`);
  if (passed !== results.length) process.exitCode = 1;
}

// Import guard: the full-gate runner imports the receipt verifier from this module; only a
// direct spawn runs the probe.
const { pathToFileURL } = await import("node:url");
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`\nPRESENTATION-S1 FAILED: ${error.stack || error.message}\n`);
    process.exitCode = 1;
  } finally {
    stopDatabase(CONTAINER);
  }
}
