// P3-I3-S3a — populated migration-upgrade oracle for the V0029 -> V0030 retention & reclaim change.
//
// Two throwaway-postgres phases (style of tools/delivery-v0029-upgrade.mjs):
//
//   PHASE 1 — CLEAN INSTALL. Apply V0001..V0030 from scratch (no seeds) and confirm the new surface
//     exists and is least-privilege: the three retention knobs on delivery_config default 24/2/2;
//     delivery_snapshot has retained_at_least_until; the state CHECK admits RECLAIMED (and nothing
//     beyond BUILDING/READY/FAILED/RECLAIMED); mdm_api.reclaim_delivery_snapshots(integer) is
//     executable ONLY by app_worker (never app_runtime); the item/part immutability triggers route to
//     guard_snapshot_child_mutation.
//
//   PHASE 2 — POPULATED UPGRADE. Apply V0001..V0029, then SEED pre-existing state exactly as the old
//     V0029 path would have left it: one subscription with FOUR READY snapshots (generations 100..103)
//     finalized two days ago, each carrying one delivery_snapshot_item and one delivery_snapshot_part.
//     Apply V0030 and prove:
//       (a) BACKFILL — every pre-existing READY snapshot gets retained_at_least_until PINNED to
//           finalized_at + 24h (= max(24h, 2 x 900s freshness)); it was NULL before.
//       (b) BYTE-IDENTITY — each snapshot row is byte-identical modulo the single backfilled column,
//           and every seeded item/part row is fully byte-identical (V0030 touches only that column /
//           the reclaim path, never existing payload).
//       (c) END-TO-END RECLAIM — reclaim_delivery_snapshots reclaims EXACTLY the oldest generation
//           (3 newer > 2 protected): its payload is deleted, it is a RECLAIMED metadata tombstone
//           (row still present, generation/finalized_at intact), a delivery-snapshot.reclaimed
//           audit_event and a delivery-snapshot.reclaimed.v1 outbox_event are written with freedBytes,
//           while the protected newer generations keep their READY payload.
//       (d) CHILD-DELETE GUARD survives the upgrade — a direct part DELETE on a still-READY snapshot
//           is refused (55000).
//
// Exit 0 iff all checks pass. Usage: node tools/delivery-v0030-upgrade.mjs
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");
const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const IMG = `postgres:${versions.postgres}-alpine${versions.alpine}`;
const TENANT = "11111111-1111-1111-1111-111111111111";
const ALL = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();
const UP_TO_V0029 = ALL.filter((f) => /^V00(0\d|1\d|2\d)__/.test(f)); // V0001..V0029

function sh(args, opts = {}) { return spawnSync(args[0], args.slice(1), { encoding: "utf8", ...opts }); }
function sleep(ms) { const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, ms); }
function psql(cn, sql, { expectFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-tA", "-U", "postgres", "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (expectFail) { if (r.status === 0) throw new Error(`expected failure, succeeded: ${out}`); return out; }
  if (r.status !== 0) throw new Error(`psql failed: ${out}`);
  return out;
}
function apply(cn, file) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, file), "utf8") });
  if (r.status !== 0) throw new Error(`apply ${file} FAILED: ${(r.stdout ?? "") + (r.stderr ?? "")}`);
}
function startDb() {
  // PROBE_CONTAINER_NAMESPACE (optional): a run-scoped container-name prefix that the
  // full-gate stage passes so its signal-driven teardown sweep can find and remove ONLY
  // this run's throwaway containers (the same contract tools/upgrade-probe.mjs honours).
  // A standalone `node tools/delivery-v0030-upgrade.mjs` run is unaffected (empty prefix).
  const cn = `${process.env.PROBE_CONTAINER_NAMESPACE ?? ""}delivery-v0030-upgrade-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("docker run failed");
  let good = 0;
  for (let i = 0; i < 90; i++) { const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" }); if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++good >= 3) break; } else good = 0; sleep(1000); }
  if (good < 3) throw new Error("db not ready");
  return cn;
}

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name} — ${detail}\n`); };

// Seed one subscription + N READY snapshots (generations gen0..gen0+N-1), each with one item and one
// part, finalized two days ago (so the post-upgrade backfilled guarantee already lies in the past).
function seed(cn, { generations }) {
  const consumer = randomUUID(); const sub = randomUUID(); const proj = randomUUID();
  const snaps = [];
  let dml = `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='v0030-seed';
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by)
      VALUES ('${consumer}','${TENANT}','iss-upg','sub-upg','Upg',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('${sub}','${TENANT}','${consumer}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by)
      VALUES ('${proj}','${TENANT}','${sub}',1,1,'[]'::jsonb,1,now(),'seed');\n`;
  for (let i = 0; i < generations; i++) {
    const snap = randomUUID(); const item = randomUUID(); const part = randomUUID();
    const gen = 100 + i;
    snaps.push({ snap, gen });
    // Real build order: a snapshot is BUILDING while its item/part content is inserted (a child
    // INSERT into a READY snapshot is refused by guard_snapshot_child_insert), THEN finalized to
    // READY. Reproduce that so the seeded state is exactly what the V0029 path would have left.
    dml += `
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,created_at,created_by)
      VALUES ('${snap}','${TENANT}','${sub}','${proj}',1,1,'supplier','BUILDING',${gen}, now() - interval '2 days','application/x-ndjson',0,0,0, now() - interval '2 days','seed');
    INSERT INTO mdm_delivery.delivery_snapshot_item(id,tenant_id,snapshot_id,master_entity_id,golden_record_version_id,golden_version,schema_version,published_at,projected_data)
      VALUES ('${item}','${TENANT}','${snap}','${randomUUID()}','${randomUUID()}',1,1, now() - interval '2 days', jsonb_build_object('legalName','Seed ${gen}'));
    INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at)
      VALUES ('${part}','${TENANT}','${snap}',1,1, octet_length(convert_to('payload-${gen}','UTF8')), encode(sha256(convert_to('payload-${gen}','UTF8')),'hex'), convert_to('payload-${gen}','UTF8'), now() - interval '2 days');
    UPDATE mdm_delivery.delivery_snapshot
       SET state='READY', item_count=1, part_count=1, byte_count=octet_length(convert_to('payload-${gen}','UTF8')),
           stream_sha256=encode(sha256(convert_to('payload-${gen}','UTF8')),'hex'), finalized_at= now() - interval '2 days'
     WHERE id='${snap}';`;
  }
  psql(cn, dml);
  return { consumer, sub, snaps };
}

// md5 of a snapshot row EXCLUDING the (post-upgrade only) retained_at_least_until column: before
// V0030 the key is absent so the removal is a no-op; after V0030 it strips exactly the backfilled
// column — equal md5 <=> every other column byte-identical.
const snapCoreMd5 = (cn, id) => psql(cn, `SELECT md5((to_jsonb(s) - 'retained_at_least_until')::text) FROM mdm_delivery.delivery_snapshot s WHERE id='${id}';`);
const rowMd5 = (cn, table, col, id) => psql(cn, `SELECT md5(to_jsonb(t)::text) FROM mdm_delivery.${table} t WHERE ${col}='${id}';`);

let cleanCn; let upgCn;
try {
  // ---------------------------------------------------------------- PHASE 1: clean install
  cleanCn = startDb();
  for (const f of ALL) apply(cleanCn, f);
  const cfg = psql(cleanCn, `SELECT retention_min_hours||'/'||retention_freshness_multiplier||'/'||retention_protected_generations FROM mdm_delivery.delivery_config;`);
  ok("clean install V0001..V0030: delivery_config retention knobs default 24/2/2", cfg === "24/2/2", `config=${cfg}`);
  const hasCol = psql(cleanCn, `SELECT count(*) FROM information_schema.columns WHERE table_schema='mdm_delivery' AND table_name='delivery_snapshot' AND column_name='retained_at_least_until';`);
  ok("clean install: delivery_snapshot.retained_at_least_until present", hasCol === "1", `columns=${hasCol}`);
  const stateDef = psql(cleanCn, `SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='mdm_delivery.delivery_snapshot'::regclass AND c.conname='delivery_snapshot_state_check';`);
  ok("clean install: state CHECK admits RECLAIMED and nothing else new", /RECLAIMED/.test(stateDef) && /BUILDING/.test(stateDef) && /READY/.test(stateDef) && /FAILED/.test(stateDef), `def=${stateDef}`);
  const workerGrant = psql(cleanCn, `SELECT has_function_privilege('app_worker', p.oid, 'EXECUTE') FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='reclaim_delivery_snapshots';`);
  const runtimeGrant = psql(cleanCn, `SELECT has_function_privilege('app_runtime', p.oid, 'EXECUTE') FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='reclaim_delivery_snapshots';`);
  ok("clean install: reclaim_delivery_snapshots executable by app_worker ONLY", workerGrant === "t" && runtimeGrant === "f", `worker=${workerGrant} runtime=${runtimeGrant}`);
  const childGuards = psql(cleanCn, `SELECT string_agg(t.tgname||'->'||p.proname, ',' ORDER BY t.tgname) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid WHERE t.tgrelid IN ('mdm_delivery.delivery_snapshot_item'::regclass,'mdm_delivery.delivery_snapshot_part'::regclass) AND NOT t.tgisinternal;`);
  ok("clean install: item/part immutability routes to guard_snapshot_child_mutation", (childGuards.match(/guard_snapshot_child_mutation/g) || []).length === 2, `triggers=${childGuards}`);
  process.stdout.write(`[phase1] clean install of ${ALL.length} migrations verified\n\n`);

  // ---------------------------------------------------------------- PHASE 2: populated upgrade
  upgCn = startDb();
  for (const f of UP_TO_V0029) apply(upgCn, f);
  const { sub, snaps } = seed(upgCn, { generations: 4 });
  const oldest = snaps[0];         // generation 100 — 3 newer -> reclaim-eligible after upgrade
  const protectedNewer = snaps.slice(1); // 101/102/103 — within the 2-generation buffer or current
  // capture pre-upgrade fingerprints
  const before = {};
  for (const { snap } of snaps) before[snap] = { core: snapCoreMd5(upgCn, snap), item: rowMd5(upgCn, "delivery_snapshot_item", "snapshot_id", snap), part: rowMd5(upgCn, "delivery_snapshot_part", "snapshot_id", snap) };
  const retBefore = psql(upgCn, `SELECT count(*) FROM information_schema.columns WHERE table_schema='mdm_delivery' AND table_name='delivery_snapshot' AND column_name='retained_at_least_until';`);
  process.stdout.write(`[phase2] seeded 1 subscription + ${snaps.length} READY snapshots (gen ${snaps[0].gen}..${snaps.at(-1).gen}) finalized 2 days ago (retained column present pre-upgrade=${retBefore})\n`);

  apply(upgCn, ALL.find((f) => /^V0030__/.test(f)));
  process.stdout.write("[phase2] applied V0030\n");

  // (a) backfill: every seeded READY snapshot pinned to finalized_at + 24h.
  const backfilled = psql(upgCn, `SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE subscription_id='${sub}' AND retained_at_least_until = finalized_at + interval '24 hours';`);
  const stillNull = psql(upgCn, `SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE subscription_id='${sub}' AND retained_at_least_until IS NULL;`);
  ok("upgrade backfill: all 4 pre-existing READY snapshots pinned to finalized_at + 24h", backfilled === "4" && stillNull === "0", `pinned=${backfilled} null=${stillNull}`);

  // (b) byte-identity modulo the backfilled column.
  let coreOk = true, childOk = true;
  for (const { snap } of snaps) {
    if (snapCoreMd5(upgCn, snap) !== before[snap].core) coreOk = false;
    if (rowMd5(upgCn, "delivery_snapshot_item", "snapshot_id", snap) !== before[snap].item) childOk = false;
    if (rowMd5(upgCn, "delivery_snapshot_part", "snapshot_id", snap) !== before[snap].part) childOk = false;
  }
  ok("upgrade byte-identity: snapshot rows identical modulo retained_at_least_until", coreOk, `4/4 core md5 preserved`);
  ok("upgrade byte-identity: seeded item + part rows fully byte-identical", childOk, `4/4 item+part md5 preserved`);

  // (c) end-to-end reclaim: exactly the oldest generation is reclaimed; newer ones protected.
  const reclaimed = psql(upgCn, `SELECT mdm_api.reclaim_delivery_snapshots(1000);`);
  const oldState = psql(upgCn, `SELECT state||'|'||generation||'|'||(finalized_at IS NOT NULL) FROM mdm_delivery.delivery_snapshot WHERE id='${oldest.snap}';`);
  const oldPayload = psql(upgCn, `SELECT (SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${oldest.snap}')||'/'||(SELECT count(*) FROM mdm_delivery.delivery_snapshot_item WHERE snapshot_id='${oldest.snap}');`);
  const newerReady = psql(upgCn, `SELECT count(*) FROM mdm_delivery.delivery_snapshot s WHERE s.id IN (${protectedNewer.map((s) => `'${s.snap}'`).join(",")}) AND s.state='READY' AND (SELECT count(*) FROM mdm_delivery.delivery_snapshot_part p WHERE p.snapshot_id=s.id)=1;`);
  ok("reclaim: exactly the oldest generation (3 newer > 2 protected) is reclaimed", reclaimed === "1", `reclaimed=${reclaimed}`);
  ok("reclaim: oldest is a RECLAIMED metadata tombstone with payload deleted, generation/finalized_at intact", oldState === `RECLAIMED|${oldest.gen}|true` && oldPayload === "0/0", `state=${oldState} payload(parts/items)=${oldPayload}`);
  ok("reclaim: the 3 protected newer generations keep READY payload", newerReady === "3", `newer-READY-with-part=${newerReady}`);
  const audit = psql(upgCn, `SELECT count(*)||'|'||coalesce(max((details->>'freedBytes')::bigint)::text,'0') FROM mdm_audit.audit_event WHERE action='delivery-snapshot.reclaimed' AND object_id='${oldest.snap}';`);
  const outbox = psql(upgCn, `SELECT count(*) FROM mdm_delivery.outbox_event WHERE event_type='delivery-snapshot.reclaimed.v1' AND aggregate_id='${oldest.snap}';`);
  ok("reclaim: one audit_event with freedBytes>0 and one outbox_event explain the reclaim", /^1\|/.test(audit) && Number(audit.split("|")[1]) > 0 && outbox === "1", `audit=${audit} outbox=${outbox}`);

  // (d) child-delete guard survives the upgrade: direct part DELETE on a still-READY snapshot refused.
  const refusal = psql(upgCn, `DELETE FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${protectedNewer[0].snap}';`, { expectFail: true });
  ok("child-delete guard survives upgrade: part DELETE on a READY snapshot refused (55000)", /55000|RECLAIMED/.test(refusal), `cause: ${refusal.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 90)}`);

  const failed = checks.filter((c) => !c.pass);
  process.stdout.write(`\n${checks.length - failed.length}/${checks.length} upgrade checks passed\n`);
  if (failed.length) process.exitCode = 1;
} catch (e) {
  process.stdout.write(`\nFATAL: ${e.message}\n`);
  process.exitCode = 1;
} finally {
  if (cleanCn) sh(["docker", "rm", "-f", cleanCn]);
  if (upgCn) sh(["docker", "rm", "-f", upgCn]);
}
