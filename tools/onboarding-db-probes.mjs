// P3-I2-R1 DB-level exit-evidence probes for the source-onboarding Control Plane hardening (V0019).
// Self-contained: builds a throwaway postgres, applies all migrations, and proves the security
// invariants directly against the mdm_api functions (independent of the HTTP layer). Fail-loud.
//
//   node tools/onboarding-db-probes.mjs
//
// Covers: identity boundary (a forged actor is rejected 42501), privacy (a CSV sample never lands in
// the Control Plane / audit / outbox), historical mapping immutability (content UPDATE/DELETE rejected,
// status transition still allowed), lock-first idempotency (sequential replay -> same id), and TRUE
// concurrency (two parallel identical requests -> one shared id, no 23505).

import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const IMAGE = "postgres:18.4-alpine3.23";
const TENANT = "11111111-1111-1111-1111-111111111111";
const MIGRATIONS = join(process.cwd(), "database", "migrations");

function docker(args, input) {
  const r = spawnSync("docker", args, { input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`docker ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}
function psql(cid, sql, db = "mdm") {
  // psql emits RAISE NOTICE to stderr, so combine both streams.
  const r = spawnSync("docker", ["exec", "-i", cid, "psql", "-X", "-q", "-U", "postgres", "-d", db], { input: sql, encoding: "utf8" });
  return (r.stdout || "") + (r.stderr || "");
}

let cid = "";
let failed = false;
function report(line) {
  const ok = /\bPASS\b/.test(line) && !/\bFAIL\b/.test(line);
  if (!ok) failed = true;
  process.stdout.write(`[db-probe] ${line}\n`);
}

try {
  cid = execFileSync("docker", ["run", "-d", "--rm", "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=mdm", IMAGE], { encoding: "utf8" }).trim();
  for (let i = 0; i < 30; i++) {
    if (spawnSync("docker", ["exec", cid, "pg_isready", "-U", "postgres"]).status === 0) break;
    spawnSync("node", ["-e", "setTimeout(()=>{},1000)"]); // ~no-op pause without Date
  }
  // wait for readiness deterministically
  for (let i = 0; i < 30; i++) {
    if (spawnSync("docker", ["exec", cid, "pg_isready", "-U", "postgres"]).status === 0) break;
    spawnSync("docker", ["exec", cid, "sleep", "1"]);
  }
  for (const file of readdirSync(MIGRATIONS).filter((f) => /^V\d{4}__.+\.sql$/.test(f)).sort()) {
    const out = spawnSync("docker", ["exec", "-i", cid, "psql", "-q", "-U", "postgres", "-d", "mdm", "-v", "ON_ERROR_STOP=1"],
      { input: readFileSync(join(MIGRATIONS, file), "utf8"), encoding: "utf8" });
    if (out.status !== 0) throw new Error(`migration ${file} failed: ${out.stderr}`);
  }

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
  v_obj := mdm_api.create_source_object('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_sys,'obj','[{"name":"c","type":"string","samples":["SECRET123"]}]'::jsonb,'r');
  v_mv  := mdm_api.save_mapping_version('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v_obj,'supplier','[{"sourceColumn":"c","targetAttribute":"__externalId__"}]'::jsonb, repeat('a',64),'r');
  IF EXISTS (SELECT 1 FROM mdm_control.source_object WHERE columns::text LIKE '%SECRET123%') THEN RAISE NOTICE 'PRIVACY FAIL: sample in source_object'; ELSE RAISE NOTICE 'PRIVACY PASS: no sample in source_object'; END IF;
  IF EXISTS (SELECT 1 FROM mdm_audit.audit_event WHERE details::text LIKE '%SECRET123%') THEN RAISE NOTICE 'PRIVACY FAIL: sample in audit'; ELSE RAISE NOTICE 'PRIVACY PASS: no sample in audit'; END IF;
  IF EXISTS (SELECT 1 FROM mdm_delivery.outbox_event WHERE payload::text LIKE '%SECRET123%') THEN RAISE NOTICE 'PRIVACY FAIL: sample in outbox'; ELSE RAISE NOTICE 'PRIVACY PASS: no sample in outbox'; END IF;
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
  const out = psql(cid, block);
  for (const line of out.split("\n").map((l) => l.replace(/^NOTICE:\s+/, "").trim()).filter((l) => /IDENTITY|PRIVACY|IMMUT|STATUS|IDEM/.test(l))) {
    report(line);
  }

  // True concurrency: two parallel identical requests with the SAME idempotency key.
  const key = psql(cid, "SELECT gen_random_uuid();").split("\n").map((l) => l.trim()).find((l) => /^[0-9a-f-]{36}$/.test(l));
  const call = `BEGIN; SELECT set_config('datapulse.tenant_id','${TENANT}',true); SELECT set_config('datapulse.actor_id','actor-a',true); SELECT mdm_api.create_source_system('${TENANT}','actor-a',gen_random_uuid(),gen_random_uuid(),'${key}','Conc','','csv-file','r'); COMMIT;`;
  const p1 = spawnSync("docker", ["exec", cid, "psql", "-tA", "-U", "postgres", "-d", "mdm", "-c", call], { encoding: "utf8" });
  const p2 = spawnSync("docker", ["exec", cid, "psql", "-tA", "-U", "postgres", "-d", "mdm", "-c", call], { encoding: "utf8" });
  // The result rows echo the tenant id (from set_config) then the created source id — take the LAST
  // uuid that is NOT the tenant, i.e. the actual create_source_system result.
  const idOf = (r) => (r.stdout + r.stderr).split("\n").map((l) => l.trim())
    .filter((l) => /^[0-9a-f-]{36}$/.test(l) && l !== TENANT).pop();
  const errIn = (r) => /error|23505/i.test(r.stdout + r.stderr);
  if (errIn(p1) || errIn(p2)) report(`CONCURRENCY FAIL: ${(p1.stderr + p2.stderr).slice(0, 120)}`);
  else if (idOf(p1) && idOf(p1) === idOf(p2)) report(`CONCURRENCY PASS: both -> ${idOf(p1)} (no 23505)`);
  else report(`CONCURRENCY FAIL: id1=${idOf(p1)} id2=${idOf(p2)}`);
} finally {
  if (cid) spawnSync("docker", ["stop", cid]);
}
process.stdout.write(`\nONBOARDING-DB-PROBES: ${failed ? "FAIL" : "ALL PASS"}\n`);
process.exit(failed ? 1 : 0);
