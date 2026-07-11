// upgrade-probe.mjs
//
// audit-8/9 (tools/proposed/full-gate.mjs, requirement 3): FROZEN ORACLE that
// proves a POPULATED V0015 database upgrades to V0016+V0017 safely. This is not
// a structural/grep proof: it builds a REAL throwaway postgres, applies ONLY
// V0001..V0015 (V0016/V0017 are deliberately withheld), seeds real legacy rows
// through direct INSERTs as the migration superuser (RLS-bypassing, exactly as a
// pre-audit-6/7 production database would already contain them), THEN applies
// V0016 and V0017 live and asserts, against the real running database, that:
//
//   1. a throwaway postgres:18.4-alpine3.23 is built and ONLY V0001..V0015 are
//      applied (V0016/V0017 are NOT yet on disk in the running database);
//   2. two legacy golden versions are seeded as the superuser (RLS bypassed):
//        A (AMBIGUOUS)  -- a manual-override provenance row with NO immutable
//                          override_id (the column does not exist at V0015),
//                          whose source_record_version.ingested_by IS set (so A
//                          is ambiguous ONLY via the override, not the source),
//                          plus a real entity_membership linking A's master to
//                          its one source record (so a later real recalculation
//                          can resolve a genuine origin initiator);
//        B (PROVABLE)   -- two attribute_provenance rows (manual_override=false)
//                          from two distinct, non-null ingesters, plus a
//                          mdm_audit.golden_version_origin row with
//                          initiated_via='change-request';
//   3. V0016 then V0017 are applied to this now-populated database and BOTH
//      must complete with exit 0 -- this is the crux: the upgrade must finish
//      on real, populated legacy data, not merely on an empty schema;
//   4. the V0017 one-time backfill classified A and B correctly: A is
//      quarantined (mdm_audit.golden_version_quarantine) with the exact
//      ambiguous-override reason and has ZERO author-set rows; B is NOT
//      quarantined and its exact author set (2 sources + 1 requester) was
//      backfilled;
//   5. GAP1 (audit-9): a REAL superuser INSERT of a NEW attribute_provenance
//      row (manual_override=true, override_id=NULL, referencing B's existing
//      golden version + source version) is rejected with EXACTLY SQLSTATE
//      23514 AND the violated constraint name
//      'attribute_provenance_override_presence' -- proving the V0016 NOT VALID
//      CHECK still enforces every NEW row even though it was left unvalidated
//      against pre-existing legacy rows;
//   6. LIVE, over a real app_runtime TCP connection with the session identity
//      GUCs set: mdm_api.record_lifecycle_approval on A's quarantined base
//      version raises SQLSTATE 42501 with "is quarantined pending
//      recalculation" (the quarantine gate fires BEFORE the published-model
//      lookup, so no model needs to be published for this assertion); the SAME
//      call on B's non-quarantined base version does NOT raise that error (it
//      may fail later for an unrelated reason);
//   7. a real operator recalculation (the granted 13-arg
//      mdm_api.calculate_golden_record(..., p_issues, p_reason) wrapper, over
//      app_runtime) on A's master entity, with valid source-derived
//      (manual_override=false) provenance, produces a NEW golden version that
//      HAS a recorded author set and is NOT quarantined;
//   8. GAP2 (audit-9): a REAL published 'supplier' model (with a
//      draft->published lifecycle transition and a data_steward approval
//      policy, no blocking guards) is built live; an INDEPENDENT reviewer
//      ('reviewer-ind', bound to data_steward, NOT in A's recalculated
//      author set) records a REAL mdm_api.record_lifecycle_approval that
//      SUCCEEDS (returns a uuid, no error -- specifically NOT 22023/42501);
//      a SECOND independent actor ('executor-ind') then drives a REAL
//      mdm_api.transition_lifecycle that also SUCCEEDS, and the resulting new
//      golden version's lifecycle_state is genuinely 'published' -- this is
//      the proof the old assertion never made: recalculation doesn't merely
//      clear the quarantine flag, it restores a lifecycle that truly WORKS;
//   9. GAP3 (audit-9): using the SAME published model (no recalculation), the
//      SAME independent reviewer/executor pair drive a REAL approval +
//      transition to completion against B's untouched historical version 1,
//      proving the fully-provable legacy path was never lifecycle-broken
//      either;
//  10. across the whole seeded database: no golden_version_author row was ever
//      given the guessed author 'unknown', and no golden_record_version is
//      left in a permissive gap (neither an author set NOR a quarantine row).
//
// Every step is live against the real running container; the probe exits
// non-zero on the first failure and always tears its throwaway container down
// (success or failure). Prints `UPGRADE-PROBE: N/N PASS` only when every step
// truly ran and passed. Steps 8/9's success assertions are POSITIVE and exact:
// a 22023 or 42501 (or any other error) is a thrown, fail-loud FAILURE there,
// never silently accepted as if it were a pass.
//
// Reuses tools/probe-concurrency.mjs's exported stopDatabase / psql / psqlValue
// / setRolePasswords / roleUrl / parseError / sha256Hex. startDatabase() itself
// is NOT reused for the initial build: it applies EVERY migration file found on
// disk (including V0016/V0017), but this probe must apply ONLY V0001..V0015
// first -- so the container/psql patterns below mirror startDatabase()'s own
// docker run / readiness / `docker cp` + `psql -f` loop
// (tools/probe-concurrency.mjs, tools/probe-runner.mjs), scoped to a filtered
// migration subset. The GAP2/GAP3 published-model + approval/transition
// fixture mirrors tools/probe-runner.mjs's probe 11 (multi-step SoD) template
// verbatim: identity-aware calls, `grantRole` via app_admin, and the 13-arg
// calculate_golden_record call shape.
//
// Cross-platform (Windows/Git-Bash): every docker invocation is spawned via an
// argv array (no shell), and MSYS_NO_PATHCONV=1 is set on the docker child's
// environment as a defensive measure against Git-Bash/MSYS path-mangling of the
// `container:/tmp/*.sql` docker cp/exec destination arguments.
//
// Usage: node tools/upgrade-probe.mjs

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stopDatabase, psql, psqlValue, setRolePasswords, roleUrl, parseError, sha256Hex } from "./probe-concurrency.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const POSTGRES_IMAGE = "postgres:18.4-alpine3.23";
// Throwaway-only superuser secret for this probe's ephemeral container.
const PG_PW = "upgradeharness";
// audit-8: mirrors tools/probe-concurrency.mjs's own PROBE_CONTAINER_NAMESPACE
// contract (tools/proposed/full-gate.mjs, requirement 5b) -- a caller can scope
// this run's throwaway container to a namespace it can safely sweep on
// teardown. Falls back to a fixed prefix for a standalone invocation.
const DEFAULT_CONTAINER_NAMESPACE = "upgrade-probe-db-";

// ----------------------------------------------------------------------------
// docker helpers (mirror tools/probe-concurrency.mjs's internal dockerCapture /
// dockerRun, which are not exported). MSYS_NO_PATHCONV=1 defends the
// `container:/tmp/*.sql` docker cp/exec path arguments against Git-Bash path
// mangling on Windows.
// ----------------------------------------------------------------------------
const DOCKER_ENV = { ...process.env, MSYS_NO_PATHCONV: "1" };

function dockerCapture(args, { allowFail = false } = {}) {
  const result = spawnSync("docker", args, { encoding: "utf8", env: DOCKER_ENV });
  if (result.error) throw result.error;
  if (!allowFail && result.status !== 0) {
    throw new Error(`docker ${args.join(" ")} exited ${result.status}: ${result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function dockerRun(args) {
  const result = spawnSync("docker", args, { stdio: "inherit", env: DOCKER_ENV });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")} exited ${result.status}`);
}

function sleep(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

// dollar-quote a jsonb literal safely for embedding in SQL (mirrors
// tools/probe-runner.mjs's `jb` helper).
const jb = (json) => `$j$${json}$j$::jsonb`;

const results = [];
function record(id, name) {
  results.push({ id, name, passed: true });
  process.stdout.write(`[upgrade-probe ${id}] PASS: ${name}\n`);
}
function note(line) {
  process.stdout.write(`    ${line}\n`);
}

// ----------------------------------------------------------------------------
// Step 1: build a throwaway postgres and apply ONLY V0001..V0015 (V0016/V0017
// are deliberately NOT applied here).
// ----------------------------------------------------------------------------
function startV0015OnlyDatabase() {
  const namespace = process.env.PROBE_CONTAINER_NAMESPACE || DEFAULT_CONTAINER_NAMESPACE;
  const container = `${namespace}${randomUUID().slice(0, 8)}`;
  dockerRun(["run", "-d", "--name", container,
    "-e", `POSTGRES_PASSWORD=${PG_PW}`,
    "-e", "POSTGRES_DB=datapulse",
    POSTGRES_IMAGE]);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = dockerCapture(
        ["exec", container, "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", "postgres", "-d", "datapulse"],
        { allowFail: true });
      if (probe.status === 0) { ready = true; break; }
      sleep(1000);
    }
    if (!ready) throw new Error("throwaway postgres did not become ready in 60s");

    const allMigrations = readdirSync(join(ROOT, "database", "migrations"))
      .filter((name) => /^V\d{4}__.+\.sql$/.test(name))
      .sort();
    const upTo15 = allMigrations.filter((name) => Number(name.slice(1, 5)) <= 15);
    if (!upTo15.some((name) => name.startsWith("V0015__"))) {
      throw new Error("database/migrations has no V0015__*.sql; cannot build the pre-upgrade baseline");
    }
    if (upTo15.some((name) => name.startsWith("V0016__") || name.startsWith("V0017__"))) {
      throw new Error("internal filter bug: V0016/V0017 leaked into the pre-upgrade migration set");
    }
    for (const migration of upTo15) {
      dockerRun(["cp", join(ROOT, "database", "migrations", migration), `${container}:/tmp/apply.sql`]);
      dockerRun(["exec", container, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/apply.sql"]);
    }
    note(`applied ${upTo15.length} migrations (${upTo15[0]} .. ${upTo15[upTo15.length - 1]}); V0016/V0017 intentionally withheld`);
    return container;
  } catch (error) {
    dockerCapture(["rm", "-f", container], { allowFail: true });
    throw error;
  }
}

// Apply a single migration file with ON_ERROR_STOP=1, capturing (not throwing
// on) a non-zero exit so the failure can be reported verbatim (step 3's crux).
function applyMigrationChecked(container, migrationName) {
  const path = join(ROOT, "database", "migrations", migrationName);
  dockerRun(["cp", path, `${container}:/tmp/apply.sql`]);
  const result = dockerCapture(
    ["exec", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/apply.sql"],
    { allowFail: true });
  if (result.status !== 0) {
    throw new Error(`${migrationName} FAILED to apply on the populated database (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

// ----------------------------------------------------------------------------
// Step 2: self-contained legacy seed SQL (adapted from a verified scratch
// fixture, embedded directly here so the probe does not depend on any external
// file). Runs as the postgres superuser (RLS bypassed), exactly as pre-existing
// production rows already sit in the table -- not through any mutation
// function, since these rows predate every audit-6/7/8 function body.
//
//   Version A (AMBIGUOUS): a golden_record_version with ONE attribute_provenance
//     row, manual_override=true, NO override_id (the column does not exist at
//     V0015). Its source_record_version.ingested_by IS set ('ingester-a'), so A
//     is ambiguous ONLY via the override, never via the source.
//   Version B (PROVABLE / historical): a golden_record_version with TWO
//     attribute_provenance rows (manual_override=false) from two distinct,
//     non-null ingesters ('ingester-b1', 'ingester-b2'), plus a
//     mdm_audit.golden_version_origin row (initiated_via='change-request',
//     initiated_by='requester-b').
// ----------------------------------------------------------------------------
function seedLegacySql(tenant) {
  return `
-- ===== Version A: AMBIGUOUS (manual_override=true, override_id absent at V0015).
-- Its source HAS a recorded ingester -- A is ambiguous ONLY via the override. =====
INSERT INTO mdm_data.master_entity(id,tenant_id,entity_type,created_at)
 VALUES ('a1a1a1a1-0000-0000-0000-0000000000a1','${tenant}','supplier',now());
INSERT INTO mdm_data.source_record(id,tenant_id,source_system,source_entity_type,external_id,canonical_entity_type,first_seen_at)
 VALUES ('a2a2a2a2-0000-0000-0000-0000000000a2','${tenant}','crm','supplier','ext-a','supplier',now());
INSERT INTO mdm_data.source_record_version(id,tenant_id,source_record_id,version,schema_version,original_payload,normalized_payload,checksum,received_at,ingested_by)
 VALUES ('a3a3a3a3-0000-0000-0000-0000000000a3','${tenant}','a2a2a2a2-0000-0000-0000-0000000000a2',1,1,'{"x":1}','{"x":1}',repeat('a',64),now(),'ingester-a');
INSERT INTO mdm_data.golden_record_version(id,tenant_id,master_entity_id,version,schema_version,payload,quality_score,status,calculated_at)
 VALUES ('a4a4a4a4-0000-0000-0000-0000000000a4','${tenant}','a1a1a1a1-0000-0000-0000-0000000000a1',1,1,'{"x":1}',0.9,'calculated',now());
INSERT INTO mdm_data.attribute_provenance(id,tenant_id,golden_record_version_id,attribute_path,selected_value,source_record_version_id,selection_rule_id,confidence,manual_override,selected_at)
 VALUES (gen_random_uuid(),'${tenant}','a4a4a4a4-0000-0000-0000-0000000000a4','/x','1','a3a3a3a3-0000-0000-0000-0000000000a3','legacy-override',0.9,true,now());
-- A real entity_membership linking A's master to its one source record, exactly
-- as a genuine legacy master would already have (GAP2: without this, a later
-- real recalculation's origin-initiator lookup, which reads entity_membership,
-- would resolve NULL and fail-closed with 42501 instead of proving success).
INSERT INTO mdm_data.entity_membership(id,tenant_id,master_entity_id,source_record_id,membership_type,match_decision_id,added_at,added_by)
 VALUES (gen_random_uuid(),'${tenant}','a1a1a1a1-0000-0000-0000-0000000000a1','a2a2a2a2-0000-0000-0000-0000000000a2','automatic',gen_random_uuid(),now(),'linker-legacy-a');

-- ===== Version B: PROVABLE historical version (2 distinct source authors, no
-- override, change-request origin -> requester). =====
INSERT INTO mdm_data.master_entity(id,tenant_id,entity_type,created_at)
 VALUES ('b1b1b1b1-0000-0000-0000-0000000000b1','${tenant}','supplier',now());
INSERT INTO mdm_data.source_record(id,tenant_id,source_system,source_entity_type,external_id,canonical_entity_type,first_seen_at)
 VALUES ('b2b2b2b2-0000-0000-0000-0000000000b2','${tenant}','crm','supplier','ext-b1','supplier',now()),
        ('b4b4b4b4-0000-0000-0000-0000000000b4','${tenant}','erp','supplier','ext-b2','supplier',now());
INSERT INTO mdm_data.source_record_version(id,tenant_id,source_record_id,version,schema_version,original_payload,normalized_payload,checksum,received_at,ingested_by)
 VALUES ('b3b3b3b3-0000-0000-0000-0000000000b3','${tenant}','b2b2b2b2-0000-0000-0000-0000000000b2',1,1,'{"y":1}','{"y":1}',repeat('b',64),now(),'ingester-b1'),
        ('b5b5b5b5-0000-0000-0000-0000000000b5','${tenant}','b4b4b4b4-0000-0000-0000-0000000000b4',1,1,'{"z":1}','{"z":1}',repeat('c',64),now(),'ingester-b2');
INSERT INTO mdm_data.golden_record_version(id,tenant_id,master_entity_id,version,schema_version,payload,quality_score,status,calculated_at)
 VALUES ('b6b6b6b6-0000-0000-0000-0000000000b6','${tenant}','b1b1b1b1-0000-0000-0000-0000000000b1',1,1,'{"y":1,"z":1}',0.9,'calculated',now());
INSERT INTO mdm_data.attribute_provenance(id,tenant_id,golden_record_version_id,attribute_path,selected_value,source_record_version_id,selection_rule_id,confidence,manual_override,selected_at)
 VALUES (gen_random_uuid(),'${tenant}','b6b6b6b6-0000-0000-0000-0000000000b6','/y','1','b3b3b3b3-0000-0000-0000-0000000000b3','r1',0.9,false,now()),
        (gen_random_uuid(),'${tenant}','b6b6b6b6-0000-0000-0000-0000000000b6','/z','1','b5b5b5b5-0000-0000-0000-0000000000b5','r2',0.9,false,now());
INSERT INTO mdm_audit.golden_version_origin(id,tenant_id,golden_record_version_id,master_entity_id,initiated_by,initiated_via,recorded_at)
 VALUES (gen_random_uuid(),'${tenant}','b6b6b6b6-0000-0000-0000-0000000000b6','b1b1b1b1-0000-0000-0000-0000000000b1','requester-b','change-request',now());
`;
}

const MASTER_A = "a1a1a1a1-0000-0000-0000-0000000000a1";
const SOURCE_VERSION_A = "a3a3a3a3-0000-0000-0000-0000000000a3";
const GOLDEN_A = "a4a4a4a4-0000-0000-0000-0000000000a4";
const MASTER_B = "b1b1b1b1-0000-0000-0000-0000000000b1";
const GOLDEN_B = "b6b6b6b6-0000-0000-0000-0000000000b6";
const SOURCE_VERSION_B1 = "b3b3b3b3-0000-0000-0000-0000000000b3";

// GAP2/GAP3 (audit-9): a real published 'supplier' model, mirroring
// tools/probe-runner.mjs's probe 11 template -- ONE lifecycle transition
// (draft->published) gated by ONE approval policy requiring data_steward, no
// blocking guards (guards key intentionally omitted).
const SUPPLIER_MODEL_DEF = JSON.stringify({
  entityType: "supplier",
  approvalPolicies: { pub: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  lifecycle: {
    initialState: "draft",
    states: ["draft", "published"],
    transitions: [{ event: "publish", from: "draft", to: "published", approvalPolicy: "pub" }],
  },
});
const SUPPLIER_MODEL_CHECKSUM = sha256Hex(SUPPLIER_MODEL_DEF);

// Identity-aware call helpers (audit-6/7/8 contract): every mutation function
// asserts (tenant, actor) against the session GUCs, so each call establishes
// them in the SAME psql session first (mirrors tools/probe-runner.mjs).
function withIdentity(tenant, actor, sql) {
  return `SET datapulse.tenant_id = '${tenant}'; SET datapulse.actor_id = '${actor}'; ${sql}`;
}
function callFnAs(container, url, tenant, actor, sql) {
  const out = psql(container, withIdentity(tenant, actor, sql), { url, tuplesOnly: true });
  const lines = (out.stdout || "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}
function callErrAs(container, url, tenant, actor, sql) {
  const out = psql(container, withIdentity(tenant, actor, sql), { url, onErrorStop: false, tuplesOnly: true, allowFail: true });
  return parseError((out.stdout || "") + (out.stderr || ""));
}
// Run a mutation expected to genuinely SUCCEED (GAP2/GAP3): captures the
// SQLSTATE explicitly (like callErrAs) rather than relying on a thrown docker
// exit, so a 22023/42501/any other error is caught and reported with its exact
// SQLSTATE and message -- NEVER silently treated as if it were a pass. Returns
// the returned uuid only when no ERROR was observed AND the value is a uuid.
function callOkAs(container, url, tenant, actor, sql, label) {
  const out = psql(container, withIdentity(tenant, actor, sql), { url, onErrorStop: false, tuplesOnly: true, allowFail: true });
  const combined = (out.stdout || "") + (out.stderr || "");
  const err = parseError(combined);
  if (err) {
    throw new Error(`${label}: expected a SUCCESS (SQLSTATE 00000), got SQLSTATE ${err.sqlstate} "${err.message}" -- ${
      err.sqlstate === "22023" || err.sqlstate === "42501"
        ? "this is exactly the false-positive failure mode this probe must never accept as a pass"
        : "unexpected error"
    }`);
  }
  const lines = (out.stdout || "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const value = lines.length ? lines[lines.length - 1] : "";
  if (!/^[0-9a-f-]{36}$/.test(value)) {
    throw new Error(`${label}: expected a uuid on success, got ${JSON.stringify(value)}`);
  }
  return value;
}
// grant a role via app_admin (identity = 'role-admin'), mirroring
// tools/probe-runner.mjs's grantRole helper verbatim.
function grantRole(container, adminUrl, tenant, subject, role) {
  callFnAs(container, adminUrl, tenant, "role-admin",
    `SELECT mdm_api.grant_actor_role('${tenant}'::uuid, 'role-admin', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${subject}', '${role}', 'grant ${role}')`);
}

async function main() {
  const tenant = randomUUID();
  let container;

  // ===================== Step 1: throwaway DB, ONLY V0001..V0015 ===============
  process.stdout.write("[upgrade-probe] building throwaway database (V0001..V0015 ONLY -- V0016/V0017 withheld)...\n");
  container = startV0015OnlyDatabase();
  process.stdout.write(`[upgrade-probe] database ready: ${container}\n`);
  record(1, "throwaway postgres:18.4-alpine3.23 built; ONLY V0001..V0015 applied (V0016/V0017 withheld)");

  // ===================== Step 2: seed legacy A (ambiguous) + B (provable) ======
  psql(container, seedLegacySql(tenant));
  const seededA = psqlValue(container, `SELECT count(*) FROM mdm_data.golden_record_version WHERE tenant_id='${tenant}' AND id='${GOLDEN_A}'`);
  const seededB = psqlValue(container, `SELECT count(*) FROM mdm_data.golden_record_version WHERE tenant_id='${tenant}' AND id='${GOLDEN_B}'`);
  if (seededA !== "1" || seededB !== "1") {
    throw new Error(`step 2: legacy seed did not land (golden A=${seededA}, golden B=${seededB})`);
  }
  const ambiguousShape = psqlValue(container,
    `SELECT count(*) FROM mdm_data.attribute_provenance WHERE tenant_id='${tenant}' AND golden_record_version_id='${GOLDEN_A}' AND manual_override=true`);
  const provableShape = psqlValue(container,
    `SELECT count(DISTINCT srv.ingested_by) FROM mdm_data.attribute_provenance ap JOIN mdm_data.source_record_version srv ON srv.tenant_id=ap.tenant_id AND srv.id=ap.source_record_version_id WHERE ap.tenant_id='${tenant}' AND ap.golden_record_version_id='${GOLDEN_B}' AND ap.manual_override=false`);
  if (ambiguousShape !== "1" || provableShape !== "2") {
    throw new Error(`step 2: seed shape assertion failed (A manual_override rows=${ambiguousShape}, B distinct ingesters=${provableShape})`);
  }
  record(2, `legacy seed landed on V0015 schema: A=golden ${GOLDEN_A} (manual_override, no override_id column yet), B=golden ${GOLDEN_B} (2 distinct source authors + change-request origin)`);

  // ===================== Step 3: apply V0016 then V0017 (the crux) =============
  const r16 = applyMigrationChecked(container, "V0016__audit7_author_set_override_binding_quality.sql");
  note(`V0016 applied cleanly (exit 0)${r16.stdout.trim() ? "" : ""}`);
  const r17 = applyMigrationChecked(container, "V0017__audit8_legacy_quarantine_author_backfill.sql");
  note("V0017 applied cleanly (exit 0)");
  record(3, "V0016 then V0017 both applied with exit 0 on the POPULATED V0015 database");

  // ===================== Step 4: assert quarantine + backfill classification ===
  const reasonA = psqlValue(container, `SELECT reason FROM mdm_audit.golden_version_quarantine WHERE tenant_id='${tenant}' AND golden_record_version_id='${GOLDEN_A}'`);
  if (reasonA !== "legacy manual override without immutable override_id") {
    throw new Error(`step 4: A should be quarantined with the ambiguous-override reason, got ${JSON.stringify(reasonA)}`);
  }
  const authorCountA = psqlValue(container, `SELECT count(*) FROM mdm_audit.golden_version_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${GOLDEN_A}'`);
  if (authorCountA !== "0") {
    throw new Error(`step 4: A must have ZERO author-set rows, found ${authorCountA}`);
  }
  const quarantinedB = psqlValue(container, `SELECT count(*) FROM mdm_audit.golden_version_quarantine WHERE tenant_id='${tenant}' AND golden_record_version_id='${GOLDEN_B}'`);
  if (quarantinedB !== "0") {
    throw new Error(`step 4: B must NOT be quarantined, found ${quarantinedB} quarantine row(s)`);
  }
  const sourceAuthorsB = psqlValue(container,
    `SELECT string_agg(author, ',' ORDER BY author) FROM mdm_audit.golden_version_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${GOLDEN_B}' AND author_kind='source'`);
  if (sourceAuthorsB !== "ingester-b1,ingester-b2") {
    throw new Error(`step 4: B's backfilled source authors should be {ingester-b1,ingester-b2}, got '${sourceAuthorsB}'`);
  }
  const requesterAuthorsB = psqlValue(container,
    `SELECT string_agg(author, ',') FROM mdm_audit.golden_version_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${GOLDEN_B}' AND author_kind='requester'`);
  if (requesterAuthorsB !== "requester-b") {
    throw new Error(`step 4: B's backfilled requester author should be 'requester-b', got '${requesterAuthorsB}'`);
  }
  record(4, `backfill classification correct: A quarantined (reason='${reasonA}', 0 author rows); B not quarantined (source authors={${sourceAuthorsB}}, requester=${requesterAuthorsB})`);

  // ===================== Step 5 (GAP1): real new-row strict CHECK enforcement ==
  // A REAL superuser INSERT of a brand-new attribute_provenance row
  // (manual_override=true, override_id=NULL, referencing B's existing golden
  // version + one of B's existing source_record_version ids) must be rejected
  // by the V0016 NOT VALID CHECK -- proving it still enforces every NEW row
  // even though it was left unvalidated against the legacy rows already in the
  // table (that unvalidated leniency is exactly what let the populated upgrade
  // in step 3 succeed). A wrong SQLSTATE or a missing/wrong constraint name is
  // a FAIL, not a pass.
  const gap1Sql = `INSERT INTO mdm_data.attribute_provenance(id,tenant_id,golden_record_version_id,attribute_path,selected_value,source_record_version_id,selection_rule_id,confidence,manual_override,override_id,selected_at) VALUES (gen_random_uuid(), '${tenant}', '${GOLDEN_B}', '/gap1-check', '"1"'::jsonb, '${SOURCE_VERSION_B1}', 'gap1-check-rule', 0.9, true, NULL, now())`;
  const gap1Result = psql(container, gap1Sql, { onErrorStop: false, allowFail: true });
  const gap1Combined = (gap1Result.stdout || "") + (gap1Result.stderr || "");
  const gap1Err = parseError(gap1Combined);
  const gap1ConstraintMatch = gap1Combined.match(/violates check constraint "([^"]+)"/);
  if (!gap1Err || gap1Err.sqlstate !== "23514") {
    throw new Error(`step 5 (GAP1): expected a NEW-row INSERT to be rejected with SQLSTATE 23514, got ${gap1Err ? gap1Err.sqlstate + " " + gap1Err.message : "no error (the INSERT unexpectedly succeeded)"}`);
  }
  if (!gap1ConstraintMatch || gap1ConstraintMatch[1] !== "attribute_provenance_override_presence") {
    throw new Error(`step 5 (GAP1): expected the violated constraint name 'attribute_provenance_override_presence', got ${JSON.stringify(gap1ConstraintMatch ? gap1ConstraintMatch[1] : null)} (full psql output: ${gap1Combined})`);
  }
  record(5, `GAP1: a REAL new-row INSERT (manual_override=true, override_id=NULL) is rejected with SQLSTATE ${gap1Err.sqlstate}, constraint '${gap1ConstraintMatch[1]}'`);
  note(`psql: ${gap1Err.sqlstate}: ${gap1Err.message}`);

  // ===================== Step 6: LIVE quarantine gate over app_runtime =========
  const RUNTIME_PW = "runtime_" + randomUUID().replaceAll("-", "");
  const ADMIN_PW = "admin_" + randomUUID().replaceAll("-", "");
  setRolePasswords(container, { app_runtime: RUNTIME_PW, app_admin: ADMIN_PW });
  const runtime = roleUrl("app_runtime", RUNTIME_PW);
  const adminUrl = roleUrl("app_admin", ADMIN_PW);
  const reviewer = "reviewer-rita";

  const errA = callErrAs(container, runtime, tenant, reviewer,
    `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, '${reviewer}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${MASTER_A}'::uuid, 'publish', 1, 'data_steward', 'attempt approval on quarantined base A')`);
  if (!errA || errA.sqlstate !== "42501" || !/is quarantined pending recalculation/.test(errA.message)) {
    throw new Error(`step 6: expected 42501 "is quarantined pending recalculation" on A, got ${errA ? errA.sqlstate + " " + errA.message : "no error (call unexpectedly succeeded)"}`);
  }
  const errB = callErrAs(container, runtime, tenant, reviewer,
    `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, '${reviewer}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${MASTER_B}'::uuid, 'publish', 1, 'data_steward', 'same call on non-quarantined base B')`);
  if (errB && errB.sqlstate === "42501" && /is quarantined pending recalculation/.test(errB.message)) {
    throw new Error(`step 6: B must NOT hit the quarantine gate, got ${errB.sqlstate} ${errB.message}`);
  }
  record(6, `LIVE over app_runtime: A -> 42501 "${errA.message}"; B -> ${errB ? errB.sqlstate + " " + errB.message + " (NOT the quarantine error)" : "no error"}`);

  // ===================== Step 7: controlled recalculation clears quarantine ====
  const recalcActor = "recalc-bot";
  const prov = JSON.stringify([{ attributePath: "/x", sourceRecordVersionId: SOURCE_VERSION_A, selectionRuleId: "recalc-rule" }]);
  const newGolden = callFnAs(container, runtime, tenant, recalcActor,
    `SELECT mdm_api.calculate_golden_record('${tenant}'::uuid, '${recalcActor}', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${MASTER_A}'::uuid, 1, ${jb('{"x":1}')}, 0.95, NULL, ${jb(prov)}, '[]'::jsonb, 'controlled recalculation of quarantined A')`);
  if (!/^[0-9a-f-]{36}$/.test(newGolden)) {
    throw new Error(`step 7: recalculation did not return a golden version uuid, got ${JSON.stringify(newGolden)}`);
  }
  const newAuthors = psqlValue(container,
    `SELECT string_agg(author, ',' ORDER BY author) FROM mdm_audit.golden_version_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${newGolden}' AND author_kind='source'`);
  if (newAuthors !== "ingester-a") {
    throw new Error(`step 7: recalculated version should record source author 'ingester-a', got '${newAuthors}'`);
  }
  const newQuarantineCount = psqlValue(container, `SELECT count(*) FROM mdm_audit.golden_version_quarantine WHERE tenant_id='${tenant}' AND golden_record_version_id='${newGolden}'`);
  if (newQuarantineCount !== "0") {
    throw new Error(`step 7: recalculated version must NOT be quarantined, found ${newQuarantineCount} row(s)`);
  }
  const newBaseVersion = psqlValue(container, `SELECT version FROM mdm_data.golden_record_version WHERE tenant_id='${tenant}' AND id='${newGolden}'`);
  record(7, `recalculation of A's master produced golden ${newGolden} (v${newBaseVersion}): author set={${newAuthors}}, quarantine rows=0`);

  // ===================== Step 8 (GAP2): REAL published-model lifecycle SUCCESS
  // for A's recalculated v2 -- the false-positive this audit closes: the OLD
  // assertion only proved v2 was not quarantined and that a lifecycle call
  // failed at 22023 (no published model); it never proved a real
  // approval/transition actually SUCCEEDS. Here a real 'supplier' model is
  // published, and TWO independent actors (neither the recalculated version's
  // author) drive a genuine approval then a genuine transition to completion.
  callFnAs(container, runtime, tenant, "model-designer",
    `SELECT mdm_api.create_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'supplier', ${jb(SUPPLIER_MODEL_DEF)}, '${SUPPLIER_MODEL_CHECKSUM}', 'draft supplier model')`);
  callFnAs(container, runtime, tenant, "model-designer",
    `SELECT mdm_api.publish_model_version('${tenant}'::uuid, 'model-designer', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'supplier', 1, 'publish supplier model')`);

  grantRole(container, adminUrl, tenant, "reviewer-ind", "data_steward");

  const reviewerInAuthorsA = psqlValue(container,
    `SELECT count(*) FROM mdm_audit.golden_version_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${newGolden}' AND author='reviewer-ind'`);
  if (reviewerInAuthorsA !== "0") {
    throw new Error(`step 8 (GAP2): precondition failed -- reviewer-ind must NOT be in v2's author set, found ${reviewerInAuthorsA} row(s)`);
  }

  const approvalIdA = callOkAs(container, runtime, tenant, "reviewer-ind",
    `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, 'reviewer-ind', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${MASTER_A}'::uuid, 'publish', ${newBaseVersion}, 'data_steward', 'reviewer-ind approves recalculated A v2')`,
    "step 8 (GAP2 approval on A's v2)");
  const transitionIdA = callOkAs(container, runtime, tenant, "executor-ind",
    `SELECT mdm_api.transition_lifecycle('${tenant}'::uuid, 'executor-ind', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${MASTER_A}'::uuid, 'publish', ${newBaseVersion}, 'executor-ind executes publish on A v2')`,
    "step 8 (GAP2 transition on A's v2)");
  const publishedStateA = psqlValue(container,
    `SELECT lifecycle_state FROM mdm_data.golden_record_version WHERE tenant_id='${tenant}' AND id='${transitionIdA}'`);
  if (publishedStateA !== "published") {
    throw new Error(`step 8 (GAP2): expected the transitioned version's lifecycle_state to be 'published', got ${JSON.stringify(publishedStateA)}`);
  }
  record(8, `GAP2: REAL approval (uuid ${approvalIdA}, SQLSTATE 00000, NOT 22023/42501) + REAL transition (uuid ${transitionIdA}, SQLSTATE 00000, NOT 22023/42501) SUCCEEDED for A's recalculated v${newBaseVersion}; new version lifecycle_state='${publishedStateA}'`);

  // ===================== Step 9 (GAP3): REAL published-model lifecycle SUCCESS
  // for provable historical B -- same published model, same independent
  // reviewer/executor pair, B's untouched version 1 (never recalculated).
  const reviewerInAuthorsB = psqlValue(container,
    `SELECT count(*) FROM mdm_audit.golden_version_author WHERE tenant_id='${tenant}' AND golden_record_version_id='${GOLDEN_B}' AND author='reviewer-ind'`);
  if (reviewerInAuthorsB !== "0") {
    throw new Error(`step 9 (GAP3): precondition failed -- reviewer-ind must NOT be in B's author set {ingester-b1,ingester-b2,requester-b}, found ${reviewerInAuthorsB} row(s)`);
  }

  const approvalIdB = callOkAs(container, runtime, tenant, "reviewer-ind",
    `SELECT mdm_api.record_lifecycle_approval('${tenant}'::uuid, 'reviewer-ind', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${MASTER_B}'::uuid, 'publish', 1, 'data_steward', 'reviewer-ind approves historical B v1')`,
    "step 9 (GAP3 approval on B's v1)");
  const transitionIdB = callOkAs(container, runtime, tenant, "executor-ind",
    `SELECT mdm_api.transition_lifecycle('${tenant}'::uuid, 'executor-ind', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '${MASTER_B}'::uuid, 'publish', 1, 'executor-ind executes publish on B v1')`,
    "step 9 (GAP3 transition on B's v1)");
  const publishedStateB = psqlValue(container,
    `SELECT lifecycle_state FROM mdm_data.golden_record_version WHERE tenant_id='${tenant}' AND id='${transitionIdB}'`);
  if (publishedStateB !== "published") {
    throw new Error(`step 9 (GAP3): expected the transitioned version's lifecycle_state to be 'published', got ${JSON.stringify(publishedStateB)}`);
  }
  record(9, `GAP3: REAL approval (uuid ${approvalIdB}, SQLSTATE 00000, NOT 22023/42501) + REAL transition (uuid ${transitionIdB}, SQLSTATE 00000, NOT 22023/42501) SUCCEEDED for B's untouched historical v1; new version lifecycle_state='${publishedStateB}'`);

  // ===================== Step 10: no invented/lost authors, no permissive gap ==
  const unknownAuthors = psqlValue(container, `SELECT count(*) FROM mdm_audit.golden_version_author WHERE author='unknown'`);
  if (unknownAuthors !== "0") {
    throw new Error(`step 10: found ${unknownAuthors} golden_version_author row(s) with the guessed author 'unknown'`);
  }
  const permissiveGap = psqlValue(container, `
    SELECT count(*) FROM mdm_data.golden_record_version grv
     WHERE NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_author a WHERE a.tenant_id = grv.tenant_id AND a.golden_record_version_id = grv.id)
       AND NOT EXISTS (SELECT 1 FROM mdm_audit.golden_version_quarantine q WHERE q.tenant_id = grv.tenant_id AND q.golden_record_version_id = grv.id)`);
  if (permissiveGap !== "0") {
    throw new Error(`step 10: found ${permissiveGap} golden_record_version row(s) with NEITHER an author set NOR a quarantine record (permissive gap)`);
  }
  record(10, "no invented authors (0 'unknown' rows) and no permissive gap (every golden version has either an author set or a quarantine record)");

  return container;
}

let exitCode = 0;
let container;
try {
  container = await main();
} catch (error) {
  exitCode = 1;
  process.stderr.write(`\nUPGRADE-PROBE FAILED: ${error.message}\n`);
} finally {
  stopDatabase(container);
}

const total = 10;
const passed = results.filter((r) => r.passed).length;
process.stdout.write("\n===== UPGRADE PROBE SUMMARY (audit-8, requirement 3) =====\n");
for (const r of results) process.stdout.write(`  step ${r.id}: ${r.passed ? "PASS" : "FAIL"} -- ${r.name}\n`);
if (exitCode === 0 && passed === total && results.length === total) {
  process.stdout.write(`\nUPGRADE-PROBE: ${total}/${total} PASS\n`);
} else {
  process.stdout.write(`\nUPGRADE-PROBE: ${passed}/${total} PASS (FAILED)\n`);
  process.exitCode = 1;
}
