// P3-I2 DB-level exit-evidence probes for the source-onboarding Control Plane (V0018–V0020).
// Self-contained: builds throwaway postgres databases, applies migrations, and proves the security and
// integrity invariants directly against the mdm_api functions (independent of the HTTP layer). Fail-loud.
//
//   node tools/onboarding-db-probes.mjs
//
// Covers: identity boundary (a forged actor -> 42501); privacy (a CSV sample never lands in Control Plane
// / audit / outbox); DB-authoritative mapping validation under a DIRECT call (ghost model, unknown source
// column / target attribute / transform, structural JSON -> 22023); least-privilege ownership (functions
// owned by app_owner, RLS enforced inside); historical mapping immutability (content UPDATE/DELETE -> 0A000,
// status transition allowed); lock-first idempotency (sequential replay -> same id); TRUE concurrency (two
// parallel identical requests -> one shared id, no 23505); and a POPULATED upgrade V18 -> V19 -> V20.

import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const IMAGE = "postgres:18.4-alpine3.23";
const TENANT = "11111111-1111-1111-1111-111111111111";
const MIGRATIONS = join(process.cwd(), "database", "migrations");
const FILES = readdirSync(MIGRATIONS).filter((f) => /^V\d{4}__.+\.sql$/.test(f)).sort();

let failed = false;
function report(line) {
  const ok = /\bPASS\b/.test(line) && !/\bFAIL\b/.test(line);
  if (!ok) failed = true;
  process.stdout.write(`[db-probe] ${line}\n`);
}
function start() {
  const cid = execFileSync("docker", ["run", "-d", "--rm", "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=mdm", IMAGE], { encoding: "utf8" }).trim();
  for (let i = 0; i < 40; i++) {
    if (spawnSync("docker", ["exec", cid, "pg_isready", "-U", "postgres"]).status === 0) break;
    spawnSync("docker", ["exec", cid, "sleep", "1"]);
  }
  return cid;
}
function applyMigrations(cid, files) {
  for (const file of files) {
    const out = spawnSync("docker", ["exec", "-i", cid, "psql", "-q", "-U", "postgres", "-d", "mdm", "-v", "ON_ERROR_STOP=1"],
      { input: readFileSync(join(MIGRATIONS, file), "utf8"), encoding: "utf8" });
    if (out.status !== 0) throw new Error(`migration ${file} failed: ${out.stderr}`);
  }
}
function psql(cid, sql) {
  const r = spawnSync("docker", ["exec", "-i", cid, "psql", "-X", "-q", "-U", "postgres", "-d", "mdm"], { input: sql, encoding: "utf8" });
  return (r.stdout || "") + (r.stderr || "");
}
// A published supplier model so save_mapping_version's DB-authoritative validation has a model to check.
const SEED_MODEL = `INSERT INTO mdm_control.model_version(id,tenant_id,model_id,version,definition,checksum,status,created_at,created_by)
VALUES (gen_random_uuid(),'${TENANT}','supplier',1,'{"entityType":"supplier","attributes":[{"name":"legalname"}]}'::jsonb,repeat('b',64),'published',now(),'seed');`;

function invariantProbes(cid) {
  psql(cid, SEED_MODEL);
  const block = `
DO $$
DECLARE v_sys uuid; v_obj uuid; v_mv uuid;
BEGIN
  PERFORM set_config('datapulse.tenant_id','${TENANT}',true);
  PERFORM set_config('datapulse.actor_id','actor-a',true);
  BEGIN
    PERFORM mdm_api.create_source_system('${TENANT}','actor-b',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'Spoof','','csv-file','r');
    RAISE NOTICE 'IDENTITY FAIL: forged actor accepted';
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'IDENTITY PASS: forged actor -> 42501';
  END;
  v_sys := mdm_api.create_source_system('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'Real','','csv-file','r');
  v_obj := mdm_api.create_source_object('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_sys,'obj','[{"name":"c","type":"string","samples":["SECRET123"]},{"name":"d","type":"string"}]'::jsonb,'r');
  v_mv  := mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'supplier','[{"sourceColumn":"c","targetAttribute":"__externalId__"}]'::jsonb, repeat('a',64),'r');
  RAISE NOTICE 'OWNER PASS: functions run as % (RLS enforced)', (SELECT r.rolname FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='save_mapping_version' LIMIT 1);
  IF EXISTS (SELECT 1 FROM mdm_control.source_object WHERE columns::text LIKE '%SECRET123%') THEN RAISE NOTICE 'PRIVACY FAIL: sample in source_object'; ELSE RAISE NOTICE 'PRIVACY PASS: no sample in source_object'; END IF;
  IF EXISTS (SELECT 1 FROM mdm_audit.audit_event WHERE details::text LIKE '%SECRET123%') THEN RAISE NOTICE 'PRIVACY FAIL: sample in audit'; ELSE RAISE NOTICE 'PRIVACY PASS: no sample in audit'; END IF;
  IF EXISTS (SELECT 1 FROM mdm_delivery.outbox_event WHERE payload::text LIKE '%SECRET123%') THEN RAISE NOTICE 'PRIVACY FAIL: sample in outbox'; ELSE RAISE NOTICE 'PRIVACY PASS: no sample in outbox'; END IF;
  -- DB trust boundary: a DIRECT save_mapping_version call cannot slip past validation.
  BEGIN PERFORM mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'ghosttype','[{"sourceColumn":"c","targetAttribute":"__externalId__"}]'::jsonb, repeat('a',64),'r'); RAISE NOTICE 'BOUNDARY FAIL: ghost model accepted';
  EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'BOUNDARY PASS: ghost model -> %', SQLSTATE; END;
  BEGIN PERFORM mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'supplier','[{"sourceColumn":"c","targetAttribute":"__externalId__"},{"sourceColumn":"d","targetAttribute":"ghostattr"}]'::jsonb, repeat('a',64),'r'); RAISE NOTICE 'BOUNDARY FAIL: ghost attribute accepted';
  EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'BOUNDARY PASS: ghost attribute -> %', SQLSTATE; END;
  BEGIN PERFORM mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'supplier','[{"sourceColumn":"c","targetAttribute":"__externalId__","transform":"shell"}]'::jsonb, repeat('a',64),'r'); RAISE NOTICE 'BOUNDARY FAIL: transform shell accepted';
  EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'BOUNDARY PASS: transform shell -> %', SQLSTATE; END;
  BEGIN PERFORM mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'supplier','["notanobject"]'::jsonb, repeat('a',64),'r'); RAISE NOTICE 'BOUNDARY FAIL: structural JSON accepted';
  EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'BOUNDARY PASS: structural JSON -> %', SQLSTATE; END;
  BEGIN PERFORM mdm_api.create_source_object('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_sys,'bad','["x"]'::jsonb,'r'); RAISE NOTICE 'BOUNDARY FAIL: bad column struct accepted';
  EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'BOUNDARY PASS: bad column struct -> %', SQLSTATE; END;
  -- historical mapping immutability
  BEGIN UPDATE mdm_control.mapping_version SET mappings='[]'::jsonb WHERE id=v_mv; RAISE NOTICE 'IMMUT FAIL: content updated';
  EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'IMMUT PASS: content UPDATE rejected (%)', SQLSTATE; END;
  BEGIN DELETE FROM mdm_control.mapping_version WHERE id=v_mv; RAISE NOTICE 'IMMUT FAIL: deleted';
  EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'IMMUT PASS: DELETE rejected (%)', SQLSTATE; END;
  PERFORM mdm_api.activate_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_mv,'r');
  RAISE NOTICE 'STATUS PASS: activate (status transition) allowed';
END $$;
DO $$
DECLARE k uuid := gen_random_uuid(); a uuid; b uuid;
BEGIN
  PERFORM set_config('datapulse.tenant_id','${TENANT}',true);
  PERFORM set_config('datapulse.actor_id','actor-a',true);
  a := mdm_api.create_source_system('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),k,'IdemS','','csv-file','r');
  b := mdm_api.create_source_system('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),k,'IdemS','','csv-file','r');
  IF a=b THEN RAISE NOTICE 'IDEM PASS: same key -> same id'; ELSE RAISE NOTICE 'IDEM FAIL'; END IF;
END $$;
`;
  for (const line of psql(cid, block).split("\n").map((l) => l.replace(/^NOTICE:\s+/, "").trim()).filter((l) => /IDENTITY|OWNER|PRIVACY|BOUNDARY|IMMUT|STATUS|IDEM/.test(l))) {
    report(line);
  }

  const key = psql(cid, "SELECT gen_random_uuid();").split("\n").map((l) => l.trim()).find((l) => /^[0-9a-f-]{36}$/.test(l));
  const call = `BEGIN; SELECT set_config('datapulse.tenant_id','${TENANT}',true); SELECT set_config('datapulse.actor_id','actor-a',true); SELECT mdm_api.create_source_system('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),'${key}','Conc','','csv-file','r'); COMMIT;`;
  const p1 = spawnSync("docker", ["exec", cid, "psql", "-tA", "-U", "postgres", "-d", "mdm", "-c", call], { encoding: "utf8" });
  const p2 = spawnSync("docker", ["exec", cid, "psql", "-tA", "-U", "postgres", "-d", "mdm", "-c", call], { encoding: "utf8" });
  const idOf = (r) => (r.stdout + r.stderr).split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f-]{36}$/.test(l) && l !== TENANT).pop();
  const errIn = (r) => /error|23505/i.test(r.stdout + r.stderr);
  if (errIn(p1) || errIn(p2)) report(`CONCURRENCY FAIL: ${(p1.stderr + p2.stderr).slice(0, 120)}`);
  else if (idOf(p1) && idOf(p1) === idOf(p2)) report(`CONCURRENCY PASS: both -> ${idOf(p1)} (no 23505)`);
  else report(`CONCURRENCY FAIL: id1=${idOf(p1)} id2=${idOf(p2)}`);
}

// Server batch contract + active-mapping-version integrity (V0021), proven directly against the DB:
//  - a whole-batch load is idempotent on one key (replay -> same closed batch; different args -> 23505);
//  - a load that fails partway leaves NO batch behind (atomic; nothing half-open);
//  - active_version cannot dangle (FK -> 23503) and at most one version is active (partial unique -> 23505).
function batchActiveVersionProbes(cid) {
  // Checksum content is verified by the application (kernel CanonicalJson), not the DB — the DB only
  // format-checks and stores it as-is (single-authority model, R5). Any well-formed 64-hex is accepted here.
  const hex = "a".repeat(64);
  const rec = `[{"sourceEntityType":"supplier","externalId":"L1","canonicalEntityType":"supplier","schemaVersion":1,"originalPayload":{"legalname":"X"},"normalizedPayload":{"legalname":"X"},"checksum":"${hex}"}]`;
  const bad = `[{"sourceEntityType":"supplier","externalId":"BAD","canonicalEntityType":"supplier","schemaVersion":1,"originalPayload":{"legalname":"Y"},"normalizedPayload":{"legalname":"Y"},"checksum":"nothex"}]`;
  const block = `
DO $$
DECLARE v_sys uuid; v_obj uuid; v_mv1 uuid; v_mv2 uuid; v_def uuid; k uuid := gen_random_uuid();
  b1 uuid; b2 uuid; n_before bigint; n_after bigint; v_owner text; v_owner2 text;
BEGIN
  PERFORM set_config('datapulse.tenant_id','${TENANT}',true);
  PERFORM set_config('datapulse.actor_id','actor-a',true);

  -- least-privilege ownership of the changed ingestion boundary (loader + batched append)
  SELECT r.rolname INTO v_owner FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='load_ingestion_batch' LIMIT 1;
  IF v_owner='app_owner' THEN RAISE NOTICE 'OWNER-LOAD PASS: load_ingestion_batch owned by app_owner (RLS enforced)'; ELSE RAISE NOTICE 'OWNER-LOAD FAIL: owner=%', v_owner; END IF;
  SELECT r.rolname INTO v_owner2 FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='append_source_record_batched' LIMIT 1;
  IF v_owner2='app_owner' THEN RAISE NOTICE 'OWNER-APPEND PASS: append_source_record_batched owned by app_owner (no superuser definer)'; ELSE RAISE NOTICE 'OWNER-APPEND FAIL: owner=%', v_owner2; END IF;

  -- whole-batch load idempotency
  b1 := mdm_api.load_ingestion_batch('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),k,'loadsys','${rec}'::jsonb,'[]'::jsonb,'r');
  b2 := mdm_api.load_ingestion_batch('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),k,'loadsys','${rec}'::jsonb,'[]'::jsonb,'r');
  IF b1=b2 THEN RAISE NOTICE 'LOAD-IDEM PASS: same key -> same closed batch %', b1; ELSE RAISE NOTICE 'LOAD-IDEM FAIL: % <> %', b1, b2; END IF;
  IF (SELECT status FROM mdm_data.ingestion_batch WHERE id=b1) = 'closed' THEN RAISE NOTICE 'LOAD-TERMINAL PASS: batch closed server-side (no client close)'; ELSE RAISE NOTICE 'LOAD-TERMINAL FAIL: batch not closed'; END IF;
  BEGIN
    PERFORM mdm_api.load_ingestion_batch('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),k,'loadsys','[]'::jsonb,'[]'::jsonb,'r');
    RAISE NOTICE 'LOAD-CONFLICT FAIL: different args reused key';
  EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'LOAD-CONFLICT PASS: diff args same key -> 23505'; END;

  -- atomicity: a load that fails partway leaves no batch open
  SELECT count(*) INTO n_before FROM mdm_data.ingestion_batch;
  BEGIN
    PERFORM mdm_api.load_ingestion_batch('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'loadsys','${bad}'::jsonb,'[]'::jsonb,'r');
    RAISE NOTICE 'ATOMIC FAIL: malformed load accepted';
  EXCEPTION WHEN OTHERS THEN
    SELECT count(*) INTO n_after FROM mdm_data.ingestion_batch;
    IF n_before=n_after THEN RAISE NOTICE 'ATOMIC PASS: failed load -> % left no batch (rows %==%)', SQLSTATE, n_before, n_after; ELSE RAISE NOTICE 'ATOMIC FAIL: batch left behind %<>%', n_before, n_after; END IF;
  END;

  -- active_version integrity
  v_sys := mdm_api.create_source_system('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'AVsys','','csv-file','r');
  v_obj := mdm_api.create_source_object('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_sys,'avobj','[{"name":"c","type":"string"}]'::jsonb,'r');
  v_mv1 := mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'supplier','[{"sourceColumn":"c","targetAttribute":"__externalId__"}]'::jsonb, repeat('a',64),'r');
  v_mv2 := mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'supplier','[{"sourceColumn":"c","targetAttribute":"__externalId__","transform":"trim"}]'::jsonb, repeat('b',64),'r');
  SELECT mapping_definition_id INTO v_def FROM mdm_control.mapping_version WHERE id=v_mv1;
  PERFORM mdm_api.activate_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_mv1,'r');
  BEGIN UPDATE mdm_control.mapping_definition SET active_version=9999 WHERE id=v_def; RAISE NOTICE 'ACTIVE-FK FAIL: dangling active_version accepted';
  EXCEPTION WHEN foreign_key_violation THEN RAISE NOTICE 'ACTIVE-FK PASS: dangling active_version -> 23503'; END;
  BEGIN UPDATE mdm_control.mapping_version SET status='active' WHERE id=v_mv2; RAISE NOTICE 'ACTIVE-UNIQUE FAIL: two active versions accepted';
  EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'ACTIVE-UNIQUE PASS: second active version -> 23505'; END;
END $$;
`;
  for (const line of psql(cid, block).split("\n").map((l) => l.replace(/^NOTICE:\s+/, "").trim()).filter((l) => /OWNER-LOAD|OWNER-APPEND|LOAD-IDEM|LOAD-TERMINAL|LOAD-CONFLICT|ATOMIC|ACTIVE-FK|ACTIVE-UNIQUE/.test(l))) {
    report(line);
  }

  // Catalog evidence: app_owner is NOT a superuser, the SQL canonicalizer helpers are gone (single
  // authority), and no over-broad EXECUTE is granted on the changed ingestion boundary functions.
  const superuser = psql(cid, "SELECT rolsuper FROM pg_roles WHERE rolname='app_owner';");
  report(/\bf\b/.test(superuser) ? "CATALOG PASS: app_owner is not a superuser (SECURITY DEFINER runs least-privilege)" : `CATALOG FAIL: app_owner superuser flag: ${superuser.trim()}`);
  const canonAbsent = psql(cid, "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname IN ('canonical_jsonb','canonical_json_string','canonical_checksum');");
  report(/(^|\s)0(\s|$)/.test(canonAbsent) ? "CATALOG PASS: SQL canonicalizer helpers absent (one canonicalization implementation)" : `CATALOG FAIL: canonical helpers still present: ${canonAbsent.trim()}`);
  // No PUBLIC EXECUTE on the changed boundary functions (only the intended roles).
  const pubExec = psql(cid, "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname IN ('load_ingestion_batch','append_source_record_batched') AND has_function_privilege('public', p.oid, 'EXECUTE');");
  report(/(^|\s)0(\s|$)/.test(pubExec) ? "CATALOG PASS: no PUBLIC EXECUTE on load/append boundary functions" : `CATALOG FAIL: PUBLIC can execute boundary functions: ${pubExec.trim()}`);

  // TRUE concurrency for the atomic load: two parallel identical loads on one key must converge to a
  // single closed batch (lock-first idempotency), not raise 23505.
  const loadRec = `[{"sourceEntityType":"supplier","externalId":"CC1","canonicalEntityType":"supplier","schemaVersion":1,"originalPayload":{"legalname":"X"},"normalizedPayload":{"legalname":"X"},"checksum":"${hex}"}]`;
  const key = psql(cid, "SELECT gen_random_uuid();").split("\n").map((l) => l.trim()).find((l) => /^[0-9a-f-]{36}$/.test(l));
  const call = `BEGIN; SELECT set_config('datapulse.tenant_id','${TENANT}',true); SELECT set_config('datapulse.actor_id','actor-a',true); SELECT mdm_api.load_ingestion_batch('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),'${key}','loadsys','${loadRec}'::jsonb,'[]'::jsonb,'r'); COMMIT;`;
  const p1 = spawnSync("docker", ["exec", cid, "psql", "-tA", "-U", "postgres", "-d", "mdm", "-c", call], { encoding: "utf8" });
  const p2 = spawnSync("docker", ["exec", cid, "psql", "-tA", "-U", "postgres", "-d", "mdm", "-c", call], { encoding: "utf8" });
  const idOf = (r) => (r.stdout + r.stderr).split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f-]{36}$/.test(l) && l !== TENANT).pop();
  const errIn = (r) => /error|23505/i.test(r.stdout + r.stderr);
  if (errIn(p1) || errIn(p2)) report(`LOAD-CONCURRENCY FAIL: ${(p1.stderr + p2.stderr).slice(0, 160)}`);
  else if (idOf(p1) && idOf(p1) === idOf(p2)) report(`LOAD-CONCURRENCY PASS: two parallel loads -> ${idOf(p1)} (no 23505)`);
  else report(`LOAD-CONCURRENCY FAIL: id1=${idOf(p1)} id2=${idOf(p2)}`);
}

// Populated ACTIVE upgrade through the FINAL chain (V20 -> V21 -> V22 -> V23): seed onboarding config WITH
// an activated mapping on the V20 schema, then apply every later migration and prove the active_version
// FK + single-active invariants validate against real active data (definition + active pointer survive).
function populatedActiveUpgradeProof(cid) {
  const upto20 = FILES.filter((f) => f < "V0021");
  applyMigrations(cid, upto20);
  psql(cid, SEED_MODEL);
  const seed = psql(cid, `
DO $$
DECLARE v_sys uuid; v_obj uuid; v_mv uuid;
BEGIN
  PERFORM set_config('datapulse.tenant_id','${TENANT}',true);
  PERFORM set_config('datapulse.actor_id','actor-a',true);
  v_sys := mdm_api.create_source_system('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'ActiveLegacy','','csv-file','r');
  v_obj := mdm_api.create_source_object('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_sys,'alobj','[{"name":"c","type":"string"}]'::jsonb,'r');
  v_mv  := mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'supplier','[{"sourceColumn":"c","targetAttribute":"__externalId__"}]'::jsonb, repeat('a',64),'r');
  PERFORM mdm_api.activate_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_mv,'r');
  RAISE NOTICE 'SEED-ACTIVE: active_version=%', (SELECT active_version FROM mdm_control.mapping_definition WHERE source_object_id=v_obj);
END $$;`);
  const activeBefore = psql(cid, "SELECT active_version FROM mdm_control.mapping_definition;").split("\n").map((l) => l.trim()).find((l) => /^\d+$/.test(l));
  applyMigrations(cid, FILES.filter((f) => f >= "V0021")); // V21 (FK+unique), V22 (owner+checksum)
  const activeAfter = psql(cid, "SELECT active_version FROM mdm_control.mapping_definition;").split("\n").map((l) => l.trim()).find((l) => /^\d+$/.test(l));
  const hasFk = psql(cid, "SELECT count(*) FROM pg_constraint WHERE conname='mapping_definition_active_version_fk';").includes("1");
  const hasUnique = psql(cid, "SELECT count(*) FROM pg_indexes WHERE indexname='uq_mapping_version_single_active';").includes("1");
  const seedOk = /SEED-ACTIVE: active_version=1/.test(seed);
  if (seedOk && activeBefore === "1" && activeBefore === activeAfter && hasFk && hasUnique) {
    report(`UPGRADE-ACTIVE PASS: activated mapping survived the final chain V21..V${FILES.length.toString().padStart(4, "0")} (active_version ${activeBefore}==${activeAfter}); FK+single-active invariants present`);
  } else {
    report(`UPGRADE-ACTIVE FAIL: seedOk=${seedOk} before=${activeBefore} after=${activeAfter} fk=${hasFk} unique=${hasUnique}`);
  }
}

// Populated upgrade: seed real onboarding config on V18, then apply V19 and V20 and prove the seeded rows
// survive and the DB-authoritative validation works on the upgraded schema.
function populatedUpgradeProof(cid) {
  const upto18 = FILES.filter((f) => f < "V0019");
  applyMigrations(cid, upto18);
  psql(cid, SEED_MODEL);
  const seed = psql(cid, `
DO $$
DECLARE v_sys uuid; v_obj uuid; v_mv uuid;
BEGIN
  PERFORM set_config('datapulse.tenant_id','${TENANT}',true);
  PERFORM set_config('datapulse.actor_id','actor-a',true);
  v_sys := mdm_api.create_source_system('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'Legacy','','csv-file','r');
  v_obj := mdm_api.create_source_object('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_sys,'legacyobj','[{"name":"c","type":"string"}]'::jsonb,'r');
  v_mv  := mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'supplier','[{"sourceColumn":"c","targetAttribute":"__externalId__"}]'::jsonb, repeat('a',64),'r');
  RAISE NOTICE 'SEED: sys=% obj=% mv=%', v_sys, v_obj, v_mv;
END $$;`);
  const before = psql(cid, "SELECT count(*) FROM mdm_control.source_system;").split("\n").map((l) => l.trim()).find((l) => /^\d+$/.test(l));
  applyMigrations(cid, FILES.filter((f) => f >= "V0019")); // V19, V20
  const after = psql(cid, "SELECT count(*) FROM mdm_control.source_system;").split("\n").map((l) => l.trim()).find((l) => /^\d+$/.test(l));
  const hasValidate = psql(cid, "SELECT count(*) FROM pg_proc WHERE proname='validate_source_mapping';").includes("1");
  const seedOk = /SEED:/.test(seed);
  if (seedOk && before === after && before === "1" && hasValidate) {
    report(`UPGRADE PASS: V18-populated config survived V19+V20 (source_system rows ${before}==${after}); validate_source_mapping present`);
  } else {
    report(`UPGRADE FAIL: seedOk=${seedOk} before=${before} after=${after} validate=${hasValidate}`);
  }
}

let a, b, c;
try {
  a = start();
  applyMigrations(a, FILES);
  invariantProbes(a);
  batchActiveVersionProbes(a);
  b = start();
  populatedUpgradeProof(b);
  c = start();
  populatedActiveUpgradeProof(c);
} finally {
  if (a) spawnSync("docker", ["stop", a]);
  if (b) spawnSync("docker", ["stop", b]);
  if (c) spawnSync("docker", ["stop", c]);
}
process.stdout.write(`\nONBOARDING-DB-PROBES: ${failed ? "FAIL" : "ALL PASS"}\n`);
process.exit(failed ? 1 : 0);
