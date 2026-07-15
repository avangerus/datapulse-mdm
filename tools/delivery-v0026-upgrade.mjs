// P3-I3-S1 (V0026 + V0027) — populated migration-upgrade oracle for Consumer Delivery.
//
// Proves the V0024 -> V0025 -> V0026 -> V0027 populated upgrade against a throwaway postgres
// that is SEEDED with V0024-era state (plus an EXISTING withdrawal approval before V0027),
// then upgraded. Evidence:
//
//   A. Projection-safety upgrade MATRIX (distinguishing evidence #4). For each seeded
//      V0024 subscription the V0026 upgrade produces exactly one of:
//        * a re-validated canonical latest projection WITH immutable evidence
//          (validated_model_version set), for NULL (-> deny-all []), valid bare/pointer,
//          and valid hyphenated sets; OR
//        * a QUARANTINE latest projection (field_allowlist NULL, NO evidence), for
//          unknown / underscore / uppercase / nested / duplicate / non-string / mixed
//          sets — with NO partial salvage of the valid entries.
//      "Safe" is proven by the dedicated validated_model_version column, never by a
//      non-NULL allowlist (the V0025 blind-prefix output is present but unvalidated).
//
//   B. The immutable V0024 null-projection snapshot is byte-identical after the upgrade
//      (owner-visible) and invisible to app_runtime (RESTRICTIVE safe_projection keyed on
//      evidence, not NULL-ness).
//
//   C. A legacy (unauthorized) WITHDRAW master is surfaced by the quarantine inventory
//      mdm_api.list_delivery_quarantine and is NOT rolled back to a prior PUBLISH.
//
// Exit 0 on success, 1 on any failure. Self-contained. Usage: node tools/delivery-v0026-upgrade.mjs
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");
// Unique per-run container name: two oracles (or a stale one) never collide, and this run's
// teardown (docker rm -f CN) can only ever remove ITS OWN container, never another's.
const CN = `delivery-upgrade-db-${randomUUID().slice(0, 8)}`;
const IMG = "postgres:18.4-alpine3.23";
const TENANT = "11111111-1111-1111-1111-111111111111";
const ACTOR = "upgrade-oracle";

function sh(args, opts = {}) { return spawnSync(args[0], args.slice(1), { encoding: "utf8", ...opts }); }
function sleep(ms) { const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, ms); }

function psql(sql, { user = "postgres", expectFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", CN, "psql", "-v", "ON_ERROR_STOP=1", "-tA", "-U", user, "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (expectFail) { if (r.status === 0) throw new Error(`expected failure, succeeded: ${out}`); return out; }
  if (r.status !== 0) throw new Error(`psql (${user}) failed: ${out}`);
  return out;
}

function apply(file) {
  const p = sh(["docker", "exec", "-i", CN, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, file), "utf8") });
  if (p.status !== 0) throw new Error(`apply ${file} FAILED: ${(p.stdout ?? "") + (p.stderr ?? "")}`);
}

function teardown() { sh(["docker", "rm", "-f", CN]); }

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name} — ${detail}\n`); };

// A seeded V0024 subscription. `allowlistSql` is the exact SQL literal for field_allowlist.
let seq = 0;
function seedSubscription(allowlistSql) {
  seq += 1;
  const cid = `c0000000-0000-0000-0000-${String(seq).padStart(12, "0")}`;
  const sid = `50000000-0000-0000-0000-${String(seq).padStart(12, "0")}`;
  const pid = `d0000000-0000-0000-0000-${String(seq).padStart(12, "0")}`;
  psql(`
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by)
      VALUES ('${cid}','${TENANT}','iss-${seq}','sub-${seq}','C${seq}',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('${sid}','${TENANT}','${cid}','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,created_at,created_by)
      VALUES ('${pid}','${TENANT}','${sid}',1,1,${allowlistSql},now(),'seed');`);
  return sid;
}

// Latest projection state for a subscription: "<validated?>|<allowlist>|<created_by>".
function latest(sid) {
  return psql(`SELECT (validated_model_version IS NOT NULL) || '|' || coalesce(field_allowlist::text,'NULL') || '|' || created_by
                 FROM mdm_delivery.delivery_projection
                WHERE tenant_id='${TENANT}' AND subscription_id='${sid}' ORDER BY revision DESC LIMIT 1;`);
}
function expectSafe(name, sid, canonicalJson) {
  const [validated, allow] = latest(sid).split("|");
  const same = psql(`SELECT (field_allowlist = '${canonicalJson}'::jsonb) FROM mdm_delivery.delivery_projection
                      WHERE tenant_id='${TENANT}' AND subscription_id='${sid}' ORDER BY revision DESC LIMIT 1;`);
  ok(name, validated === "true" && same === "t", `latest projection validated=${validated} allowlist=${allow} (expected ${canonicalJson} + evidence)`);
}
function expectQuarantine(name, sid) {
  const [validated, allow, by] = latest(sid).split("|");
  ok(name, validated === "false" && allow === "NULL" && /quarantine/.test(by),
    `latest projection validated=${validated} allowlist=${allow} created_by=${by} (expected NULL + no evidence + quarantine)`);
}

try {
  teardown();
  if (sh(["docker", "run", "-d", "--name", CN, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("docker run failed");
  process.stdout.write("[db] starting...\n");
  sleep(4000);
  let good = 0;
  for (let i = 0; i < 90; i++) {
    const p = sh(["docker", "exec", "-i", CN, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" });
    if (p.status === 0 && (p.stdout ?? "").trim() === "1") { good += 1; if (good >= 3) break; } else good = 0;
    sleep(1000);
  }
  if (good < 3) throw new Error("db not ready");
  process.stdout.write("[db] ready\n");

  const all = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();
  for (const f of all.filter((f) => /^V00(0\d|1\d|2[0-4])__/.test(f))) apply(f);
  process.stdout.write("[apply] V0001..V0024\n");

  // A published supplier model (validate_field_allowlist reads entityType + attribute names).
  // trade-name exercises the hyphen case; every attribute id matches ^[a-z][a-zA-Z0-9-]{1,62}$.
  const modelDef = JSON.stringify({
    apiVersion: "datapulse.io/v1", domain: "procurement", entityType: "supplier", version: 1,
    attributes: [{ name: "legalName" }, { name: "taxId" }, { name: "registrationNumber" }, { name: "trade-name" }],
    lifecycle: { transitions: [{ event: "publish", from: "draft", to: "published", approvalPolicy: "p" }] },
    approvalPolicies: { p: { requiredRoles: ["data_steward"], minApprovals: 1 } },
  }).replace(/'/g, "''");
  psql(`INSERT INTO mdm_control.model_version(id,tenant_id,model_id,version,definition,checksum,status,created_at,created_by)
         VALUES (gen_random_uuid(),'${TENANT}','supplier',1,'${modelDef}'::jsonb, repeat('a',64),'published',now(),'seed');`);

  // Matrix seeds.
  const cases = {
    nullcase:   seedSubscription("NULL"),
    bareValid:  seedSubscription(`'["legalName"]'::jsonb`),
    ptrValid:   seedSubscription(`'["/legalName"]'::jsonb`),
    hyphen:     seedSubscription(`'["trade-name"]'::jsonb`),
    underscore: seedSubscription(`'["legal_name"]'::jsonb`),
    unknown:    seedSubscription(`'["nope"]'::jsonb`),
    nested:     seedSubscription(`'["/legalName/x"]'::jsonb`),
    dup:        seedSubscription(`'["/legalName","/legalName"]'::jsonb`),
    nonstring:  seedSubscription(`'[123]'::jsonb`),
    mixed:      seedSubscription(`'["/legalName","bad name"]'::jsonb`),
  };

  // (B) A V0024-era fail-open null-projection snapshot + part (immutable content).
  psql(`
    INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by)
      VALUES ('a0000000-0000-0000-0000-000000000001','${TENANT}','legacy-iss','legacy-sub','Legacy',true,now(),'seed');
    INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('a0000000-0000-0000-0000-000000000002','${TENANT}','a0000000-0000-0000-0000-000000000001','supplier',true,900,now(),'seed');
    INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,created_at,created_by)
      VALUES ('a0000000-0000-0000-0000-000000000003','${TENANT}','a0000000-0000-0000-0000-000000000002',1,1,NULL,now(),'seed');
    INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,cut_at,media_type,created_at,created_by)
      VALUES ('a0000000-0000-0000-0000-000000000004','${TENANT}','a0000000-0000-0000-0000-000000000002','a0000000-0000-0000-0000-000000000003',1,1,'supplier','BUILDING',now(),'application/x-ndjson',now(),'seed');
    WITH c AS (SELECT convert_to('legacy-line' || E'\\n','UTF8') AS content)
    INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at)
    SELECT 'a0000000-0000-0000-0000-000000000005','${TENANT}','a0000000-0000-0000-0000-000000000004',1,1,
           octet_length(content),encode(sha256(content),'hex'),content,now() FROM c;
    UPDATE mdm_delivery.delivery_snapshot s
       SET state='READY',item_count=1,part_count=1,byte_count=p.byte_count,stream_sha256=p.sha256,finalized_at=now()
      FROM mdm_delivery.delivery_snapshot_part p
     WHERE s.id='a0000000-0000-0000-0000-000000000004' AND p.snapshot_id=s.id;`);
  // The fixture must be self-consistent: exact byte count and exact sha of the exact stored bytes.
  const consistency = psql(`SELECT (p.byte_count = octet_length(p.content))
                                || '|' || (p.sha256 = encode(sha256(p.content),'hex'))
                                || '|' || (s.byte_count = p.byte_count) || '|' || (s.stream_sha256 = p.sha256)
                                || '|' || p.byte_count
                              FROM mdm_delivery.delivery_snapshot_part p
                              JOIN mdm_delivery.delivery_snapshot s ON s.id = p.snapshot_id
                             WHERE p.id='a0000000-0000-0000-0000-000000000005';`);
  if (consistency.split("|").slice(0, 4).some((v) => v !== "true")) throw new Error(`seeded legacy fixture is NOT byte/hash-consistent: ${consistency}`);
  process.stdout.write(`[seed] legacy fixture exact bytes/count/hash verified (${consistency})\n`);
  const beforeMd5 = psql(`SELECT md5(content) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='a0000000-0000-0000-0000-000000000004';`);

  // (C) A legacy (unauthorized) WITHDRAW master: PUBLISH then a raw WITHDRAW with NO authorization.
  const master = "b0000000-0000-0000-0000-000000000001";
  const golden = "b0000000-0000-0000-0000-000000000002";
  // The AFTER INSERT trigger records the PUBLISH decision automatically (needs actor context);
  // then a raw legacy WITHDRAW is appended with NO authorization — the true latest decision.
  psql(`
    SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${ACTOR}';
    INSERT INTO mdm_data.master_entity(id,tenant_id,entity_type,created_at)
      VALUES ('${master}','${TENANT}','supplier',now());
    INSERT INTO mdm_data.golden_record_version(id,tenant_id,master_entity_id,version,schema_version,payload,quality_score,status,calculated_at,published_at,lifecycle_state)
      VALUES ('${golden}','${TENANT}','${master}',1,1,'{"legalName":"Legacy Co"}'::jsonb,0.9,'published',now(),now(),'published');
    INSERT INTO mdm_audit.publication_decision(id,tenant_id,master_entity_id,decision,golden_record_version_id,golden_version,decided_by,reason,decided_at)
      VALUES (gen_random_uuid(),'${TENANT}','${master}','WITHDRAW',NULL,NULL,'${ACTOR}','legacy raw withdraw',now());`);

  process.stdout.write("[seed] model + matrix + legacy snapshot + legacy-withdraw master\n");

  apply(all.find((f) => /^V0025__/.test(f)));
  process.stdout.write("[apply] V0025\n");
  apply(all.find((f) => /^V0026__/.test(f)));
  process.stdout.write("[apply] V0026\n");

  // (D) An EXISTING withdrawal approval, seeded under the V0026 schema BEFORE V0027, bound to
  // the already-seeded published master/golden (b…001 / b…002) so its FKs hold. V0027 swaps the
  // V0025 actor-unique for a model/policy-aware one; this proves the immutable row is neither
  // rewritten nor deleted by that DDL and that the uniqueness migrated correctly.
  const seededApproval = "e0000000-0000-0000-0000-000000000001";
  psql(`INSERT INTO mdm_delivery.withdrawal_approval(
           id,tenant_id,master_entity_id,effective_golden_record_version_id,effective_version,
           model_version,policy,approved_by,approver_role,reason,approved_at)
         VALUES ('${seededApproval}','${TENANT}','${master}','${golden}',1,1,'p','approver-x','data_steward','seed existing approval',now());`);
  const approvalBefore = psql(`SELECT md5(t::text) FROM (SELECT * FROM mdm_delivery.withdrawal_approval WHERE id='${seededApproval}') t;`);
  const actorUniqueCols = `ARRAY['approved_by','effective_golden_record_version_id','master_entity_id','tenant_id']`;
  const modelUniqueCols = `ARRAY['approved_by','effective_golden_record_version_id','master_entity_id','model_version','policy','tenant_id']`;
  const uniqueCount = (cols) => psql(`SELECT count(*) FROM pg_constraint c
      WHERE c.conrelid='mdm_delivery.withdrawal_approval'::regclass AND c.contype='u'
        AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM unnest(c.conkey) k(n)
               JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n) = ${cols}::text[];`);
  const actorUniqueBefore = uniqueCount(actorUniqueCols);

  apply(all.find((f) => /^V0027__/.test(f)));
  process.stdout.write("[apply] V0027\n\n");

  // (A) matrix assertions
  expectSafe("NULL -> safe deny-all [] + evidence", cases.nullcase, "[]");
  expectSafe("valid bare name -> canonical /legalName + evidence", cases.bareValid, '["/legalName"]');
  expectSafe("valid pointer -> canonical /legalName + evidence", cases.ptrValid, '["/legalName"]');
  expectSafe("valid hyphen -> canonical /trade-name + evidence", cases.hyphen, '["/trade-name"]');
  expectQuarantine("underscore -> quarantine", cases.underscore);
  expectQuarantine("unknown attribute -> quarantine", cases.unknown);
  expectQuarantine("nested pointer -> quarantine", cases.nested);
  expectQuarantine("duplicate -> quarantine", cases.dup);
  expectQuarantine("non-string -> quarantine", cases.nonstring);
  expectQuarantine("mixed valid+invalid -> whole quarantine (no salvage)", cases.mixed);

  // (B) immutable legacy snapshot: bytes unchanged, invisible to app_runtime, owner sees it.
  const afterMd5 = psql(`SELECT md5(content) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='a0000000-0000-0000-0000-000000000004';`);
  ok("legacy snapshot bytes unchanged (owner-immutable)", afterMd5 === beforeMd5 && afterMd5 !== "", `part md5 before==after (${afterMd5.slice(0, 12)}…)`);
  const runtimeVisible = psql(`SET datapulse.tenant_id='${TENANT}'; SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE id='a0000000-0000-0000-0000-000000000004';`, { user: "app_runtime" }).split(/\s+/).pop();
  ok("legacy null-projection snapshot invisible to app_runtime", runtimeVisible === "0", `app_runtime sees ${runtimeVisible} rows (expected 0)`);
  const ownerVisible = psql(`SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE id='a0000000-0000-0000-0000-000000000004';`);
  ok("legacy null-projection snapshot still visible to DB owner", ownerVisible === "1", `owner sees ${ownerVisible} row`);

  // (C) quarantine inventory surfaces the legacy-withdraw master; no synthesized authorization.
  const quarantined = psql(`SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${ACTOR}';
    SELECT count(*) FROM mdm_api.list_delivery_quarantine('${TENANT}','${ACTOR}') WHERE master_entity_id='${master}';`).split(/\s+/).pop();
  ok("legacy unauthorized WITHDRAW surfaced by quarantine inventory", quarantined === "1", `inventory rows for master=${quarantined} (expected 1)`);
  const auth = psql(`SELECT count(*) FROM mdm_delivery.withdrawal_authorization WHERE tenant_id='${TENANT}' AND master_entity_id='${master}';`);
  ok("no authorization synthesized for the legacy WITHDRAW", auth === "0", `withdrawal_authorization rows=${auth} (expected 0)`);

  // (D) existing withdrawal approval survived V0027 byte-identical; uniqueness migrated.
  const approvalAfter = psql(`SELECT md5(t::text) FROM (SELECT * FROM mdm_delivery.withdrawal_approval WHERE id='${seededApproval}') t;`);
  ok("existing withdrawal approval not rewritten/deleted by V0027", approvalAfter === approvalBefore && approvalAfter !== "", `row md5 before==after (${approvalAfter.slice(0, 12)}…)`);
  const actorUniqueAfter = uniqueCount(actorUniqueCols);
  const modelUniqueAfter = uniqueCount(modelUniqueCols);
  ok("V0025 actor-unique dropped and V0027 model/policy-aware unique in force",
    actorUniqueBefore === "1" && actorUniqueAfter === "0" && modelUniqueAfter === "1",
    `actor-unique ${actorUniqueBefore}->${actorUniqueAfter}, model/policy-unique=${modelUniqueAfter}`);
  // A rollover reapproval identity (same golden+actor, NEW model_version) is now admitted...
  const rollover = psql(`INSERT INTO mdm_delivery.withdrawal_approval(id,tenant_id,master_entity_id,effective_golden_record_version_id,effective_version,model_version,policy,approved_by,approver_role,reason,approved_at)
      VALUES (gen_random_uuid(),'${TENANT}','${master}','${golden}',1,2,'p','approver-x','data_steward','rollover reapprove',now()); SELECT 'ok';`);
  ok("post-rollover fresh approval (new model_version) admitted by the new uniqueness", /ok/.test(rollover), `insert with model_version=2 for the same golden/actor succeeded`);
  // ...but an exact-identity duplicate (same golden+model_version+policy+actor) is still 23505.
  const dup = psql(`INSERT INTO mdm_delivery.withdrawal_approval(id,tenant_id,master_entity_id,effective_golden_record_version_id,effective_version,model_version,policy,approved_by,approver_role,reason,approved_at)
      VALUES (gen_random_uuid(),'${TENANT}','${master}','${golden}',1,1,'p','approver-x','data_steward','exact dup',now());`, { expectFail: true });
  ok("exact-identity duplicate approval still rejected (23505)", /23505|duplicate key/i.test(dup), `duplicate rejected: ${dup.split("\n").find((l) => /ERROR|duplicate/i.test(l))?.slice(0, 90) ?? dup.slice(0, 90)}`);

  const failed = checks.filter((c) => !c.pass);
  process.stdout.write(`\n${checks.length - failed.length}/${checks.length} upgrade oracle checks passed\n`);
  if (failed.length) process.exitCode = 1;
} catch (e) {
  process.stdout.write(`\nFATAL: ${e.message}\n`);
  process.exitCode = 1;
} finally {
  teardown();
}
