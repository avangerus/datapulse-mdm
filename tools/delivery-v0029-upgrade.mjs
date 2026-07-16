// P3-I3-S2 correction — populated migration-upgrade oracle for the V0028 -> V0029 delivery-ack fix.
//
// Two throwaway-postgres phases (style of tools/delivery-v0026-upgrade.mjs):
//
//   PHASE 1 — CLEAN INSTALL. Apply V0001..V0029 from scratch (no seeds) and confirm exactly ONE
//     record_delivery_ack overload exists — the corrected 10-arg one with p_consumer_id — and that
//     app_runtime can execute it (the old sub-only 9-arg is gone).
//
//   PHASE 2 — POPULATED UPGRADE. Apply V0001..V0028, then SEED pre-existing state exactly as the old
//     V0028 path would have left it: a delivery_ack row (recorded under the OLD sub-only authority),
//     its delivery-ack.recorded audit_event with actor_type='user', and a record-delivery-ack
//     command_receipt. Apply V0029 and prove:
//       (a) every pre-existing row is BYTE-IDENTICAL afterwards (all three are append-only/immutable
//           and V0029 changes only the function, never data);
//       (b) a FRESH post-upgrade ack uses the CORRECTED identity check (a same-sub/different-iss
//           caller -> 42501, no row) AND writes actor_type='service' tied to the canonical consumer.
//
// Exit 0 iff all checks pass. Usage: node tools/delivery-v0029-upgrade.mjs
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");
const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const IMG = `postgres:${versions.postgres}-alpine${versions.alpine}`;
const TENANT = "11111111-1111-1111-1111-111111111111";
const SHARED_SUB = "shared-sub-upg";
const ALL = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();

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
  const cn = `delivery-v0029-upgrade-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("docker run failed");
  let good = 0;
  for (let i = 0; i < 90; i++) { const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" }); if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++good >= 3) break; } else good = 0; sleep(1000); }
  if (good < 3) throw new Error("db not ready");
  return cn;
}

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name} — ${detail}\n`); };

function seedConsumersSubSnapshot(cn) {
  const consumerA = randomUUID(); const consumerB = randomUUID();
  const sub = randomUUID(); const proj = randomUUID(); const snap = randomUUID();
  psql(cn, `
    SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='upg-seed';
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by)
      VALUES ('${consumerA}','${TENANT}','iss-A','${SHARED_SUB}','A',true,now(),'seed'),
             ('${consumerB}','${TENANT}','iss-B','${SHARED_SUB}','B',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('${sub}','${TENANT}','${consumerA}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by)
      VALUES ('${proj}','${TENANT}','${sub}',1,1,'[]'::jsonb,1,now(),'seed');
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,stream_sha256,finalized_at,created_at,created_by)
      VALUES ('${snap}','${TENANT}','${sub}','${proj}',1,1,'supplier','READY',100,now(),'application/x-ndjson',0,0,0,encode(sha256(''::bytea),'hex'),now(),now(),'seed');`);
  return { consumerA, consumerB, sub, snap };
}

function ackSql({ actor, consumerId, snapshotId, arity }) {
  const consumerArg = arity === 10 ? `'${consumerId}',` : "";
  return `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${actor}';
    SELECT mdm_api.record_delivery_ack('${TENANT}','${actor}','${randomUUID()}','${randomUUID()}','${randomUUID()}',${consumerArg}'${snapshotId}','INSTALLED',NULL,NULL);`;
}

let cleanCn; let upgCn;
try {
  // ---------------------------------------------------------------- PHASE 1: clean install
  cleanCn = startDb();
  for (const f of ALL) apply(cleanCn, f);
  const overloads = psql(cleanCn, `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='record_delivery_ack';`);
  const args = psql(cleanCn, `SELECT pg_get_function_arguments(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='record_delivery_ack';`);
  const grants = psql(cleanCn, `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='record_delivery_ack' AND has_function_privilege('app_runtime', p.oid, 'EXECUTE');`);
  ok("clean install V0001..V0029: exactly one record_delivery_ack overload", overloads === "1", `overloads=${overloads}`);
  ok("clean install: the surviving overload takes p_consumer_id (10-arg, exact identity)", /p_consumer_id/.test(args), `args=(${args})`);
  ok("clean install: app_runtime may EXECUTE the corrected overload", grants === "1", `app_runtime EXECUTE grants=${grants}`);
  process.stdout.write(`[phase1] clean install of ${ALL.length} migrations verified\n\n`);

  // ---------------------------------------------------------------- PHASE 2: populated upgrade
  upgCn = startDb();
  for (const f of ALL.filter((f) => /^V00(0\d|1\d|2[0-8])__/.test(f))) apply(upgCn, f);
  const { consumerA, consumerB, sub, snap } = seedConsumersSubSnapshot(upgCn);

  // Seed pre-existing V0028-era rows directly (as the old path would have left them).
  const preAckId = randomUUID();
  const preAuditId = randomUUID();
  const preKey = randomUUID();
  psql(upgCn, `
    INSERT INTO mdm_delivery.delivery_ack(id,tenant_id,consumer_id,subscription_id,snapshot_id,snapshot_generation,outcome,error_code,error_message,acknowledged_at)
      VALUES ('${preAckId}','${TENANT}','${consumerA}','${sub}','${snap}',100,'INSTALLED',NULL,NULL, now() - interval '1 day');
    INSERT INTO mdm_audit.audit_event(event_id,tenant_id,actor,actor_type,action,object_type,object_id,previous_version,new_version,reason,occurred_at,request_id,correlation_id,details)
      VALUES ('${preAuditId}','${TENANT}','${SHARED_SUB}','user','delivery-ack.recorded','delivery-snapshot','${snap}',NULL,NULL,'legacy ack', now() - interval '1 day','${randomUUID()}','${randomUUID()}', jsonb_build_object('ackId','${preAckId}','outcome','INSTALLED'));
    INSERT INTO mdm_delivery.command_receipt(idempotency_key,tenant_id,request_hash,command_type,result_id,received_at)
      VALUES ('${preKey}','${TENANT}',encode(sha256('legacy'::bytea),'hex'),'record-delivery-ack','${preAckId}', now() - interval '1 day');`);
  const ackMd5Before = psql(upgCn, `SELECT md5(t::text) FROM (SELECT * FROM mdm_delivery.delivery_ack WHERE id='${preAckId}') t;`);
  const auditMd5Before = psql(upgCn, `SELECT md5(t::text) FROM (SELECT * FROM mdm_audit.audit_event WHERE event_id='${preAuditId}') t;`);
  const receiptMd5Before = psql(upgCn, `SELECT md5(t::text) FROM (SELECT * FROM mdm_delivery.command_receipt WHERE idempotency_key='${preKey}') t;`);
  process.stdout.write(`[phase2] seeded pre-existing ack/audit/receipt under the OLD (sub-only) authority\n`);

  apply(upgCn, ALL.find((f) => /^V0029__/.test(f)));
  process.stdout.write("[phase2] applied V0029\n");

  // (a) pre-existing rows byte-identical.
  const ackMd5After = psql(upgCn, `SELECT md5(t::text) FROM (SELECT * FROM mdm_delivery.delivery_ack WHERE id='${preAckId}') t;`);
  const auditMd5After = psql(upgCn, `SELECT md5(t::text) FROM (SELECT * FROM mdm_audit.audit_event WHERE event_id='${preAuditId}') t;`);
  const receiptMd5After = psql(upgCn, `SELECT md5(t::text) FROM (SELECT * FROM mdm_delivery.command_receipt WHERE idempotency_key='${preKey}') t;`);
  ok("pre-existing delivery_ack row byte-identical after V0029", ackMd5After === ackMd5Before && ackMd5After !== "", `md5 ${ackMd5Before.slice(0, 12)} == ${ackMd5After.slice(0, 12)}`);
  ok("pre-existing delivery-ack audit_event byte-identical after V0029", auditMd5After === auditMd5Before && auditMd5After !== "", `md5 ${auditMd5Before.slice(0, 12)} == ${auditMd5After.slice(0, 12)}`);
  ok("pre-existing record-delivery-ack command_receipt byte-identical after V0029", receiptMd5After === receiptMd5Before && receiptMd5After !== "", `md5 ${receiptMd5Before.slice(0, 12)} == ${receiptMd5After.slice(0, 12)}`);

  // (b) fresh post-upgrade ack: corrected identity check + actor_type='service'.
  const wrongCause = psql(upgCn, ackSql({ actor: SHARED_SUB, consumerId: consumerB, snapshotId: snap, arity: 10 }), { expectFail: true });
  ok("post-upgrade ack uses the corrected identity check (same-sub/different-iss -> 42501)", /42501/.test(wrongCause) && /does not belong to the calling consumer/.test(wrongCause), `cause: ${wrongCause.split("\n").find((l) => /ERROR/.test(l))?.slice(0, 80)}`);
  const freshAckId = psql(upgCn, ackSql({ actor: SHARED_SUB, consumerId: consumerA, snapshotId: snap, arity: 10 }));
  const freshAudit = psql(upgCn, `SELECT actor_type || '|' || (details->>'consumerId') FROM mdm_audit.audit_event WHERE tenant_id='${TENANT}' AND action='delivery-ack.recorded' AND (details->>'ackId')='${freshAckId}';`);
  ok("fresh post-upgrade ack audit_event is actor_type='service' tied to the canonical consumer", freshAudit === `service|${consumerA}`, `audit=${freshAudit}`);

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
