// P2-I4 outcome A — populated migration-upgrade oracle for the V0039 observability functions.
//
// Throwaway-postgres phases (style of tools/delivery-v0034-upgrade.mjs):
//
//   PHASE 1 — CLEAN INSTALL V0001..V0039. The two read-only ops functions exist, are STABLE
//     (no volatile writes), and are EXECUTE-able by app_worker ONLY (never app_runtime, never
//     PUBLIC) — the same least-privilege shape as the other worker-pool functions.
//
//   PHASE 2 — POPULATED V0038 -> V0039 UPGRADE. Apply V0001..V0038, SEED a realistic operational
//     state (backlog events with delivered/dead-lettered exclusions; stale / fresh / failed /
//     never-installed / unvalidated-ack / inactive subscriptions; BUILDING, FAILED, dirty- and
//     clean-RECLAIMED snapshots), apply V0039 and prove:
//       (a) the upgrade changes NO pre-existing row and NO schema surface (tables/columns/RLS
//           fingerprint byte-identical);
//       (b) ops_pipeline_backlog() under a live app_worker SET ROLE returns EXACTLY the seeded
//           truth per consumer (delivered/dead-lettered excluded, ages real);
//       (c) ops_delivery_summary() returns EXACTLY the seeded truth, including the
//           deliverability rule: an ack of an unvalidated-projection snapshot NEVER counts as
//           installed;
//       (d) the functions read live truth: recording a delivered attempt immediately drains
//           the backlog count (anti-vacuous mutation);
//       (e) app_runtime gets a live 42501 on both functions.
//
// Exit 0 iff all checks pass. Usage: node tools/ops-v0039-upgrade.mjs
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const MIG = join(ROOT, "database", "migrations");
const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const IMG = `postgres:${versions.postgres}-alpine${versions.alpine}`;
const TENANT = "11111111-1111-1111-1111-111111111111";
const ALL = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();
// The populated upgrade must apply exactly V0001..V0038 first. Filtering only "not V0039"
// accidentally pulled later migrations into the pre-upgrade corpus once V0040+ existed.
const UP_TO_V0038 = ALL.filter((f) => Number(f.slice(1, 5)) < 39);

// =====================================================================
// Child-proof completion receipt (mirrors tools/delivery-v0034-upgrade.mjs): the child writes
// an HMAC receipt bound to a per-run challenge/secret, the V0039 oracle digest and the EXACT
// mandatory check set; the outer runner additionally requires the primary-observation line on
// the child's REAL stdout (nonce of this run) so a receipt computed without a real spawn can
// never be accepted.
// =====================================================================
const V39_RECEIPT_PROTOCOL = "datapulse-ops-v0039-upgrade/1";

export function opsV39UpgradeOracleDigest(root) {
  const dir = join(root, "database", "migrations");
  const files = readdirSync(dir).filter((f) => /^V0039__.*\.sql$/u.test(f)).sort();
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(join(dir, f)));
  return h.digest("hex");
}

const MANDATORY_CHECK_NAMES = [
  "clean install: both ops observability functions exist",
  "clean install: ops functions EXECUTE by app_worker ONLY (never app_runtime, never PUBLIC)",
  "clean install: ops functions are STABLE (read-only intent declared)",
  "upgrade: V0039 applies on populated data; rows and schema surface byte-identical",
  "upgrade: pipeline backlog matches seeded truth per consumer (exclusions + ages)",
  "upgrade: delivery summary matches seeded truth (stale/failed/never/building/failed-build/reclaimed/dead-letter)",
  "upgrade: unvalidated-projection ack never counts as installed (deliverability rule)",
  "upgrade: delivered attempt drains the backlog live (anti-vacuous mutation)",
  "upgrade: app_runtime gets a live 42501 on both ops functions",
];

function v39ReceiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [V39_RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
}

export function verifyOpsV39UpgradeReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — upgrade probe did not run to completion` }; }
  if (receipt.protocol !== V39_RECEIPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = opsV39UpgradeOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt migration-oracle digest does not match the on-disk V0039" };
  const executed = Array.isArray(receipt.executedNames) ? [...receipt.executedNames].sort() : [];
  const mandatory = [...MANDATORY_CHECK_NAMES].sort();
  if (executed.length !== mandatory.length || executed.some((n, i) => n !== mandatory[i])) {
    return { ok: false, reason: "receipt executed-check set is not exactly the mandatory set" };
  }
  if (receipt.count !== executed.length) return { ok: false, reason: "receipt count does not match its executed set" };
  const expected = createHmac("sha256", secret)
    .update(v39ReceiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count }))
    .digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok", proof: receipt.hmac };
}

const V39_OBSERVE_MARK = "[ops-v0039-upgrade-observed]";
function emitObservation(checks) {
  const nonce = process.env.OPS_V39_UPGRADE_RECEIPT_OBSERVE_NONCE;
  if (!nonce) return;
  const resultsDigest = createHash("sha256").update(Buffer.from(checks.map((c) => `${c.name}=${c.pass}`).join("|"), "utf8")).digest("hex");
  process.stdout.write(`${V39_OBSERVE_MARK} ${V39_RECEIPT_PROTOCOL} ${nonce} ${resultsDigest}\n`);
}

function writeV39Receipt(checks) {
  const passed = new Set(checks.filter((c) => c.pass).map((c) => c.name));
  const executedNames = [...MANDATORY_CHECK_NAMES].filter((n) => passed.has(n)).sort();
  const allPassed = checks.every((c) => c.pass) && executedNames.length === MANDATORY_CHECK_NAMES.length;
  const rp = process.env.OPS_V39_UPGRADE_RECEIPT_PATH, rc = process.env.OPS_V39_UPGRADE_RECEIPT_CHALLENGE, rs = process.env.OPS_V39_UPGRADE_RECEIPT_SECRET;
  if (!allPassed || !rp || !rc || !rs) return null;
  const oracleDigest = opsV39UpgradeOracleDigest(ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", rs).update(v39ReceiptMessage({ challenge: rc, oracleDigest, executedNames, count })).digest("hex");
  writeFileSync(rp, JSON.stringify({ protocol: V39_RECEIPT_PROTOCOL, challenge: rc, oracleDigest, executedNames, count, hmac }));
  return rp;
}

function sh(a, o = {}) { return spawnSync(a[0], a.slice(1), { encoding: "utf8", ...o }); }
function sleep(ms) { const b = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(b), 0, 0, ms); }
function psql(cn, sql, { expectFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (expectFail) { if (r.status === 0) throw new Error(`expected failure, succeeded: ${out}`); return out; }
  if (r.status !== 0) throw new Error(`psql failed: ${out}`);
  return out;
}
function apply(cn, file) { const r = sh(["docker", "exec", "-i", cn, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"], { input: readFileSync(join(MIG, file), "utf8") }); if (r.status !== 0) throw new Error(`apply ${file}: ${(r.stdout ?? "") + (r.stderr ?? "")}`); }
function startDb() {
  const cn = `${process.env.PROBE_CONTAINER_NAMESPACE ?? ""}ops-v0039-upgrade-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) throw new Error("run failed");
  let g = 0; for (let i = 0; i < 90; i++) { const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" }); if (p.status === 0 && (p.stdout ?? "").trim() === "1") { if (++g >= 3) break; } else g = 0; sleep(1000); } if (g < 3) throw new Error("not ready"); return cn;
}

const checks = [];
const ok = (name, cond, detail) => { checks.push({ name, pass: !!cond }); process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name} — ${detail}\n`); };

const grant = (cn, role, fn) => psql(cn, `SELECT has_function_privilege('${role}', p.oid, 'EXECUTE') FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND p.proname='${fn}' LIMIT 1;`);

// Schema+row fingerprint used to prove V0039 is a pure-function migration on populated data.
function surfaceFingerprint(cn) {
  return psql(cn, `SELECT md5(
      (SELECT coalesce(string_agg(table_schema||'.'||table_name, ',' ORDER BY table_schema, table_name), '') FROM information_schema.tables WHERE table_schema LIKE 'mdm_%')
    ||'#'|| (SELECT coalesce(string_agg(table_schema||'.'||table_name||'.'||column_name||':'||data_type, ',' ORDER BY table_schema, table_name, ordinal_position), '') FROM information_schema.columns WHERE table_schema LIKE 'mdm_%')
    ||'#'|| (SELECT coalesce(string_agg(schemaname||'.'||tablename||'.'||policyname, ',' ORDER BY schemaname, tablename, policyname), '') FROM pg_policies WHERE schemaname LIKE 'mdm_%'));`);
}
function rowFingerprint(cn) {
  return psql(cn, `SELECT md5(
      (SELECT coalesce(string_agg(md5(to_jsonb(o)::text), ',' ORDER BY o.event_id), '') FROM mdm_delivery.outbox_event o)
    ||'#'|| (SELECT coalesce(string_agg(md5(to_jsonb(a)::text), ',' ORDER BY a.id), '') FROM mdm_delivery.delivery_attempt a)
    ||'#'|| (SELECT coalesce(string_agg(md5(to_jsonb(s)::text), ',' ORDER BY s.id), '') FROM mdm_delivery.delivery_snapshot s)
    ||'#'|| (SELECT coalesce(string_agg(md5(to_jsonb(k)::text), ',' ORDER BY k.id), '') FROM mdm_delivery.delivery_ack k));`);
}

// Seed the populated pre-V0039 world. Returns ids needed by the checks.
function seed(cn) {
  const ids = {
    e1: randomUUID(), e2: randomUUID(), e3: randomUUID(),
    // (tenant, consumer, entity_type) is UNIQUE on delivery_subscription — one consumer per
    // subscription keeps the seed within the real constraint surface.
    c1: randomUUID(), c2: randomUUID(), c3: randomUUID(), c4: randomUUID(), c5: randomUUID(), c6: randomUUID(),
    s1: randomUUID(), s2: randomUUID(), s3: randomUUID(), s4: randomUUID(), s5: randomUUID(), s6: randomUUID(),
    p1: randomUUID(), p2: randomUUID(), p3: randomUUID(), p4: randomUUID(), p5: randomUUID(), p6: randomUUID(),
    sn1: randomUUID(), sn2: randomUUID(), sn3: randomUUID(), sn5: randomUUID(), sn6: randomUUID(),
    snBuilding: randomUUID(), snFailed: randomUUID(), snDirty: randomUUID(), snClean: randomUUID(),
  };
  const snap = (id, sub, proj, state, gen, finalizedAgo, extra = "") =>
    `INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,stream_sha256,finalized_at,retained_at_least_until,created_at,created_by)
      VALUES ('${id}','${TENANT}','${sub}','${proj}',1,1,'supplier','${state}',${gen}, now()-interval '${finalizedAgo}','application/x-ndjson',1,1,10, repeat('a',64), ${state === "BUILDING" ? "NULL" : `now()-interval '${finalizedAgo}'`}, now()-interval '${finalizedAgo}'+interval '24 hours', now()-interval '${finalizedAgo}','seed');${extra}\n`;
  const projection = (id, sub, validated) =>
    `INSERT INTO mdm_delivery.delivery_projection(id,tenant_id,subscription_id,revision,contract_revision,field_allowlist,validated_model_version,created_at,created_by)
      VALUES ('${id}','${TENANT}','${sub}',1,1,'[]'::jsonb,${validated ? "1" : "NULL"},now(),'seed');\n`;
  const subscription = (id, consumerId, active) =>
    `INSERT INTO mdm_delivery.delivery_subscription(id,tenant_id,consumer_id,entity_type,active,target_freshness_seconds,created_at,created_by)
      VALUES ('${id}','${TENANT}','${consumerId}','supplier',${active},900,now(),'seed');\n`;
  const ack = (consumerId, sub, snapId, gen, outcome, agoMinutes) =>
    `INSERT INTO mdm_delivery.delivery_ack(id,tenant_id,consumer_id,subscription_id,snapshot_id,snapshot_generation,outcome,error_code,error_message,acknowledged_at)
      VALUES (gen_random_uuid(),'${TENANT}','${consumerId}','${sub}','${snapId}',${gen},'${outcome}',${outcome === "FAILED" ? "'X-CODE','seeded failure'" : "NULL,NULL"},now()-interval '${agoMinutes} minutes');\n`;
  const outbox = (id, type, agoHours) =>
    `INSERT INTO mdm_delivery.outbox_event(event_id,tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,occurred_at,correlation_id,causation_id,payload)
      VALUES ('${id}','${TENANT}','${type}','seed','${randomUUID()}',1,now()-interval '${agoHours} hours','${randomUUID()}','${randomUUID()}','{}'::jsonb);\n`;
  const attempt = (eventId, consumer, status) =>
    `INSERT INTO mdm_delivery.delivery_attempt(id,tenant_id,event_id,consumer,attempt,status,attempted_at,error_code)
      VALUES (gen_random_uuid(),'${TENANT}','${eventId}','${consumer}',1,'${status}',now(),NULL);\n`;

  let dml = `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='seed'; SET session_replication_role=replica;\n`;
  // Backlog: E1 unclaimed (2h) counts for matching AND golden; E2 (3h) delivered for matching
  // -> excluded there but still golden backlog; E3 (1h) dead-lettered for publication ->
  // excluded from backlog, counted as a dead-letter event.
  dml += outbox(ids.e1, "source-record.received.v1", 2);
  dml += outbox(ids.e2, "source-record.received.v1", 3);
  dml += attempt(ids.e2, "matching", "delivered");
  dml += outbox(ids.e3, "golden-record.published.v1", 1);
  dml += attempt(ids.e3, "publication", "dead-lettered");
  // Delivery: one consumer per subscription (UNIQUE constraint), six subscriptions.
  const consumers = [ids.c1, ids.c2, ids.c3, ids.c4, ids.c5, ids.c6];
  consumers.forEach((cid, index) => {
    dml += `INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,display_name,active,created_at,created_by) VALUES ('${cid}','${TENANT}','iss-v39','sub-v39-${index}','V39-${index}',true,now(),'seed');\n`;
  });
  dml += subscription(ids.s1, ids.c1, true) + subscription(ids.s2, ids.c2, true) + subscription(ids.s3, ids.c3, true)
       + subscription(ids.s4, ids.c4, true) + subscription(ids.s5, ids.c5, true) + subscription(ids.s6, ids.c6, false);
  dml += projection(ids.p1, ids.s1, true) + projection(ids.p2, ids.s2, true) + projection(ids.p3, ids.s3, true)
       + projection(ids.p4, ids.s4, true) + projection(ids.p5, ids.s5, false) + projection(ids.p6, ids.s6, true);
  // S1: stale (installed 2 days ago, target 900s). S2: fresh (installed seconds ago).
  dml += snap(ids.sn1, ids.s1, ids.p1, "READY", 100, "2 days") + ack(ids.c1, ids.s1, ids.sn1, 100, "INSTALLED", 2 * 24 * 60);
  dml += snap(ids.sn2, ids.s2, ids.p2, "READY", 101, "1 second") + ack(ids.c2, ids.s2, ids.sn2, 101, "INSTALLED", 0);
  // S3: effective FAILED. S4: never installed. S5: only an UNVALIDATED-projection ack.
  dml += snap(ids.sn3, ids.s3, ids.p3, "READY", 102, "1 hour") + ack(ids.c3, ids.s3, ids.sn3, 102, "FAILED", 30);
  dml += snap(ids.sn5, ids.s5, ids.p5, "READY", 103, "1 hour") + ack(ids.c5, ids.s5, ids.sn5, 103, "INSTALLED", 30);
  // S6 (inactive): stale installed ack that must NOT count anywhere.
  dml += snap(ids.sn6, ids.s6, ids.p6, "READY", 104, "3 days") + ack(ids.c6, ids.s6, ids.sn6, 104, "INSTALLED", 3 * 24 * 60);
  // Snapshot states: one BUILDING (30 min old), one FAILED build, one dirty RECLAIMED (residual
  // part), one clean RECLAIMED.
  dml += snap(ids.snBuilding, ids.s2, ids.p2, "BUILDING", 105, "30 minutes");
  dml += snap(ids.snFailed, ids.s2, ids.p2, "FAILED", 106, "45 minutes");
  dml += snap(ids.snDirty, ids.s1, ids.p1, "RECLAIMED", 107, "4 days",
    `INSERT INTO mdm_delivery.delivery_snapshot_part(id,tenant_id,snapshot_id,part_number,item_count,byte_count,sha256,content,created_at)
      VALUES (gen_random_uuid(),'${TENANT}','${ids.snDirty}',1,1,10, repeat('b',64), convert_to('residual','UTF8'), now()-interval '4 days');`);
  dml += snap(ids.snClean, ids.s1, ids.p1, "RECLAIMED", 108, "5 days");
  dml += "SET session_replication_role=DEFAULT;";
  psql(cn, dml);
  return ids;
}

const near = (value, expected, tolerance) => Math.abs(value - expected) <= tolerance;

async function run() {
  let cleanCn, upgCn;
  try {
    // ---------- PHASE 1: clean install ----------
    cleanCn = startDb();
    for (const f of ALL) apply(cleanCn, f);
    const fns = psql(cleanCn, "SELECT string_agg(proname, ',' ORDER BY proname) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND proname IN ('ops_pipeline_backlog','ops_delivery_summary');");
    ok("clean install: both ops observability functions exist", fns === "ops_delivery_summary,ops_pipeline_backlog", `functions=${fns}`);
    const bw = grant(cleanCn, "app_worker", "ops_pipeline_backlog"), br = grant(cleanCn, "app_runtime", "ops_pipeline_backlog");
    const sw = grant(cleanCn, "app_worker", "ops_delivery_summary"), sr = grant(cleanCn, "app_runtime", "ops_delivery_summary");
    const bp = psql(cleanCn, "SELECT has_function_privilege('public', 'mdm_api.ops_pipeline_backlog()', 'EXECUTE');");
    const sp = psql(cleanCn, "SELECT has_function_privilege('public', 'mdm_api.ops_delivery_summary()', 'EXECUTE');");
    ok("clean install: ops functions EXECUTE by app_worker ONLY (never app_runtime, never PUBLIC)",
      bw === "t" && sw === "t" && br === "f" && sr === "f" && bp === "f" && sp === "f",
      `backlog w/r/p=${bw}/${br}/${bp}; summary w/r/p=${sw}/${sr}/${sp}`);
    const volat = psql(cleanCn, "SELECT string_agg(proname||'='||provolatile::text, ',' ORDER BY proname) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND proname IN ('ops_pipeline_backlog','ops_delivery_summary');");
    ok("clean install: ops functions are STABLE (read-only intent declared)", volat === "ops_delivery_summary=s,ops_pipeline_backlog=s", volat);
    process.stdout.write("[phase1] clean V0001..V0039 verified\n\n");

    // ---------- PHASE 2: populated V0038 -> V0039 ----------
    upgCn = startDb();
    for (const f of UP_TO_V0038) apply(upgCn, f);
    const ids = seed(upgCn);
    const surfaceBefore = surfaceFingerprint(upgCn);
    const rowsBefore = rowFingerprint(upgCn);
    apply(upgCn, ALL.find((f) => /^V0039__/.test(f)));
    const surfaceAfter = surfaceFingerprint(upgCn);
    const rowsAfter = rowFingerprint(upgCn);
    ok("upgrade: V0039 applies on populated data; rows and schema surface byte-identical",
      surfaceBefore === surfaceAfter && rowsBefore === rowsAfter,
      `surface ${surfaceBefore === surfaceAfter ? "identical" : "CHANGED"}; rows ${rowsBefore === rowsAfter ? "identical" : "CHANGED"}`);

    const backlog = psql(upgCn, "SET ROLE app_worker; SELECT consumer||':'||backlog_count||':'||round(oldest_age_seconds) FROM mdm_api.ops_pipeline_backlog() ORDER BY consumer;").split("\n");
    const byConsumer = Object.fromEntries(backlog.map((line) => { const [c, n, age] = line.split(":"); return [c, { n: Number(n), age: Number(age) }]; }));
    ok("upgrade: pipeline backlog matches seeded truth per consumer (exclusions + ages)",
      byConsumer.matching?.n === 1 && near(byConsumer.matching.age, 7200, 300)
      && byConsumer.golden?.n === 2 && near(byConsumer.golden.age, 10800, 300)
      && byConsumer.publication?.n === 0 && byConsumer.publication.age === 0,
      `matching=${JSON.stringify(byConsumer.matching)} golden=${JSON.stringify(byConsumer.golden)} publication=${JSON.stringify(byConsumer.publication)}`);

    const summaryRow = psql(upgCn, "SET ROLE app_worker; SELECT subscriptions_active||'|'||freshness_stale||'|'||ack_failed||'|'||never_installed||'|'||snapshots_building||'|'||round(building_oldest_age_seconds)||'|'||snapshots_failed||'|'||reclaimed_pending_cleanup||'|'||dead_letter_events||'|'||(db_size_bytes>0) FROM mdm_api.ops_delivery_summary();");
    const [act, stale, failed, never, building, buildAge, failedBuilds, dirty, dead, sizeOk] = summaryRow.split("|");
    ok("upgrade: delivery summary matches seeded truth (stale/failed/never/building/failed-build/reclaimed/dead-letter)",
      act === "5" && stale === "1" && failed === "1" && building === "1" && near(Number(buildAge), 1800, 300)
      && failedBuilds === "1" && dirty === "1" && dead === "1" && sizeOk === "true",
      `active=${act}/5 stale=${stale}/1 ackFailed=${failed}/1 neverInstalled=${never} building=${building}/1 age=${buildAge}~1800 failedBuilds=${failedBuilds}/1 dirtyReclaimed=${dirty}/1 deadLetter=${dead}/1 dbSize>0=${sizeOk}`);

    // The unvalidated-projection ack (S5) must be classified never-installed: expected 2 = S4 + S5.
    ok("upgrade: unvalidated-projection ack never counts as installed (deliverability rule)",
      never === "2", `never_installed=${never} (S4 no-ack + S5 unvalidated-ack) — an S5 counted as installed/stale would make this 1`);

    psql(upgCn, `SET session_replication_role=replica; INSERT INTO mdm_delivery.delivery_attempt(id,tenant_id,event_id,consumer,attempt,status,attempted_at,error_code)
      VALUES (gen_random_uuid(),'${TENANT}','${ids.e1}','matching',2,'delivered',now(),NULL); SET session_replication_role=DEFAULT;`);
    const drained = psql(upgCn, "SET ROLE app_worker; SELECT backlog_count FROM mdm_api.ops_pipeline_backlog() WHERE consumer='matching';");
    ok("upgrade: delivered attempt drains the backlog live (anti-vacuous mutation)", drained === "0", `matching backlog after delivered attempt=${drained}`);

    const deniedB = psql(upgCn, "SET ROLE app_runtime; SELECT * FROM mdm_api.ops_pipeline_backlog();", { expectFail: true });
    const deniedS = psql(upgCn, "SET ROLE app_runtime; SELECT * FROM mdm_api.ops_delivery_summary();", { expectFail: true });
    ok("upgrade: app_runtime gets a live 42501 on both ops functions",
      /permission denied/i.test(deniedB) && /permission denied/i.test(deniedS),
      `backlog -> ${deniedB.split("\n")[0].slice(0, 60)}; summary -> ${deniedS.split("\n")[0].slice(0, 60)}`);
  } finally {
    for (const cn of [cleanCn, upgCn]) if (cn) sh(["docker", "rm", "-f", cn]);
  }

  const failedChecks = checks.filter((c) => !c.pass).length;
  emitObservation(checks);
  writeV39Receipt(checks);
  process.stdout.write(`\nOPS-V0039-UPGRADE: ${checks.length - failedChecks}/${checks.length} ${failedChecks === 0 ? "PASS" : "FAIL"}\n`);
  process.exitCode = failedChecks === 0 ? 0 : 1;
}

// Import-only consumers (the full-gate runner) use the exported verify/digest helpers; the
// probe itself runs only when spawned directly.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run().catch((error) => { process.stderr.write(`ops-v0039-upgrade: fatal: ${error.stack ?? error.message}\n`); process.exitCode = 1; });
}
