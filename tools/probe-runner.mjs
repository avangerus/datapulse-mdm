// probe-runner.mjs
//
// Single entrypoint for the DataPulse MDM acceptance probes. It spins up its own
// throwaway postgres from the REAL migrations (V0001..V0015), provisions the
// LOGIN roles, seeds fixtures via REAL role connections, drives the four
// concurrent idempotency probes through a live two-backend advisory-lock
// barrier, runs the single-connection SQL probes under the correct role
// connections, and exits NON-ZERO on any failure.
//
// audit-6 (V0015) contract: the mutation functions no longer self-set the
// session GUCs; they call mdm_api.assert_caller_identity(p_tenant_id, p_actor_id)
// which raises 42501 unless the passed identity matches the authenticated
// session GUCs (datapulse.tenant_id / datapulse.actor_id). EVERY psql session
// that calls a mutation therefore establishes the session identity first (via
// callFnAs / the SQL sections). The app_runtime connection is the trust
// boundary; the DB is authoritative for role bindings, not for identity.
//
// It prints the machine-readable line `PROBES-V15: <n>/<n> PASS` only when every
// scenario truly executed and passed. No structural/grep shortcuts: each probe
// reports PASS only after its live scenario ran.
//
// Usage: node tools/probe-runner.mjs

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  startDatabase, stopDatabase, setRolePasswords, roleUrl,
  psql, psqlValue, sha256Hex, parseError, runIdempotencyBarrier,
} from "./probe-concurrency.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const uuid = () => randomUUID();

const RUNTIME_PW = "runtime_" + randomUUID().replaceAll("-", "");
const WORKER_PW = "worker_" + randomUUID().replaceAll("-", "");
const ADMIN_PW = "admin_" + randomUUID().replaceAll("-", "");

const PAYLOAD = '{"legalName":"ACME Corp"}';
const CHECKSUM = sha256Hex(PAYLOAD);

// Minimal published model for the SoD/lifecycle probes: a supplier entity whose
// only transition (draft->published) is guarded by an approval policy requiring
// the data_steward role.
const MODEL_DEF = JSON.stringify({
  entityType: "supplier",
  approvalPolicies: { supplierPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  lifecycle: {
    initialState: "draft",
    states: ["draft", "published"],
    transitions: [{ event: "publish", from: "draft", to: "published", approvalPolicy: "supplierPublication" }],
  },
});
const MODEL_CHECKSUM = sha256Hex(MODEL_DEF);

const results = [];
const evidence = [];
function record(id, name, passed, detail) {
  results.push({ id, name, passed });
  const tag = passed ? "PASS" : "FAIL";
  process.stdout.write(`[probe ${id}] ${tag}: ${name}${detail ? " -- " + detail : ""}\n`);
}
function note(line) { evidence.push(line); process.stdout.write(`    ${line}\n`); }

// dollar-quote a jsonb literal safely for embedding in SQL.
const jb = (json) => `$j$${json}$j$::jsonb`;

let CONTAINER;

// --------------------------------------------------------------------------
// Identity-aware call helpers (audit-6). Each establishes the session GUCs to
// the (tenant, actor) the mutation will assert, then runs the SQL in the SAME
// psql session. url=null runs as the postgres superuser (used only for the two
// base golden functions whose EXECUTE was revoked from every application role).
// --------------------------------------------------------------------------
function withIdentity(tenant, actor, sql) {
  return `SET datapulse.tenant_id = '${tenant}'; SET datapulse.actor_id = '${actor}'; ${sql}`;
}
// Run a mutation and return its scalar result (last non-empty output line).
// Throws (fail-loud) if the call errors.
function callFnAs(url, tenant, actor, sql) {
  const out = psql(CONTAINER, withIdentity(tenant, actor, sql), { url, tuplesOnly: true });
  const lines = (out.stdout || "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}
// Run a mutation expected to FAIL; return { sqlstate, message } or null.
function callErrAs(url, tenant, actor, sql) {
  const out = psql(CONTAINER, withIdentity(tenant, actor, sql), { url, onErrorStop: false, tuplesOnly: true, allowFail: true });
  return parseError((out.stdout || "") + (out.stderr || ""));
}

// Run one section of a section-gated SQL probe file under a role URL.
function runSqlSection(url, section, vars = {}, file = "probes-v14.sql") {
  const args = ["exec", CONTAINER, "psql", url, "-X", "-v", "ON_ERROR_STOP=1", "-v", `section=${section}`];
  for (const [k, v] of Object.entries(vars)) { args.push("-v", `${k}=${v}`); }
  args.push("-f", `/tmp/${file}`);
  const out = spawnSync("docker", args, { encoding: "utf8" });
  return { status: out.status, output: (out.stdout || "") + (out.stderr || "") };
}
function emitNotices(output, re) {
  for (const l of output.split(/\r?\n/)) if (re.test(l)) note(l.replace(/^psql.*?NOTICE:\s*/, "").trim());
}

// Invoke the PROPOSED hook (tools/proposed/pre-tool.mjs) with a synthetic
// PreToolUse payload on stdin, exactly like the real Claude Code hook protocol.
// Returns the parsed permissionDecision/permissionDecisionReason (or nulls if
// the hook printed no JSON, i.e. it did not deny).
function invokeProposedHook(toolName, toolInput) {
  const payload = JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: ROOT });
  const result = spawnSync("node", [join(ROOT, "tools", "proposed", "pre-tool.mjs")], { input: payload, encoding: "utf8" });
  let decision = null;
  let reason = null;
  try {
    const parsed = JSON.parse((result.stdout || "").trim());
    decision = parsed?.hookSpecificOutput?.permissionDecision ?? null;
    reason = parsed?.hookSpecificOutput?.permissionDecisionReason ?? null;
  } catch {
    // empty/non-JSON stdout means the hook did not deny (fell through to allow).
  }
  return { status: result.status, decision, reason, stdout: result.stdout, stderr: result.stderr };
}

// -------- fixture builders (real role connections, identity-aware) --------
function seedSourceRecord(url, tenant, external, actor = "ingest-bot", entityType = "supplier") {
  return callFnAs(url, tenant, actor,
    `SELECT mdm_api.append_source_record('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', '${entityType}', '${external}', '${entityType}', 1, ${jb(PAYLOAD)}, ${jb(PAYLOAD)}, '${CHECKSUM}', 'seed source record')`);
}
function sourceRecordId(tenant, external, entityType = "supplier") {
  return psqlValue(CONTAINER, `SELECT id FROM mdm_data.source_record WHERE tenant_id='${tenant}' AND source_system='crm' AND source_entity_type='${entityType}' AND external_id='${external}'`, { tuplesOnly: true });
}
function seedMembership(url, tenant, srId, actor = "linker-1", entityType = "supplier") {
  return callFnAs(url, tenant, actor,
    `SELECT mdm_api.add_membership('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', '${srId}'::uuid, NULL, 'automatic', NULL, NULL, 'seed membership')`);
}
function masterOfMembership(tenant, membershipId) {
  return psqlValue(CONTAINER, `SELECT master_entity_id FROM mdm_data.entity_membership WHERE tenant_id='${tenant}' AND id='${membershipId}'`, { tuplesOnly: true });
}
// Build a source record + master (single member). Returns { srv, srId, master }.
function freshMaster(url, tenant, actor, external, entityType = "supplier") {
  const srv = seedSourceRecord(url, tenant, external, actor, entityType);
  const srId = sourceRecordId(tenant, external, entityType);
  const membership = seedMembership(url, tenant, srId, actor, entityType);
  const master = masterOfMembership(tenant, membershipId(membership));
  return { srv, srId, master, membership };
}
const membershipId = (m) => m; // add_membership returns the membership uuid directly.

// Build a supplier master with a published model and a draft golden v1 whose
// origin initiator is the ingest actor. Returns { master, golden, srv }.
function seedApprovalFixture(runtime, tenant, external, calcActor) {
  callFnAs(runtime, tenant, "model-designer", `SELECT mdm_api.create_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'supplier', ${jb(MODEL_DEF)}, '${MODEL_CHECKSUM}', 'draft model')`);
  callFnAs(runtime, tenant, "model-designer", `SELECT mdm_api.publish_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'supplier', 1, 'publish model')`);
  const srv = seedSourceRecord(runtime, tenant, external, "ingest-bot");
  const srId = sourceRecordId(tenant, external);
  const membership = seedMembership(runtime, tenant, srId, "linker-1");
  const master = masterOfMembership(tenant, membership);
  const provenance = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: srv, selectionRuleId: "rule-1" }]);
  const golden = callFnAs(runtime, tenant, calcActor,
    `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${calcActor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, 'draft', ${jb(provenance)}, '[]'::jsonb, 'seed golden draft')`);
  return { master, golden, srv };
}

// grant a role via app_admin (identity = 'role-admin').
function grantRole(admin, tenant, subject, role) {
  callFnAs(admin, tenant, "role-admin",
    `SELECT mdm_api.grant_actor_role('${tenant}'::uuid, 'role-admin', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${subject}', '${role}', 'grant ${role}')`);
}

// --------------------------------------------------------------------------
// Hash-parameter matrix: for a function whose hash previously OMITTED a business
// arg, prove (a) two identical calls under one key replay to the SAME id, (b)
// re-calling the same key with only request/correlation ids changed replays to
// the SAME id (they are excluded), and (c) re-calling the same key with ONE
// previously-missing business arg changed collides with 23505 (it now
// participates in the hash). sqlFn(key, req, corr) builds each call.
// --------------------------------------------------------------------------
function matrixCase({ name, url, tenant, actor, changedArg, sqlFn, changedFn }) {
  const key = uuid();
  const id1 = callFnAs(url, tenant, actor, sqlFn(key, uuid(), uuid()));
  const id2 = callFnAs(url, tenant, actor, sqlFn(key, uuid(), uuid())); // same key+args, different request/correlation
  if (!/^[0-9a-f-]{36}$/.test(id1)) throw new Error(`matrix ${name}: first call did not return a uuid, got ${JSON.stringify(id1)}`);
  if (id1 !== id2) throw new Error(`matrix ${name}: replay across request/correlation ids differ (${id1} vs ${id2}) -- request/correlation not excluded`);
  const err = callErrAs(url, tenant, actor, changedFn(key, uuid(), uuid())); // same key, ONE business arg changed
  if (!err || err.sqlstate !== "23505") {
    throw new Error(`matrix ${name}: changing ${changedArg} under the same key should raise 23505, got ${err ? err.sqlstate + " " + err.message : "no error"}`);
  }
  note(`matrix ${name}: id(call1)=${id1} == id(call2, diff request/correlation)=${id2}; changed ${changedArg} -> 23505 (now hashed)`);
  return { id1, id2 };
}

async function main() {
  process.stdout.write("[probe-runner] building throwaway database from migrations...\n");
  CONTAINER = startDatabase();
  process.stdout.write(`[probe-runner] database ready: ${CONTAINER}\n`);

  spawnSync("docker", ["cp", join(ROOT, "tools", "probes-v14.sql"), `${CONTAINER}:/tmp/probes-v14.sql`], { stdio: "inherit" });
  spawnSync("docker", ["cp", join(ROOT, "tools", "probes-v15.sql"), `${CONTAINER}:/tmp/probes-v15.sql`], { stdio: "inherit" });
  spawnSync("docker", ["cp", join(ROOT, "tools", "probes-v16.sql"), `${CONTAINER}:/tmp/probes-v16.sql`], { stdio: "inherit" });

  setRolePasswords(CONTAINER, { app_runtime: RUNTIME_PW, app_worker: WORKER_PW, app_admin: ADMIN_PW });
  const runtime = roleUrl("app_runtime", RUNTIME_PW);
  const worker = roleUrl("app_worker", WORKER_PW);
  const admin = roleUrl("app_admin", ADMIN_PW);
  process.stdout.write("[probe-runner] role passwords set; TCP logins enabled for app_runtime/app_worker/app_admin\n");

  // ===================== PROBES 1-4: concurrent lock-first idempotency =========
  {
    const t = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const key = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const call = `SELECT mdm_api.register_ingestion_batch('${t}'::uuid, 'ingest-bot', gen_random_uuid(), gen_random_uuid(), '${key}'::uuid, 'crm', 100, 'concurrent batch')`;
    const r = await runIdempotencyBarrier(CONTAINER, {
      label: "probe1", url: runtime, callSql: call, tenant: t, actor: "ingest-bot",
      businessCountSql: `SELECT count(*) FROM mdm_data.ingestion_batch WHERE tenant_id='${t}'`,
    });
    record(1, "concurrent register_ingestion_batch dedupes to one uuid, no 23505", true);
    note(`A(pid ${r.pidA})=${r.uuidA}  B(pid ${r.pidB})=${r.uuidB}  equal=${r.uuidA === r.uuidB}  B-wait=${r.blocked}  ingestion_batch rows=${r.rowCount}`);
  }
  {
    const t = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const key = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const call = `SELECT mdm_api.append_source_record('${t}'::uuid, 'ingest-bot', gen_random_uuid(), gen_random_uuid(), '${key}'::uuid, 'crm', 'supplier', 'EXT-2', 'supplier', 1, ${jb(PAYLOAD)}, ${jb(PAYLOAD)}, '${CHECKSUM}', 'concurrent append')`;
    const r = await runIdempotencyBarrier(CONTAINER, {
      label: "probe2", url: runtime, callSql: call, tenant: t, actor: "ingest-bot",
      businessCountSql: `SELECT count(*) FROM mdm_data.source_record_version WHERE tenant_id='${t}'`,
    });
    record(2, "concurrent append_source_record dedupes to one uuid, no 23505", true);
    note(`A(pid ${r.pidA})=${r.uuidA}  B(pid ${r.pidB})=${r.uuidB}  equal=${r.uuidA === r.uuidB}  B-wait=${r.blocked}  source_record_version rows=${r.rowCount}`);
  }
  {
    const t = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const key = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    seedSourceRecord(runtime, t, "EXT-3");
    const srId = sourceRecordId(t, "EXT-3");
    const call = `SELECT mdm_api.add_membership('${t}'::uuid, 'linker-1', gen_random_uuid(), gen_random_uuid(), '${key}'::uuid, 'supplier', '${srId}'::uuid, NULL, 'automatic', NULL, NULL, 'concurrent membership')`;
    const r = await runIdempotencyBarrier(CONTAINER, {
      label: "probe3", url: runtime, callSql: call, tenant: t, actor: "linker-1",
      businessCountSql: `SELECT count(*) FROM mdm_data.entity_membership WHERE tenant_id='${t}'`,
    });
    record(3, "concurrent add_membership dedupes to one uuid, no 23505", true);
    note(`A(pid ${r.pidA})=${r.uuidA}  B(pid ${r.pidB})=${r.uuidB}  equal=${r.uuidA === r.uuidB}  B-wait=${r.blocked}  entity_membership rows=${r.rowCount}`);
  }
  {
    const t = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const key = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const srv = seedSourceRecord(runtime, t, "EXT-4");
    const srId = sourceRecordId(t, "EXT-4");
    const membership = seedMembership(runtime, t, srId);
    const master = masterOfMembership(t, membership);
    const provenance = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: srv, selectionRuleId: "rule-1" }]);
    const call = `SELECT mdm_api.calculate_golden_record('${t}'::uuid, 'calc-bot', gen_random_uuid(), gen_random_uuid(), '${key}'::uuid, '${master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, NULL, ${jb(provenance)}, '[]'::jsonb, 'concurrent calc')`;
    const r = await runIdempotencyBarrier(CONTAINER, {
      label: "probe4", url: runtime, callSql: call, tenant: t, actor: "calc-bot",
      businessCountSql: `SELECT count(*) FROM mdm_data.golden_record_version WHERE tenant_id='${t}'`,
    });
    record(4, "concurrent calculate_golden_record(13) dedupes to one uuid, no 23505", true);
    note(`A(pid ${r.pidA})=${r.uuidA}  B(pid ${r.pidB})=${r.uuidB}  equal=${r.uuidA === r.uuidB}  B-wait=${r.blocked}  golden_record_version rows=${r.rowCount}`);
  }

  // ===================== PROBE 5: request/correlation excluded (audit-5) =======
  {
    const t = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const r = runSqlSection(runtime, "probe5", { tenant: t, actor: "ingest-bot" });
    if (r.status !== 0) throw new Error(`probe 5 SQL section failed:\n${r.output}`);
    record(5, "register_ingestion_batch: request/correlation excluded; different business arg -> 23505", true);
    emitNotices(r.output, /PROBE 5/);
  }

  // ===================== PROBE 6: SoD manual-override author cannot approve =====
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const author = "steward-anna";
    const fx = seedApprovalFixture(runtime, tenant, "EXT-6", "ingest-bot");
    grantRole(admin, tenant, author, "data_steward");
    callFnAs(runtime, tenant, author, `SELECT mdm_api.set_manual_override('${tenant}'::uuid, '${author}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, '/legalName', ${jb('"OVERRIDDEN"')}, NULL, 'author places override')`);
    const r = runSqlSection(runtime, "probe6", { tenant, actor: author, master: fx.master, base_version: 1, event: "publish", role: "data_steward" });
    if (r.status !== 0) throw new Error(`probe 6 SQL section failed:\n${r.output}`);
    record(6, "SoD: a manual-override author is rejected (42501) when approving", true);
    emitNotices(r.output, /PROBE 6 PASS/);
  }

  // ===================== PROBE 7: fail-closed missing initiator ================
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const approver = "steward-boris";
    const fx = seedApprovalFixture(runtime, tenant, "EXT-7", "ingest-bot");
    psql(CONTAINER, `SET session_replication_role = replica; UPDATE mdm_audit.golden_version_origin SET initiated_by = NULL WHERE tenant_id='${tenant}' AND golden_record_version_id='${fx.golden}'; SET session_replication_role = origin;`);
    const check = psqlValue(CONTAINER, `SELECT coalesce(initiated_by,'<null>') FROM mdm_audit.golden_version_origin WHERE tenant_id='${tenant}' AND golden_record_version_id='${fx.golden}'`, { tuplesOnly: true });
    if (check !== "<null>") throw new Error(`probe 7 fixture: initiated_by was not nulled (got ${check})`);
    grantRole(admin, tenant, approver, "data_steward");
    const r = runSqlSection(runtime, "probe7", { tenant, actor: approver, master: fx.master, base_version: 1, event: "publish", role: "data_steward" });
    if (r.status !== 0) throw new Error(`probe 7 SQL section failed:\n${r.output}`);
    record(7, "fail-closed: a golden version with no recorded initiator is rejected (42501)", true);
    emitNotices(r.output, /PROBE 7 PASS/);
  }

  // ===================== PROBE 8: least privilege (runtime denials + worker) ====
  {
    const rRuntime = runSqlSection(runtime, "probe8_runtime");
    if (rRuntime.status !== 0) throw new Error(`probe 8 runtime section failed:\n${rRuntime.output}`);
    const rWorker = runSqlSection(worker, "probe8_worker");
    if (rWorker.status !== 0) throw new Error(`probe 8 worker section failed:\n${rWorker.output}`);
    record(8, "least privilege: base golden+worker fns denied to app_runtime; app_worker policy subset enforced", true);
    emitNotices(rRuntime.output + rWorker.output, /PROBE 8[ab] ok|PROBE 8[ab] PASS/);
  }

  // ===================== PROBE 9: audit-6 identity assert ======================
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const r = runSqlSection(runtime, "v15_identity", { tenant }, "probes-v15.sql");
    if (r.status !== 0) throw new Error(`probe 9 identity section failed:\n${r.output}`);
    record(9, "identity: a mismatched p_actor_id and a missing session context are both 42501", true);
    emitNotices(r.output, /PROBE identity ok|PROBE identity PASS/);
  }

  // ===================== PROBE 10: hash-parameter matrix ======================
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const a = "matrix-bot";

    // register_ingestion_batch -- previously missing: expectedCount.
    matrixCase({
      name: "register_ingestion_batch", url: runtime, tenant, actor: a, changedArg: "expectedCount",
      sqlFn: (k, r, c) => `SELECT mdm_api.register_ingestion_batch('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'crm', 100, 'matrix reg')`,
      changedFn: (k, r, c) => `SELECT mdm_api.register_ingestion_batch('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'crm', 200, 'matrix reg')`,
    });

    // append_source_record -- prove request_id excluded; canonicalEntityType hashed.
    matrixCase({
      name: "append_source_record", url: runtime, tenant, actor: a, changedArg: "canonicalEntityType",
      sqlFn: (k, r, c) => `SELECT mdm_api.append_source_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'crm', 'supplier', 'MX-ASR', 'supplier', 1, ${jb(PAYLOAD)}, ${jb(PAYLOAD)}, '${CHECKSUM}', 'matrix asr')`,
      changedFn: (k, r, c) => `SELECT mdm_api.append_source_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'crm', 'supplier', 'MX-ASR', 'customer', 1, ${jb(PAYLOAD)}, ${jb(PAYLOAD)}, '${CHECKSUM}', 'matrix asr')`,
    });

    // append_source_record_batched -- previously missing: batchId + canonicalEntityType.
    {
      const batch = callFnAs(runtime, tenant, a, `SELECT mdm_api.register_ingestion_batch('${tenant}'::uuid, '${a}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 100, 'matrix batch for asrb')`);
      matrixCase({
        name: "append_source_record_batched", url: runtime, tenant, actor: a, changedArg: "canonicalEntityType",
        sqlFn: (k, r, c) => `SELECT mdm_api.append_source_record_batched('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${batch}'::uuid, 'crm', 'supplier', 'MX-ASRB', 'supplier', 1, ${jb(PAYLOAD)}, ${jb(PAYLOAD)}, '${CHECKSUM}', 'matrix asrb')`,
        changedFn: (k, r, c) => `SELECT mdm_api.append_source_record_batched('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${batch}'::uuid, 'crm', 'supplier', 'MX-ASRB', 'customer', 1, ${jb(PAYLOAD)}, ${jb(PAYLOAD)}, '${CHECKSUM}', 'matrix asrb')`,
      });
    }

    // reject_source_record -- previously missing: batchId + errorMessage; request_id excluded.
    matrixCase({
      name: "reject_source_record", url: runtime, tenant, actor: a, changedArg: "errorMessage",
      sqlFn: (k, r, c) => `SELECT mdm_api.reject_source_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, NULL, 'crm', 'supplier', 'MX-REJ', 'E1', 'boom', 'matrix rej')`,
      changedFn: (k, r, c) => `SELECT mdm_api.reject_source_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, NULL, 'crm', 'supplier', 'MX-REJ', 'E1', 'kaboom', 'matrix rej')`,
    });

    // close_ingestion_batch -- previously missing: submitted/accepted/rejected counts.
    {
      const batch = callFnAs(runtime, tenant, a, `SELECT mdm_api.register_ingestion_batch('${tenant}'::uuid, '${a}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 100, 'matrix batch for close')`);
      matrixCase({
        name: "close_ingestion_batch", url: runtime, tenant, actor: a, changedArg: "acceptedCount",
        sqlFn: (k, r, c) => `SELECT mdm_api.close_ingestion_batch('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${batch}'::uuid, 100, 90, 10, 'closed', 'matrix close')`,
        changedFn: (k, r, c) => `SELECT mdm_api.close_ingestion_batch('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${batch}'::uuid, 100, 80, 10, 'closed', 'matrix close')`,
      });
    }

    // create_model_version -- previously missing: definition.
    {
      const d1 = JSON.stringify({ entityType: "mx", version: 1 });
      const d2 = JSON.stringify({ entityType: "mx", version: 2 });
      matrixCase({
        name: "create_model_version", url: runtime, tenant, actor: a, changedArg: "definition",
        sqlFn: (k, r, c) => `SELECT mdm_api.create_model_version('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'matrix-model', ${jb(d1)}, '${sha256Hex(d1)}', 'matrix model')`,
        changedFn: (k, r, c) => `SELECT mdm_api.create_model_version('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'matrix-model', ${jb(d2)}, '${sha256Hex(d2)}', 'matrix model')`,
      });
    }

    // record_match_case -- previously missing: entityType, score, explanations.
    {
      seedSourceRecord(runtime, tenant, "MX-MCL", a);
      seedSourceRecord(runtime, tenant, "MX-MCR", a);
      const left = sourceRecordId(tenant, "MX-MCL");
      const right = sourceRecordId(tenant, "MX-MCR");
      matrixCase({
        name: "record_match_case", url: runtime, tenant, actor: a, changedArg: "score",
        sqlFn: (k, r, c) => `SELECT mdm_api.record_match_case('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'supplier', '${left}'::uuid, '${right}'::uuid, 'review-required', 0.80, '[]'::jsonb, 'matrix mc')`,
        changedFn: (k, r, c) => `SELECT mdm_api.record_match_case('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'supplier', '${left}'::uuid, '${right}'::uuid, 'review-required', 0.90, '[]'::jsonb, 'matrix mc')`,
      });
    }

    // record_cannot_link -- previously missing: entityType.
    {
      seedSourceRecord(runtime, tenant, "MX-CLL", a);
      seedSourceRecord(runtime, tenant, "MX-CLR", a);
      const left = sourceRecordId(tenant, "MX-CLL");
      const right = sourceRecordId(tenant, "MX-CLR");
      matrixCase({
        name: "record_cannot_link", url: runtime, tenant, actor: a, changedArg: "entityType",
        sqlFn: (k, r, c) => `SELECT mdm_api.record_cannot_link('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'supplier', '${left}'::uuid, '${right}'::uuid, 'matrix cl')`,
        changedFn: (k, r, c) => `SELECT mdm_api.record_cannot_link('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, 'customer', '${left}'::uuid, '${right}'::uuid, 'matrix cl')`,
      });
    }

    // set_manual_override -- previously missing: validUntil.
    {
      const fx = freshMaster(runtime, tenant, a, "MX-OVR");
      matrixCase({
        name: "set_manual_override", url: runtime, tenant, actor: a, changedArg: "validUntil",
        sqlFn: (k, r, c) => `SELECT mdm_api.set_manual_override('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${fx.master}'::uuid, '/legalName', ${jb('"X"')}, NULL, 'matrix ovr')`,
        changedFn: (k, r, c) => `SELECT mdm_api.set_manual_override('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${fx.master}'::uuid, '/legalName', ${jb('"X"')}, TIMESTAMPTZ '2030-01-01T00:00:00Z', 'matrix ovr')`,
      });
    }

    // calculate_golden_record (13-arg wrapper) -- previously missing: schemaVersion.
    {
      const fx = freshMaster(runtime, tenant, a, "MX-CGR13");
      const prov = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: fx.srv, selectionRuleId: "rule-1" }]);
      matrixCase({
        name: "calculate_golden_record(13)", url: runtime, tenant, actor: a, changedArg: "schemaVersion",
        sqlFn: (k, r, c) => `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${fx.master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, NULL, ${jb(prov)}, '[]'::jsonb, 'matrix cgr')`,
        changedFn: (k, r, c) => `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${fx.master}'::uuid, 2, ${jb(PAYLOAD)}, 0.9, NULL, ${jb(prov)}, '[]'::jsonb, 'matrix cgr')`,
      });
    }

    // calculate_golden_record (12-arg base) -- previously missing: qualityScore.
    // EXECUTE was revoked from every application role; exercised as the postgres
    // superuser (the only caller that can reach the base function directly).
    {
      const fx = freshMaster(runtime, tenant, a, "MX-CGR12");
      const prov = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: fx.srv, selectionRuleId: "rule-1" }]);
      matrixCase({
        name: "calculate_golden_record(12)/superuser", url: null, tenant, actor: a, changedArg: "qualityScore",
        sqlFn: (k, r, c) => `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${fx.master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, NULL, ${jb(prov)}, 'matrix cgr12')`,
        changedFn: (k, r, c) => `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${fx.master}'::uuid, 1, ${jb(PAYLOAD)}, 0.8, NULL, ${jb(prov)}, 'matrix cgr12')`,
      });
    }

    // publish_golden_record (9-arg base) -- previously missing: lifecycleState.
    // Also EXECUTE-revoked from every application role; exercised as superuser.
    {
      const fx = freshMaster(runtime, tenant, a, "MX-PGR");
      const prov = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: fx.srv, selectionRuleId: "rule-1" }]);
      callFnAs(null, tenant, a, `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${a}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, NULL, ${jb(prov)}, 'seed calc for pgr')`);
      matrixCase({
        name: "publish_golden_record(9)/superuser", url: null, tenant, actor: a, changedArg: "lifecycleState",
        sqlFn: (k, r, c) => `SELECT mdm_api.publish_golden_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${fx.master}'::uuid, 1, 'active-a', 'matrix pgr')`,
        changedFn: (k, r, c) => `SELECT mdm_api.publish_golden_record('${tenant}'::uuid, '${a}', '${r}'::uuid, '${c}'::uuid, '${k}'::uuid, '${fx.master}'::uuid, 1, 'active-b', 'matrix pgr')`,
      });
    }

    record(10, "hash-parameter matrix: 12 functions replay on same key, 23505 on a previously-missing arg", true);
  }

  // ===================== PROBE 11: multi-step SoD (origin carry-forward) =======
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const A = "author-amy", B = "approver-bob", C = "executor-carl";
    const model = JSON.stringify({
      entityType: "contract",
      approvalPolicies: {
        p_publish: { requiredRoles: ["data_steward"], minApprovals: 1 },
        p_archive: { requiredRoles: ["release_manager"], minApprovals: 1 },
      },
      lifecycle: {
        initialState: "draft", states: ["draft", "published", "archived"],
        transitions: [
          { event: "publish", from: "draft", to: "published", approvalPolicy: "p_publish" },
          { event: "archive", from: "published", to: "archived", approvalPolicy: "p_archive" },
        ],
      },
    });
    callFnAs(runtime, tenant, A, `SELECT mdm_api.create_model_version('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'sod-model', ${jb(model)}, '${sha256Hex(model)}', 'draft')`);
    callFnAs(runtime, tenant, A, `SELECT mdm_api.publish_model_version('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'sod-model', 1, 'publish')`);
    // A authors the data: A ingests the source (origin initiator = A) and calculates golden v1.
    const fx = freshMaster(runtime, tenant, A, "SOD-1", "contract");
    const prov = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: fx.srv, selectionRuleId: "rule-1" }]);
    callFnAs(runtime, tenant, A, `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, 'draft', ${jb(prov)}, '[]'::jsonb, 'A authors v1')`);
    // grant B the publish role and A the archive role (so the final block is the SoD check, not a role check).
    grantRole(admin, tenant, B, "data_steward");
    grantRole(admin, tenant, A, "release_manager");
    // B approves the publish transition of v1.
    callFnAs(runtime, tenant, B, `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, '${B}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 'publish', 1, 'data_steward', 'B approves publish')`);
    // C executes the transition -> golden v2; its origin must carry A forward (not C).
    const v2 = callFnAs(runtime, tenant, C, `SELECT mdm_api.transition_lifecycle('${tenant}'::uuid, '${C}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 'publish', 1, 'C executes publish')`);
    const v2Origin = psqlValue(CONTAINER, `SELECT initiated_by FROM mdm_audit.golden_version_origin WHERE tenant_id='${tenant}' AND golden_record_version_id='${v2}'`, { tuplesOnly: true });
    if (v2Origin !== A) throw new Error(`probe 11: v2 origin.initiated_by should be the carried-forward author ${A}, got '${v2Origin}'`);
    const cInOrigin = psqlValue(CONTAINER, `SELECT count(*) FROM mdm_audit.golden_version_origin WHERE tenant_id='${tenant}' AND initiated_by='${C}'`, { tuplesOnly: true });
    if (cInOrigin !== "0") throw new Error(`probe 11: executor ${C} must not appear in origin, found ${cInOrigin} row(s)`);
    const cInAudit = psqlValue(CONTAINER, `SELECT count(*) FROM mdm_audit.audit_event WHERE tenant_id='${tenant}' AND actor='${C}' AND action='golden-record.transitioned'`, { tuplesOnly: true });
    if (cInAudit === "0") throw new Error(`probe 11: executor ${C} must appear in audit_event for the transition`);
    // A attempts to approve the next-stage (archive) transition of v2 -> blocked (A is still the data author).
    const err = callErrAs(runtime, tenant, A, `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 'archive', 2, 'release_manager', 'A tries to approve v2')`);
    if (!err || err.sqlstate !== "42501") throw new Error(`probe 11: A approving v2 should be 42501, got ${err ? err.sqlstate + " " + err.message : "no error"}`);
    record(11, "multi-step SoD: v2 origin carried forward = A; executor C only in audit; A blocked (42501)", true);
    note(`v2 origin.initiated_by=${v2Origin} (carried A); C in origin=0, C in audit=1; A archive-approval -> 42501: ${err.message}`);
  }

  // ===================== PROBE 12: bulk origin (ingested_by carry) ============
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const X = "bulk-betty";
    callFnAs(runtime, tenant, X, `SELECT mdm_api.create_model_version('${tenant}'::uuid, '${X}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'bulk-model', ${jb(MODEL_DEF)}, '${MODEL_CHECKSUM}', 'draft')`);
    callFnAs(runtime, tenant, X, `SELECT mdm_api.publish_model_version('${tenant}'::uuid, '${X}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'bulk-model', 1, 'publish')`);
    const batch = callFnAs(runtime, tenant, X, `SELECT mdm_api.register_ingestion_batch('${tenant}'::uuid, '${X}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'crm', 1, 'bulk batch')`);
    const srv = callFnAs(runtime, tenant, X, `SELECT mdm_api.append_source_record_batched('${tenant}'::uuid, '${X}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${batch}'::uuid, 'crm', 'supplier', 'BULK-1', 'supplier', 1, ${jb(PAYLOAD)}, ${jb(PAYLOAD)}, '${CHECKSUM}', 'bulk append')`);
    const ingestedBy = psqlValue(CONTAINER, `SELECT ingested_by FROM mdm_data.source_record_version WHERE tenant_id='${tenant}' AND id='${srv}'`, { tuplesOnly: true });
    if (ingestedBy !== X) throw new Error(`probe 12: source_record_version.ingested_by should be the batch ingester ${X}, got '${ingestedBy}'`);
    const srId = sourceRecordId(tenant, "BULK-1");
    const membership = seedMembership(runtime, tenant, srId, X);
    const master = masterOfMembership(tenant, membership);
    const prov = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: srv, selectionRuleId: "rule-1" }]);
    callFnAs(runtime, tenant, X, `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${X}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, 'draft', ${jb(prov)}, '[]'::jsonb, 'bulk golden')`);
    grantRole(admin, tenant, X, "data_steward");
    const err = callErrAs(runtime, tenant, X, `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, '${X}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${master}'::uuid, 'publish', 1, 'data_steward', 'bulk ingester approves')`);
    if (!err || err.sqlstate !== "42501") throw new Error(`probe 12: the bulk ingester approving should be 42501, got ${err ? err.sqlstate + " " + err.message : "no error"}`);
    record(12, "bulk origin: ingested_by = batch ingester; a lifecycle approval by that ingester is SoD-blocked (42501)", true);
    note(`source_record_version.ingested_by=${ingestedBy}; ingester lifecycle-approval -> 42501: ${err.message}`);
  }

  // ===================== PROBE 13: override authorship survives release ========
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const A = "override-olga";
    callFnAs(runtime, tenant, "model-designer", `SELECT mdm_api.create_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'ovr-model', ${jb(MODEL_DEF)}, '${MODEL_CHECKSUM}', 'draft')`);
    callFnAs(runtime, tenant, "model-designer", `SELECT mdm_api.publish_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'ovr-model', 1, 'publish')`);
    // A source ingested by someone else, so A is NOT the origin initiator -- the only
    // thing that can block A is the immutable override-author binding.
    const fx = freshMaster(runtime, tenant, "ingest-bot", "OVR-1");
    const overrideId = callFnAs(runtime, tenant, A, `SELECT mdm_api.set_manual_override('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, '/legalName', ${jb('"OVR"')}, NULL, 'A sets override')`);
    // Golden version whose provenance marks /legalName as a manual override -> binds A.
    // V0016 (audit-7 C1) requires a manualOverride=true entry to also carry the
    // immutable overrideId (calculate_golden_record raises 22023 otherwise).
    const prov = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: fx.srv, selectionRuleId: "rule-1", manualOverride: true, overrideId }]);
    const golden = callFnAs(runtime, tenant, "ingest-bot", `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, 'ingest-bot', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, 'draft', ${jb(prov)}, '[]'::jsonb, 'golden influenced by override')`);
    const boundBefore = psqlValue(CONTAINER, `SELECT count(*) FROM mdm_audit.golden_version_override_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${golden}' AND author='${A}'`, { tuplesOnly: true });
    if (boundBefore !== "1") throw new Error(`probe 13: expected the override-author binding for ${A}, found ${boundBefore}`);
    // Release the override, then confirm the immutable binding still exists.
    callFnAs(runtime, tenant, A, `SELECT mdm_api.release_manual_override('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${overrideId}'::uuid, 'A releases override')`);
    const boundAfter = psqlValue(CONTAINER, `SELECT count(*) FROM mdm_audit.golden_version_override_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${golden}' AND author='${A}'`, { tuplesOnly: true });
    if (boundAfter !== "1") throw new Error(`probe 13: the override-author binding must survive release, found ${boundAfter}`);
    grantRole(admin, tenant, A, "data_steward");
    const err = callErrAs(runtime, tenant, A, `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 'publish', 1, 'data_steward', 'released override author approves')`);
    if (!err || err.sqlstate !== "42501" || !/manual-override author cannot approve/.test(err.message)) {
      throw new Error(`probe 13: A must remain blocked after release (42501 override-author), got ${err ? err.sqlstate + " " + err.message : "no error"}`);
    }
    record(13, "override authorship survives release: binding persists; A still blocked from approving (42501)", true);
    note(`golden_version_override_author bound(before release)=${boundBefore}, (after release)=${boundAfter}; A approval -> 42501: ${err.message}`);
  }

  // ===================== PROBE 14: delivery-attempt privilege =================
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    // app_runtime is denied record_delivery_attempt outright.
    const rRuntime = runSqlSection(runtime, "v15_delivery_runtime", { tenant }, "probes-v15.sql");
    if (rRuntime.status !== 0) throw new Error(`probe 14 runtime section failed:\n${rRuntime.output}`);
    // Seed a real outbox_event (source-record.received.v1) via app_runtime.
    seedSourceRecord(runtime, tenant, "DLV-1", "ingest-bot");
    const eventId = psqlValue(CONTAINER, `SELECT event_id FROM mdm_delivery.outbox_event WHERE tenant_id='${tenant}' AND event_type='source-record.received.v1' ORDER BY occurred_at LIMIT 1`, { tuplesOnly: true });
    if (!/^[0-9a-f-]{36}$/.test(eventId)) throw new Error(`probe 14: could not seed an outbox event, got '${eventId}'`);
    // app_worker: valid pair succeeds; unknown event 22023; out-of-policy pair 42501.
    const rWorker = runSqlSection(worker, "v15_delivery_worker", { tenant, event_id: eventId }, "probes-v15.sql");
    if (rWorker.status !== 0) throw new Error(`probe 14 worker section failed:\n${rWorker.output}`);
    record(14, "delivery-attempt: denied to app_runtime (42501); app_worker valid pair ok, unknown event 22023, out-of-policy 42501", true);
    emitNotices(rRuntime.output + rWorker.output, /PROBE delivery\((runtime|worker)\) (ok|PASS)/);
  }

  // ===================== PROBE 15: worker credential is distinct ==============
  {
    // The postgres image trusts loopback (127.0.0.1/32 in pg_hba), so passwords
    // are only enforced over a NON-loopback address (the appended scram-sha-256
    // hba line). Connect over the container's own bridge IP to exercise real
    // password authentication and prove the two role secrets are independent.
    const ipInspect = spawnSync("docker", ["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", CONTAINER], { encoding: "utf8" });
    const ip = (ipInspect.stdout || "").trim();
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error(`probe 15: could not resolve the container's bridge IP (got '${ip}')`);
    const scramUrl = (role, pw) => `postgresql://${role}:${pw}@${ip}:5432/datapulse`;

    const workerWithRuntimePw = psql(CONTAINER, "SELECT 1", { url: scramUrl("app_worker", RUNTIME_PW), onErrorStop: false, allowFail: true });
    const runtimeWithWorkerPw = psql(CONTAINER, "SELECT 1", { url: scramUrl("app_runtime", WORKER_PW), onErrorStop: false, allowFail: true });
    const authFailed = (o) => o.status !== 0 && /password authentication failed/i.test((o.stdout || "") + (o.stderr || ""));
    if (!authFailed(workerWithRuntimePw)) throw new Error(`probe 15: app_worker unexpectedly authenticated with app_runtime's password:\n${workerWithRuntimePw.stdout}${workerWithRuntimePw.stderr}`);
    if (!authFailed(runtimeWithWorkerPw)) throw new Error(`probe 15: app_runtime unexpectedly authenticated with app_worker's password:\n${runtimeWithWorkerPw.stdout}${runtimeWithWorkerPw.stderr}`);
    // sanity: over the SAME scram path, the CORRECT secrets DO authenticate (so the
    // failures above are genuine password rejections, not an unreachable host).
    if (psqlValue(CONTAINER, "SELECT 1", { url: scramUrl("app_worker", WORKER_PW) }) !== "1") throw new Error("probe 15: app_worker could not authenticate with its own password over the scram path");
    if (psqlValue(CONTAINER, "SELECT 1", { url: scramUrl("app_runtime", RUNTIME_PW) }) !== "1") throw new Error("probe 15: app_runtime could not authenticate with its own password over the scram path");
    record(15, "distinct worker secret: app_worker and app_runtime cannot cross-authenticate (independent secrets)", true);
    const oneline = (o) => (((o.stdout || "") + (o.stderr || "")).match(/FATAL:.*password authentication failed[^\n]*/i) || ["password authentication failed"])[0].trim();
    note(`app_worker+runtime_pw -> ${oneline(workerWithRuntimePw)}; app_runtime+worker_pw -> ${oneline(runtimeWithWorkerPw)}; correct secrets both authenticate over scram`);
  }

  // ===================== PROBE 16: closed guard registry ======================
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const r = runSqlSection(runtime, "v15_guard", { tenant, actor: "guard-gary" }, "probes-v15.sql");
    if (r.status !== 0) throw new Error(`probe 16 guard section failed:\n${r.output}`);
    record(16, "guard registry: publishing a model with an unknown guard is rejected (22023)", true);
    emitNotices(r.output, /PROBE guard PASS/);
  }

  // ===================== PROBE 17: validationPassed live evaluation ============
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const r = runSqlSection(runtime, "v15_validation", { tenant, actor: "quality-quinn" }, "probes-v15.sql");
    if (r.status !== 0) throw new Error(`probe 17 validation section failed:\n${r.output}`);
    record(17, "validationPassed: a transition is blocked (55000) by live evaluation of the current payload", true);
    emitNotices(r.output, /PROBE validation PASS/);
  }

  // ===================== PROBE 18: author set is the real contributor set (audit-7 a) ====
  // Two ACTUAL contributing sources (A, B) are selected into a golden version's
  // provenance; a THIRD source (C) is the most-recently-ingested cluster member but
  // contributes NOTHING. The OLD single-initiator heuristic (still used by the
  // 13-arg calculate_golden_record wrapper to populate golden_version_origin) would
  // name C as "the" initiator -- missing A and B entirely. The NEW author-set
  // authority (mdm_audit.golden_version_author, populated by the 12-arg base
  // function from the REAL provenance) names A and B, and only them.
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const A = "author-set-amy", B = "author-set-bob", C = "author-set-cid";
    const linker = "author-set-linker", calc = "author-set-calc";
    const entityType = "author-set-widget";
    const model = JSON.stringify({
      entityType,
      approvalPolicies: { pub: { requiredRoles: ["data_steward"], minApprovals: 1 } },
      lifecycle: {
        initialState: "draft", states: ["draft", "published"],
        transitions: [{ event: "publish", from: "draft", to: "published", approvalPolicy: "pub" }],
      },
    });
    callFnAs(runtime, tenant, "model-designer", `SELECT mdm_api.create_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', ${jb(model)}, '${sha256Hex(model)}', 'draft')`);
    callFnAs(runtime, tenant, "model-designer", `SELECT mdm_api.publish_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', 1, 'publish')`);

    // Three real, separately-committed ingests (A, then B, then C): each callFnAs is
    // its own psql invocation/transaction, so C is genuinely the most-recently-
    // ingested cluster member (a real wall-clock fact), not merely staged data.
    const srvA = seedSourceRecord(runtime, tenant, "AS-A", A, entityType);
    const srIdA = sourceRecordId(tenant, "AS-A", entityType);
    const membership = seedMembership(runtime, tenant, srIdA, linker, entityType);
    const master = masterOfMembership(tenant, membership);

    const srvB = seedSourceRecord(runtime, tenant, "AS-B", B, entityType);
    const srIdB = sourceRecordId(tenant, "AS-B", entityType);
    callFnAs(runtime, tenant, linker, `SELECT mdm_api.add_membership('${tenant}'::uuid, '${linker}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', '${srIdB}'::uuid, '${master}'::uuid, 'automatic', NULL, NULL, 'seed B into cluster')`);

    const srvC = seedSourceRecord(runtime, tenant, "AS-C", C, entityType);
    const srIdC = sourceRecordId(tenant, "AS-C", entityType);
    callFnAs(runtime, tenant, linker, `SELECT mdm_api.add_membership('${tenant}'::uuid, '${linker}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', '${srIdC}'::uuid, '${master}'::uuid, 'automatic', NULL, NULL, 'seed C into cluster')`);
    void srvC;

    // Sanity: confirm C really is the most-recently-ingested member.
    const mostRecent = psqlValue(CONTAINER,
      `SELECT srv.ingested_by FROM mdm_data.entity_membership em JOIN mdm_data.source_record_version srv ON srv.tenant_id = em.tenant_id AND srv.source_record_id = em.source_record_id WHERE em.tenant_id = '${tenant}' AND em.master_entity_id = '${master}' AND em.removed_at IS NULL ORDER BY srv.received_at DESC, srv.version DESC LIMIT 1`,
      { tuplesOnly: true });
    if (mostRecent !== C) throw new Error(`probe 18 fixture: expected ${C} to be the most-recently-ingested member, got '${mostRecent}'`);

    // Golden version: attribute provenance selects ONLY srvA and srvB -- C contributes NOTHING.
    const provenance = JSON.stringify([
      { attributePath: "/attr1", sourceRecordVersionId: srvA, selectionRuleId: "rule-1" },
      { attributePath: "/attr2", sourceRecordVersionId: srvB, selectionRuleId: "rule-1" },
    ]);
    const golden = callFnAs(runtime, tenant, calc,
      `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${calc}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${master}'::uuid, 1, ${jb('{"attr1":"a","attr2":"b"}')}, 0.9, 'draft', ${jb(provenance)}, '[]'::jsonb, 'golden from A and B only')`);

    const sourceAuthors = psqlValue(CONTAINER,
      `SELECT string_agg(author, ',' ORDER BY author) FROM mdm_audit.golden_version_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${golden}' AND author_kind='source'`,
      { tuplesOnly: true });
    const expectedAuthors = [A, B].sort().join(",");
    if (sourceAuthors !== expectedAuthors) throw new Error(`probe 18: expected source authors {${expectedAuthors}}, got '${sourceAuthors}'`);
    const cCount = psqlValue(CONTAINER, `SELECT count(*) FROM mdm_audit.golden_version_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${golden}' AND author='${C}'`, { tuplesOnly: true });
    if (cCount !== "0") throw new Error(`probe 18: the most-recent non-contributing member ${C} must NOT appear in the author set, found ${cCount} row(s)`);

    grantRole(admin, tenant, A, "data_steward");
    grantRole(admin, tenant, B, "data_steward");
    const errA = callErrAs(runtime, tenant, A, `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${master}'::uuid, 'publish', 1, 'data_steward', 'A tries to approve')`);
    if (!errA || errA.sqlstate !== "42501") throw new Error(`probe 18: contributing author ${A} approving should be 42501, got ${errA ? errA.sqlstate + " " + errA.message : "no error"}`);
    const errB = callErrAs(runtime, tenant, B, `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, '${B}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${master}'::uuid, 'publish', 1, 'data_steward', 'B tries to approve')`);
    if (!errB || errB.sqlstate !== "42501") throw new Error(`probe 18: contributing author ${B} approving should be 42501, got ${errB ? errB.sqlstate + " " + errB.message : "no error"}`);

    record(18, "author set (audit-7 a): two contributing sources A,B both blocked (42501); the most-recently-ingested non-contributor C is excluded from the author set", true);
    note(`most-recently-ingested member=${mostRecent} (=${C}); golden_version_author(source)={${sourceAuthors}}; A approve -> 42501: ${errA.message}; B approve -> 42501: ${errB.message}`);
  }

  // ===================== PROBE 19: override TOCTOU closed by immutable-id binding (audit-7 b) ====
  // An override is set, THEN released, BEFORE the golden version that references it (by
  // its immutable id) is calculated. Authorship must still bind to the override's
  // locked_by because golden_version_author/golden_version_override_author are keyed by
  // the immutable override_id with no superseded_at filter.
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const A = "toctou-olivia";
    const entityType = "toctou-widget";
    const model = JSON.stringify({
      entityType,
      approvalPolicies: { pub: { requiredRoles: ["data_steward"], minApprovals: 1 } },
      lifecycle: {
        initialState: "draft", states: ["draft", "published"],
        transitions: [{ event: "publish", from: "draft", to: "published", approvalPolicy: "pub" }],
      },
    });
    callFnAs(runtime, tenant, "model-designer", `SELECT mdm_api.create_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', ${jb(model)}, '${sha256Hex(model)}', 'draft')`);
    callFnAs(runtime, tenant, "model-designer", `SELECT mdm_api.publish_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', 1, 'publish')`);

    // A source ingested by someone else, so A is not the cluster's initiator -- the only
    // thing that can block A is the immutable override-author binding.
    const fx = freshMaster(runtime, tenant, "ingest-bot", "TOCTOU-1", entityType);

    // A sets an override, THEN releases it -- the golden calculation that reads/binds
    // the override id happens AFTER release, i.e. inside the TOCTOU window.
    const overrideId = callFnAs(runtime, tenant, A,
      `SELECT mdm_api.set_manual_override('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, '/legalName', ${jb('"OVR"')}, NULL, 'A sets override')`);
    callFnAs(runtime, tenant, A,
      `SELECT mdm_api.release_manual_override('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${overrideId}'::uuid, 'A releases before the calc reads it')`);
    const releasedBefore = psqlValue(CONTAINER, `SELECT superseded_at IS NOT NULL FROM mdm_data.manual_override WHERE tenant_id='${tenant}' AND id='${overrideId}'`, { tuplesOnly: true });
    if (releasedBefore !== "t") throw new Error(`probe 19 fixture: override ${overrideId} was not released before the calc`);

    // Golden version calculated AFTER release, with a provenance entry that STILL
    // carries manualOverride=true and the (now-released) overrideId.
    const prov = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: fx.srv, selectionRuleId: "rule-1", manualOverride: true, overrideId }]);
    const golden = callFnAs(runtime, tenant, "ingest-bot",
      `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, 'ingest-bot', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, 'draft', ${jb(prov)}, '[]'::jsonb, 'golden calculated after override release')`);

    const overrideAuthor = psqlValue(CONTAINER,
      `SELECT author FROM mdm_audit.golden_version_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${golden}' AND author_kind='override'`,
      { tuplesOnly: true });
    if (overrideAuthor !== A) throw new Error(`probe 19: expected golden_version_author(kind=override).author=${A}, got '${overrideAuthor}'`);

    grantRole(admin, tenant, A, "data_steward");
    const err = callErrAs(runtime, tenant, A,
      `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, '${A}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 'publish', 1, 'data_steward', 'A tries to approve after release')`);
    if (!err || err.sqlstate !== "42501") throw new Error(`probe 19: released override author ${A} approving should be 42501, got ${err ? err.sqlstate + " " + err.message : "no error"}`);

    record(19, "override TOCTOU closed (audit-7 b): an override used then released between the read and the calculate still binds its author (golden_version_author kind=override); that author remains blocked (42501)", true);
    note(`override ${overrideId} released before calc; golden_version_author(override).author=${overrideAuthor}; A approve -> 42501: ${err.message}`);
  }

  // ===================== PROBE 20: all five blocking-quality kinds really block (audit-7 c) ====
  {
    const tenant = psqlValue(CONTAINER, "SELECT gen_random_uuid()", { tuplesOnly: true });
    const r = runSqlSection(runtime, "v16_quality_kinds", { tenant, actor: "quality-quinn" }, "probes-v16.sql");
    if (r.status !== 0) throw new Error(`probe 20 quality-kinds SQL section failed:\n${r.output}`);
    emitNotices(r.output, /PROBE quality-(required|pattern|requiredTogether|uniqueInCluster) ok|PROBE quality-kinds PASS/);

    // The fifth kind, membershipTypeConsistent, cannot be built through add_membership
    // (it enforces a matching entityType for every member AND the target master); a
    // real mismatch can only arise as post-link data drift, so it is simulated here
    // with a direct superuser mutation of source_record.canonical_entity_type -- the
    // same technique probe 7 uses to null golden_version_origin.initiated_by.
    const actor = "quality-morgan";
    const entityType = "qk-membershiptypeconsistent";
    const model = JSON.stringify({
      entityType,
      quality: [{ kind: "membershipTypeConsistent", severity: "error" }],
      approvalPolicies: { pub: { requiredRoles: ["data_steward"], minApprovals: 1 } },
      lifecycle: {
        initialState: "draft", states: ["draft", "published"],
        transitions: [{ event: "publish", from: "draft", to: "published", approvalPolicy: "pub", guards: ["validationPassed"] }],
      },
    });
    callFnAs(runtime, tenant, actor, `SELECT mdm_api.create_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', ${jb(model)}, '${sha256Hex(model)}', 'draft')`);
    callFnAs(runtime, tenant, actor, `SELECT mdm_api.publish_model_version('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', 1, 'publish')`);

    const fx = freshMaster(runtime, tenant, actor, "MTC-1", entityType);
    const src2Version = seedSourceRecord(runtime, tenant, "MTC-2", actor, entityType);
    void src2Version;
    const src2 = sourceRecordId(tenant, "MTC-2", entityType);
    callFnAs(runtime, tenant, actor,
      `SELECT mdm_api.add_membership('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${entityType}', '${src2}'::uuid, '${fx.master}'::uuid, 'automatic', NULL, NULL, 'seed second member, same type')`);

    // Simulate post-link reclassification: directly change the second member's own type
    // (as the postgres superuser, bypassing the app-role grants and RLS entirely).
    psql(CONTAINER, `UPDATE mdm_data.source_record SET canonical_entity_type = 'qk-mtc-other' WHERE tenant_id='${tenant}' AND id='${src2}'`);
    const driftedType = psqlValue(CONTAINER, `SELECT canonical_entity_type FROM mdm_data.source_record WHERE tenant_id='${tenant}' AND id='${src2}'`, { tuplesOnly: true });
    if (driftedType !== "qk-mtc-other") throw new Error(`probe 20 fixture: could not simulate type drift on ${src2}, got '${driftedType}'`);

    const prov = JSON.stringify([{ attributePath: "/legalName", sourceRecordVersionId: fx.srv, selectionRuleId: "rule-1" }]);
    callFnAs(runtime, tenant, actor,
      `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 1, ${jb(PAYLOAD)}, 0.9, 'draft', ${jb(prov)}, '[]'::jsonb, 'golden over a type-inconsistent cluster')`);

    const err = callErrAs(runtime, tenant, actor,
      `SELECT mdm_api.transition_lifecycle('${tenant}'::uuid, '${actor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${fx.master}'::uuid, 'publish', 1, 'attempt publish over drifted cluster')`);
    if (!err || err.sqlstate !== "55000" || !/fails validation/.test(err.message)) {
      throw new Error(`probe 20: membershipTypeConsistent should block with 55000 fails-validation, got ${err ? err.sqlstate + " " + err.message : "no error"}`);
    }
    note(`PROBE quality-membershipTypeConsistent ok: ${err.message}`);

    record(20, "blocking-quality registry (audit-7 c): all FIVE kinds (required, pattern, requiredTogether, uniqueInCluster, membershipTypeConsistent) really block a validationPassed transition (55000)", true);
  }

  // ===================== PROBE 21: PROPOSED hook denies edits to the frozen probe files (audit-7 d) ====
  {
    const editV15 = invokeProposedHook("Edit", { file_path: "tools/probes-v15.sql", old_string: "x", new_string: "y" });
    if (editV15.decision !== "deny") {
      throw new Error(`probe 21: expected the PROPOSED hook to deny an Edit on tools/probes-v15.sql, got decision=${editV15.decision} (exit ${editV15.status}); stdout=${editV15.stdout} stderr=${editV15.stderr}`);
    }
    const writeV16 = invokeProposedHook("Write", { file_path: "tools/probes-v16.sql", content: "-- tampering attempt" });
    if (writeV16.decision !== "deny") {
      throw new Error(`probe 21: expected the PROPOSED hook to deny a Write on tools/probes-v16.sql, got decision=${writeV16.decision} (exit ${writeV16.status}); stdout=${writeV16.stdout} stderr=${writeV16.stderr}`);
    }
    record(21, "proposed hook (audit-7 d): PreToolUse DENIES Edit on tools/probes-v15.sql and Write on tools/probes-v16.sql", true);
    note(`Edit tools/probes-v15.sql -> deny: ${editV15.reason}`);
    note(`Write tools/probes-v16.sql -> deny: ${writeV16.reason}`);
  }
}

let exitCode = 0;
try {
  await main();
} catch (error) {
  exitCode = 1;
  process.stderr.write(`\nPROBE-RUNNER FAILED: ${error.message}\n`);
} finally {
  stopDatabase(CONTAINER);
}

const totalV15 = 17;
const v15Results = results.filter((x) => x.id <= totalV15);
const passedV15 = v15Results.filter((x) => x.passed).length;
process.stdout.write(`\n===== V0015 PROBE SUMMARY =====\n`);
for (const r of v15Results) process.stdout.write(`  probe ${r.id}: ${r.passed ? "PASS" : "FAIL"} -- ${r.name}\n`);
if (exitCode === 0 && passedV15 === totalV15 && v15Results.length === totalV15) {
  process.stdout.write(`\nPROBES-V15: ${totalV15}/${totalV15} PASS\n`);
} else {
  process.stdout.write(`\nPROBES-V15: ${passedV15}/${totalV15} PASS (FAILED)\n`);
  process.exitCode = 1;
}

// V0016 (audit-7): probes 18-21 -- (a) author set is the real contributor set,
// (b) override TOCTOU closed by immutable-id binding, (c) all five blocking-quality
// kinds really block validationPassed, (d) the PROPOSED hook denies edits to the
// frozen probe files.
const v16Ids = [18, 19, 20, 21];
const totalV16 = v16Ids.length;
const v16Results = results.filter((x) => v16Ids.includes(x.id));
const passedV16 = v16Results.filter((x) => x.passed).length;
process.stdout.write(`\n===== V0016 PROBE SUMMARY =====\n`);
for (const r of v16Results) process.stdout.write(`  probe ${r.id}: ${r.passed ? "PASS" : "FAIL"} -- ${r.name}\n`);
if (exitCode === 0 && passedV16 === totalV16 && v16Results.length === totalV16) {
  process.stdout.write(`\nPROBES-V16: ${totalV16}/${totalV16} PASS\n`);
} else {
  process.stdout.write(`\nPROBES-V16: ${passedV16}/${totalV16} PASS (FAILED)\n`);
  process.exitCode = 1;
}
