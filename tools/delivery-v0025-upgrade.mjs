// P3-I3-S1 — populated migration-upgrade oracle for Consumer Delivery (evidence group 12).
//
// The V0025 populated-upgrade DO block only does observable work on subscriptions that
// already existed under V0024. A freshly-migrated database has none, so this proof cannot
// be made against the running staging stack; it must run against a database that is
// POPULATED with a V0024-era null-projection state and THEN upgraded to V0025.
//
// This oracle stands up its own throwaway postgres, applies V0001..V0024, seeds a
// V0024-style fail-open snapshot (a subscription whose latest projection has a NULL
// field_allowlist, plus a READY snapshot + part built from it), then applies V0025 and
// proves:
//   (a) the upgrade appended a SAFE (non-NULL) latest projection to that subscription
//       WITHOUT rewriting the immutable V0024 rows (deny-all [] for the NULL case);
//   (b) the pre-existing null-projection snapshot's bytes are byte-identical afterwards
//       (owner sees unchanged, immutable content);
//   (c) that null-projection snapshot is invisible to app_runtime after V0025 (the
//       RESTRICTIVE safe_projection policy hides it), while the DB owner still sees it.
//
// Exit 0 on success, 1 on any failure. Self-contained: it creates and removes its own
// container. Usage: node tools/delivery-v0025-upgrade.mjs
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");
const CN = "delivery-v0025-upgrade-db";
const IMG = "postgres:18.4-alpine3.23";
const TENANT = "11111111-1111-1111-1111-111111111111";

function sh(args, opts = {}) { return spawnSync(args[0], args.slice(1), { encoding: "utf8", ...opts }); }
function sleep(ms) { const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, ms); }

function psql(sql, { user = "postgres", expectFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", CN, "psql", "-v", "ON_ERROR_STOP=1", "-tA", "-U", user, "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (expectFail) { if (r.status === 0) throw new Error(`expected failure, succeeded: ${out}`); return out; }
  if (r.status !== 0) throw new Error(`psql (${user}) failed: ${out}`);
  return out;
}

function teardown() { sh(["docker", "rm", "-f", CN]); }

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name} — ${detail}\n`); };

try {
  teardown();
  const runc = sh(["docker", "run", "-d", "--name", CN, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]);
  if (runc.status !== 0) throw new Error("docker run failed: " + runc.stderr);
  process.stdout.write("[db] starting...\n");
  sleep(4000);
  let good = 0;
  for (let i = 0; i < 90; i++) {
    const p = sh(["docker", "exec", "-i", CN, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" });
    if (p.status === 0 && (p.stdout ?? "").trim() === "1") { good += 1; if (good >= 3) break; } else { good = 0; }
    sleep(1000);
  }
  if (good < 3) throw new Error("db not ready");
  process.stdout.write("[db] ready\n");

  const all = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();
  const upTo24 = all.filter((f) => /^V00(0\d|1\d|2[0-4])__/.test(f));
  const v25 = all.find((f) => /^V0025__/.test(f));
  if (!v25) throw new Error("V0025 migration not found");

  for (const f of upTo24) {
    const p = sh(["docker", "exec", "-i", CN, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, f), "utf8") });
    if (p.status !== 0) throw new Error(`apply ${f} FAILED: ${(p.stdout ?? "") + (p.stderr ?? "")}`);
  }
  process.stdout.write(`[apply] V0001..V0024 (${upTo24.length} migrations)\n`);

  // Seed a V0024-era fail-open state: a subscription whose latest projection has a NULL
  // field_allowlist, plus a READY snapshot + a part built from it. The child part can only
  // be inserted while the parent is BUILDING (V0024 guard), so build then finalize.
  const seed = `
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by)
      VALUES ('a0000000-0000-0000-0000-000000000001','${TENANT}','legacy-iss','legacy-sub','Legacy Consumer',true,now(),'v0024-seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('a0000000-0000-0000-0000-000000000002','${TENANT}','a0000000-0000-0000-0000-000000000001','supplier',true,900,now(),'v0024-seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,created_at,created_by)
      VALUES ('a0000000-0000-0000-0000-000000000003','${TENANT}','a0000000-0000-0000-0000-000000000002',1,1,NULL,now(),'v0024-seed');
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,cut_at,media_type,created_at,created_by)
      VALUES ('a0000000-0000-0000-0000-000000000004','${TENANT}','a0000000-0000-0000-0000-000000000002','a0000000-0000-0000-0000-000000000003',1,1,'supplier','BUILDING',now(),'application/x-ndjson',now(),'v0024-seed');
    INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at)
      VALUES ('a0000000-0000-0000-0000-000000000005','${TENANT}','a0000000-0000-0000-0000-000000000004',1,1,13,repeat('a',64),convert_to('legacy-line' || E'\\n','UTF8'),now());
    UPDATE mdm_delivery.delivery_snapshot
       SET state='READY', item_count=1, part_count=1, byte_count=13, stream_sha256=repeat('a',64), finalized_at=now()
     WHERE id='a0000000-0000-0000-0000-000000000004';`;
  psql(seed);
  const beforeMd5 = psql(`SELECT md5(content) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='a0000000-0000-0000-0000-000000000004';`);
  process.stdout.write(`[seed] V0024 null-projection subscription + READY snapshot (part md5 ${beforeMd5.slice(0, 12)}…)\n`);

  // Apply the correction (runs the populated-upgrade DO block).
  const pv = sh(["docker", "exec", "-i", CN, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, v25), "utf8") });
  if (pv.status !== 0) throw new Error(`apply ${v25} FAILED: ${(pv.stdout ?? "") + (pv.stderr ?? "")}`);
  process.stdout.write(`[apply] ${v25}\n\n`);

  // (a) the upgrade appended a SAFE latest projection (deny-all [] for the NULL case), without rewriting the immutable V0024 rows.
  const latest = psql(`SELECT revision || '|' || coalesce(field_allowlist::text,'NULL') || '|' || created_by
                         FROM mdm_delivery.delivery_projection
                        WHERE subscription_id='a0000000-0000-0000-0000-000000000002' ORDER BY revision DESC LIMIT 1;`);
  const [rev, allow, by] = latest.split("|");
  ok("upgrade appended a safe latest projection", Number(rev) > 1 && allow === "[]" && by === "system:v0025-projection-upgrade",
    `latest projection rev=${rev} allowlist=${allow} created_by=${by}`);
  const originalNull = psql(`SELECT field_allowlist IS NULL FROM mdm_delivery.delivery_projection WHERE id='a0000000-0000-0000-0000-000000000003';`);
  ok("immutable V0024 projection not rewritten", originalNull === "t", `original rev-1 projection still has NULL allowlist (${originalNull})`);

  // (b) the pre-existing null-projection snapshot's bytes are byte-identical afterwards.
  const afterMd5 = psql(`SELECT md5(content) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='a0000000-0000-0000-0000-000000000004';`);
  ok("legacy snapshot bytes unchanged (owner-immutable)", afterMd5 === beforeMd5 && afterMd5 !== "", `part md5 before==after (${afterMd5.slice(0, 12)}…)`);

  // (c) the null-projection snapshot is invisible to app_runtime after V0025 (RESTRICTIVE safe_projection), owner still sees it.
  const runtimeVisible = psql(`SET datapulse.tenant_id='${TENANT}'; SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE id='a0000000-0000-0000-0000-000000000004';`, { user: "app_runtime" }).split(/\s+/).pop();
  ok("legacy null-projection snapshot invisible to app_runtime", runtimeVisible === "0", `app_runtime sees ${runtimeVisible} rows (expected 0 via safe_projection RLS)`);
  const ownerVisible = psql(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE id='a0000000-0000-0000-0000-000000000004';`);
  ok("legacy null-projection snapshot still visible to DB owner", ownerVisible === "1", `owner sees ${ownerVisible} row`);

  const failed = checks.filter((c) => !c.pass);
  process.stdout.write(`\n${checks.length - failed.length}/${checks.length} upgrade oracle checks passed\n`);
  if (failed.length) process.exitCode = 1;
} catch (e) {
  process.stdout.write(`\nFATAL: ${e.message}\n`);
  process.exitCode = 1;
} finally {
  teardown();
}
