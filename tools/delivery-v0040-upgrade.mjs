// P2-I5-C1 — populated-upgrade oracle for V0040 (bounded retry, terminal quarantine, redrive).
//
// Every delivery-semantics migration in this repository carries its own upgrade oracle (V0030,
// V0034, V0039). V0040 changes the TERMINAL SEMANTICS of the pipeline on live data — which events
// are claimable, which are abandoned, and what the dead-letter gauge means — so it needs one too.
//
// The behaviour under test cannot be proven by a unit test: the retry budget deliberately lives in
// mdm_api.record_delivery_attempt, the single write path, so that all three consumers share ONE
// definition of "spent" and so that a stale in-flight worker cannot undo an operator's redrive.
// A mocked port would only re-assert whatever it was stubbed with. This runs against a real
// PostgreSQL, applying the real migrations.
//
// PHASE 1 — clean install V0001..V0042: the new objects exist with the right privileges,
//           volatility and RLS, and app_runtime cannot reach the worker write path.
// PHASE 2 — populated V0039 -> V0040: zero rows change, the schema surface grows by exactly the
//           additive column/index/table/views, and no historical event is retroactively buried.
// PHASE 3 — live semantics on seeded data: explicit event budget, infrastructure safety,
//           quarantine, redrive, claim fencing, and the "delivered is absolutely terminal" invariant.
//
// Usage: node tools/delivery-v0040-upgrade.mjs
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const CANDIDATE_ROOT = resolve(import.meta.dirname, "..");
// The proposed copy lives one directory deeper than its installed counterpart.
// Resolve both layouts so the child can be executed directly during bundle review
// as well as after a human installs it at tools/delivery-v0040-upgrade.mjs.
const ROOT = existsSync(join(CANDIDATE_ROOT, "versions.json")) ? CANDIDATE_ROOT : resolve(CANDIDATE_ROOT, "..");
const MIG = join(ROOT, "database", "migrations");
const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
const IMG = `postgres:${versions.postgres}-alpine${versions.alpine}`;
const TENANT = "11111111-1111-1111-1111-111111111111";
const OPERATOR = "operator-oscar";

const ALL = readdirSync(MIG).filter((f) => /^V\d{4}__.*\.sql$/.test(f)).sort();
// Everything strictly before V0040 — expressed as a numeric bound, not as "not V0040", so that
// V0041 cannot silently join the pre-upgrade set the way V0040 joined ops-v0039-upgrade.mjs's.
const BEFORE_V0040 = ALL.filter((f) => Number(f.slice(1, 5)) < 40);
const V0040 = ALL.find((f) => Number(f.slice(1, 5)) === 40);
const V0041 = ALL.find((f) => Number(f.slice(1, 5)) === 41);
const AFTER_V0040 = ALL.filter((f) => Number(f.slice(1, 5)) > 40);
const AFTER_V0041 = ALL.filter((f) => Number(f.slice(1, 5)) > 41);

// The full gate never trusts an exit code alone for a mandatory child stage. This
// receipt binds the real V0040 oracle bytes and the exact live-check set to the
// runner's per-run challenge/secret. Importers may call the verifier without
// starting a database, which lets the parent independently authenticate the
// child's result before it records its own stage receipt.
const V40_RECEIPT_PROTOCOL = "datapulse-delivery-v0040-upgrade/1";
const MANDATORY_CHECK_NAMES = [
  "clean install: every pipeline retry/quarantine object exists",
  "clean install: delivery_attempt carries the failure class",
  "clean install: the redrive watermark is tenant-isolated with FORCED RLS",
  "clean install: the worker claim fence is tenant-isolated with FORCED RLS",
  "clean install: the watermark is append-only and cannot re-run a delivered consumer",
  "clean install: worker write paths stay worker-only; redrive is runtime-only, never PUBLIC",
  "clean install: every observability aggregate still declares read-only intent",
  "clean install: both state views run with the invoker's rights (tenant scoping is not bypassed)",
  "upgrade: V0040 changes no existing row",
  "upgrade: the schema surface grows by exactly the additive column, table and views",
  "upgrade: V0041 adds the delivered-attempt partial index before V0042",
  "upgrade: V0041 hot paths use anti-joins before V0042 replaces the claim body",
  "upgrade: a long-failing historical event is NOT retroactively quarantined",
  "upgrade: the historical event is still counted as outstanding work",
  "upgrade: an already-delivered consumer stays delivered",
  "upgrade: legacy NULL classifications do not spend the new event budget",
  "budget: exactly the declared number of event-class failures reaches a terminal state",
  "quarantine is audited as a system act",
  "the quarantined event appears in the operator inventory with its diagnostic",
  "a quarantined event stops holding the backlog open",
  "the inventory view and the state machine agree as sets",
  "an infrastructure failure never spends the event budget",
  "infrastructure failures remain retryable beyond the event budget",
  "the token claim fence prevents an immediate duplicate claim",
  "redrive refuses a role that is not the platform operator",
  "redrive refuses an actor without a database-authoritative role binding",
  "an authorized redrive appends a watermark and rewrites no attempt",
  "the redriven event becomes claimable again",
  "the redrive keeps the abandoned history instead of deleting it",
  "a redriven event is counted as outstanding work and retrying metrics reset",
  "redrive refuses an event that is merely retrying (it is not a nudge)",
  "the budget restarts after a redrive, so an unfixed cause simply returns to quarantine",
  "the two views still agree as sets once redriven and re-quarantined triples exist",
  "a stale pre-redrive claim cannot append a post-redrive attempt",
  "the legacy acknowledgement overload cannot bypass a post-redrive generation fence",
  "a fixed cause drives the event to delivered",
  "a delivered consumer can never be redriven through the command",
  "a delivered consumer can never be redriven by a direct insert either",
  "the redrive watermark itself is append-only",
];

export function deliveryV0040UpgradeOracleDigest(root) {
  const dir = join(root, "database", "migrations");
  const files = readdirSync(dir).filter((f) => /^V0040__.*\.sql$/u.test(f)).sort();
  const h = createHash("sha256");
  for (const file of files) h.update(readFileSync(join(dir, file)));
  return h.digest("hex");
}

function v40ReceiptMessage({ challenge, oracleDigest, executedNames, count }) {
  return [V40_RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames.join(""), String(count)].join("\n");
}

export function verifyDeliveryV0040UpgradeReceipt({ root, receiptPath, challenge, secret }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch (error) { return { ok: false, reason: `receipt unreadable at ${receiptPath} (${error.message}) — V0040 upgrade probe did not run to completion` }; }
  if (receipt.protocol !== V40_RECEIPT_PROTOCOL) return { ok: false, reason: `receipt protocol mismatch (${receipt.protocol})` };
  if (receipt.challenge !== challenge) return { ok: false, reason: "receipt challenge does not match this run's challenge" };
  const oracleDigest = deliveryV0040UpgradeOracleDigest(root);
  if (receipt.oracleDigest !== oracleDigest) return { ok: false, reason: "receipt migration-oracle digest does not match the on-disk V0040" };
  const executed = Array.isArray(receipt.executedNames) ? [...receipt.executedNames].sort() : [];
  const mandatory = [...MANDATORY_CHECK_NAMES].sort();
  if (executed.length !== mandatory.length || executed.some((name, index) => name !== mandatory[index])) {
    return { ok: false, reason: `receipt executed-check set is not exactly the ${mandatory.length} mandatory live checks` };
  }
  if (receipt.count !== executed.length) return { ok: false, reason: "receipt count does not match its executed set" };
  const expected = createHmac("sha256", secret)
    .update(v40ReceiptMessage({ challenge, oracleDigest, executedNames: executed, count: receipt.count }))
    .digest("hex");
  if (typeof receipt.hmac !== "string" || receipt.hmac.length !== expected.length) return { ok: false, reason: "receipt hmac missing or malformed" };
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ receipt.hmac.charCodeAt(i);
  if (diff !== 0) return { ok: false, reason: "receipt hmac does not verify under this run's secret" };
  return { ok: true, reason: "ok", proof: receipt.hmac };
}

const V40_OBSERVE_MARK = "[delivery-v0040-upgrade-observed]";
function emitObservation(checks) {
  const nonce = process.env.DELIVERY_V40_UPGRADE_RECEIPT_OBSERVE_NONCE;
  if (!nonce) return;
  const resultsDigest = createHash("sha256").update(Buffer.from(checks.map((check) => `${check.name}=${check.pass}`).join("|"), "utf8")).digest("hex");
  process.stdout.write(`${V40_OBSERVE_MARK} ${V40_RECEIPT_PROTOCOL} ${nonce} ${resultsDigest}\n`);
}

function writeV40Receipt(checks) {
  const passed = new Set(checks.filter((check) => check.pass).map((check) => check.name));
  const executedNames = [...MANDATORY_CHECK_NAMES].filter((name) => passed.has(name)).sort();
  const allPassed = checks.length === MANDATORY_CHECK_NAMES.length
    && checks.every((check) => check.pass)
    && executedNames.length === MANDATORY_CHECK_NAMES.length;
  const receiptPath = process.env.DELIVERY_V40_UPGRADE_RECEIPT_PATH;
  const challenge = process.env.DELIVERY_V40_UPGRADE_RECEIPT_CHALLENGE;
  const secret = process.env.DELIVERY_V40_UPGRADE_RECEIPT_SECRET;
  if (!allPassed || !receiptPath || !challenge || !secret) return null;
  const oracleDigest = deliveryV0040UpgradeOracleDigest(ROOT);
  const count = executedNames.length;
  const hmac = createHmac("sha256", secret)
    .update(v40ReceiptMessage({ challenge, oracleDigest, executedNames, count }))
    .digest("hex");
  writeFileSync(receiptPath, JSON.stringify({ protocol: V40_RECEIPT_PROTOCOL, challenge, oracleDigest, executedNames, count, hmac }));
  return receiptPath;
}

const checks = [];
const ok = (name, cond, detail) => {
  checks.push({ name, pass: !!cond });
  process.stdout.write(`${cond ? "PASS" : "FAIL"}  ${name} — ${detail}\n`);
};

function sh(argv, { input } = {}) {
  return spawnSync(argv[0], argv.slice(1), { input, encoding: "utf8", windowsHide: true });
}

function psql(cn, sql, { expectFail = false } = {}) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-tA", "-U", "postgres", "-d", "datapulse"], { input: sql });
  const out = ((r.stdout ?? "") + (r.stderr ?? "")).trim();
  if (expectFail) {
    if (r.status === 0) throw new Error(`expected failure, succeeded: ${out}`);
    return out;
  }
  if (r.status !== 0) throw new Error(`psql failed: ${out}`);
  return out;
}

// Returns the error text instead of throwing, so a scenario can assert WHICH error fired.
function psqlError(cn, sql) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-tA", "-U", "postgres", "-d", "datapulse"], { input: sql });
  return { failed: r.status !== 0, text: ((r.stdout ?? "") + (r.stderr ?? "")).trim() };
}

function apply(cn, file) {
  const r = sh(["docker", "exec", "-i", cn, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"],
    { input: readFileSync(join(MIG, file), "utf8") });
  if (r.status !== 0) throw new Error(`apply ${file}: ${(r.stdout ?? "") + (r.stderr ?? "")}`);
}

function startDb() {
  const cn = `${process.env.PROBE_CONTAINER_NAMESPACE ?? ""}delivery-v0040-upgrade-${randomUUID().slice(0, 8)}`;
  sh(["docker", "rm", "-f", cn]);
  if (sh(["docker", "run", "-d", "--name", cn, "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=datapulse", IMG]).status !== 0) {
    throw new Error("docker run failed");
  }
  let good = 0;
  for (let i = 0; i < 90; i += 1) {
    const p = sh(["docker", "exec", "-i", cn, "psql", "-tA", "-U", "postgres", "-d", "datapulse"], { input: "SELECT 1;" });
    if (p.status === 0 && (p.stdout ?? "").trim() === "1") { good += 1; if (good >= 3) break; } else good = 0;
    sh(["docker", "run", "--rm", IMG, "sleep", "1"]);
  }
  if (good < 3) throw new Error("database never became ready");
  return cn;
}

// The surface fingerprint deliberately includes views and columns: V0040 is allowed to ADD the
// failure_class column, the redrive table and the two views, and nothing else.
function surface(cn) {
  return psql(cn, `SELECT
      (SELECT coalesce(string_agg(table_schema||'.'||table_name||':'||table_type, ',' ORDER BY table_schema, table_name), '') FROM information_schema.tables WHERE table_schema LIKE 'mdm_%')
      ||'#'|| (SELECT coalesce(string_agg(c.table_schema||'.'||c.table_name||'.'||c.column_name, ',' ORDER BY c.table_schema, c.table_name, c.ordinal_position), '')
                 FROM information_schema.columns c
                WHERE c.table_schema LIKE 'mdm_%'
                  AND EXISTS (SELECT 1 FROM information_schema.tables t
                                WHERE t.table_schema = c.table_schema AND t.table_name = c.table_name
                                  AND t.table_type = 'BASE TABLE'))
      ||'#'|| (SELECT coalesce(string_agg(schemaname||'.'||tablename||'.'||policyname, ',' ORDER BY schemaname, tablename, policyname), '') FROM pg_policies WHERE schemaname LIKE 'mdm_%');`);
}

function surfaceParts(value) {
  const [tables = "", columns = "", policies = ""] = value.split("#");
  return {
    tables: new Set(tables ? tables.split(",") : []),
    columns: new Set(columns ? columns.split(",") : []),
    policies: new Set(policies ? policies.split(",") : []),
  };
}

function exactSurfaceDelta(before, after, expected) {
  return ["tables", "columns", "policies"].every((kind) => {
    const added = [...after[kind]].filter((value) => !before[kind].has(value)).sort();
    const removed = [...before[kind]].filter((value) => !after[kind].has(value)).sort();
    return removed.length === 0 && JSON.stringify(added) === JSON.stringify([...expected[kind]].sort());
  });
}

function rows(cn) {
  return psql(cn, `SELECT md5(
      (SELECT coalesce(string_agg(md5(to_jsonb(o)::text), ',' ORDER BY o.event_id), '') FROM mdm_delivery.outbox_event o)
    ||'#'|| (SELECT coalesce(string_agg(a.id::text||a.status||a.attempt::text, ',' ORDER BY a.id), '') FROM mdm_delivery.delivery_attempt a)
    ||'#'|| (SELECT coalesce(string_agg(md5(to_jsonb(m)::text), ',' ORDER BY m.id), '') FROM mdm_data.master_entity m));`);
}

const outboxRow = (id, type, agoHours) =>
  `INSERT INTO mdm_delivery.outbox_event(event_id,tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,occurred_at,correlation_id,causation_id,payload)
   VALUES ('${id}','${TENANT}','${type}','seed','${randomUUID()}',1,now()-interval '${agoHours} hours','${randomUUID()}','${randomUUID()}','{}'::jsonb);`;

// A pre-V0040 attempt row: failure_class is NULL, exactly as every historical row is.
const legacyAttempt = (eventId, consumer, attempt, status) =>
  `INSERT INTO mdm_delivery.delivery_attempt(id,tenant_id,event_id,consumer,attempt,status,attempted_at,error_code)
   VALUES (gen_random_uuid(),'${TENANT}','${eventId}','${consumer}',${attempt},'${status}',now()-interval '1 hour',NULL);`;

const asWorker = (sql) => `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='pipeline-worker'; ${sql}`;
const recordFailure = (eventId, consumer, cls) =>
  `SELECT mdm_api.record_delivery_attempt('${TENANT}'::uuid,'${eventId}'::uuid,'${consumer}','retryable-failure','probe',${cls === null ? "NULL" : `'${cls}'`});`;
const claimFor = (cn, eventId, eventType, consumer) =>
  psql(cn, asWorker(`WITH claimed AS MATERIALIZED (
      SELECT * FROM mdm_api.claim_pipeline_events_with_token('${consumer}',ARRAY['${eventType}']::text[],1000)
    ), target AS (
      SELECT claim_id FROM claimed WHERE event_id='${eventId}'
    ), removed AS (
      DELETE FROM mdm_delivery.pipeline_claim
       WHERE tenant_id='${TENANT}'::uuid AND consumer='${consumer}' AND event_id <> '${eventId}'::uuid
      RETURNING claim_id
    )
    SELECT claim_id FROM target;`));
const recordTokenAttempt = (cn, eventId, eventType, consumer, status, errorCode, failureClass) => {
  const claimId = claimFor(cn, eventId, eventType, consumer);
  if (!claimId) {
    const diagnostic = psql(cn, `SELECT coalesce((SELECT state FROM mdm_delivery.pipeline_event_state WHERE event_id='${eventId}' AND consumer='${consumer}'),'no-state')||'/'||
      (SELECT count(*) FROM mdm_delivery.pipeline_claim WHERE event_id='${eventId}' AND consumer='${consumer}')||'/'||
      (SELECT coalesce(max(after_attempt),0) FROM mdm_delivery.delivery_redrive WHERE event_id='${eventId}' AND consumer='${consumer}')||'/'||
      (SELECT event_type FROM mdm_delivery.outbox_event WHERE event_id='${eventId}')||'/'||
      (SELECT count(*) FROM mdm_delivery.consumer_event_policy WHERE consumer='${consumer}' AND event_type='${eventType}')||'/'||
      (SELECT count(*) FROM mdm_api.claim_pipeline_events('${consumer}',ARRAY['${eventType}']::text[],1));`);
    throw new Error(`token claim missing for ${eventId}/${consumer} (${diagnostic})`);
  }
  const errorSql = errorCode === null ? "NULL" : `'${errorCode}'`;
  const classSql = failureClass === null ? "NULL" : `'${failureClass}'`;
  return psql(cn, asWorker(`SELECT mdm_api.record_delivery_attempt('${TENANT}'::uuid,'${eventId}'::uuid,'${consumer}','${status}',${errorSql},${classSql},'${claimId}'::uuid);`));
};
const recordTokenFailure = (cn, eventId, eventType, consumer, failureClass) =>
  // The production retry schedule is intentionally exponential. Fast-forward only
  // this disposable oracle's attempt timestamps so the token fence, rather than a
  // 60-second wall-clock sleep, is what the live probe exercises.
  (recordTokenAttempt(cn, eventId, eventType, consumer, "retryable-failure", "probe", failureClass),
   psql(cn, asWorker(`SET session_replication_role=replica;
     UPDATE mdm_delivery.delivery_attempt
        SET attempted_at=clock_timestamp()-interval '1 hour'
      WHERE tenant_id='${TENANT}'::uuid AND event_id='${eventId}'::uuid AND consumer='${consumer}'
        AND status='retryable-failure';
     SET session_replication_role=DEFAULT;`)));

// ---------------------------------------------------------------------------------------------
async function run() {
  let cleanCn;
  let upgCn;
  try {
    if (!V0040) throw new Error("V0040 migration not found");

    // ---------------- PHASE 1: clean install ----------------
    cleanCn = startDb();
    for (const f of ALL) apply(cleanCn, f);

    const objects = psql(cleanCn, `SELECT string_agg(name, ',' ORDER BY name) FROM (
        SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
         WHERE (n.nspname='mdm_api' AND p.proname IN ('redrive_pipeline_event','ops_pipeline_quarantine','claim_pipeline_events_with_token'))
            OR (n.nspname='mdm_delivery' AND p.proname IN ('pipeline_retry_budget','pipeline_retry_delay'))
        UNION ALL
        SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname='mdm_delivery' AND c.relname IN ('pipeline_event_state','pipeline_quarantine','delivery_redrive','pipeline_claim')) x;`);
    ok("clean install: every pipeline retry/quarantine object exists",
      ["delivery_redrive", "ops_pipeline_quarantine", "pipeline_event_state", "pipeline_quarantine",
        "pipeline_claim", "pipeline_retry_budget", "pipeline_retry_delay", "redrive_pipeline_event",
        "claim_pipeline_events_with_token"]
        .every((n) => objects.includes(n)), objects);

    const failureClass = psql(cleanCn, "SELECT data_type FROM information_schema.columns WHERE table_schema='mdm_delivery' AND table_name='delivery_attempt' AND column_name='failure_class';");
    ok("clean install: delivery_attempt carries the failure class", failureClass === "text", `data_type=${failureClass}`);

    const redriveRls = psql(cleanCn, "SELECT relrowsecurity::text||'/'||relforcerowsecurity::text FROM pg_class WHERE oid='mdm_delivery.delivery_redrive'::regclass;");
    ok("clean install: the redrive watermark is tenant-isolated with FORCED RLS", redriveRls === "true/true", `enable/force=${redriveRls}`);

    const claimRls = psql(cleanCn, "SELECT relrowsecurity::text||'/'||relforcerowsecurity::text FROM pg_class WHERE oid='mdm_delivery.pipeline_claim'::regclass;");
    ok("clean install: the worker claim fence is tenant-isolated with FORCED RLS", claimRls === "true/true", `enable/force=${claimRls}`);

    const redriveTriggers = psql(cleanCn, "SELECT string_agg(tgname, ',' ORDER BY tgname) FROM pg_trigger WHERE tgrelid='mdm_delivery.delivery_redrive'::regclass AND NOT tgisinternal;");
    ok("clean install: the watermark is append-only and cannot re-run a delivered consumer",
      redriveTriggers?.includes("immutable_delivery_redrive") && redriveTriggers?.includes("delivery_redrive_never_reruns_delivered"),
      redriveTriggers);

    // The worker write path must stay worker-only, while the operator command is reachable by the
    // runtime role — the one narrow, audited crack in that wall.
    const grants = psql(cleanCn, `SELECT
        has_function_privilege('app_runtime','mdm_api.record_delivery_attempt(uuid,uuid,text,text,text,text)','EXECUTE')::text||'/'||
        has_function_privilege('app_worker','mdm_api.record_delivery_attempt(uuid,uuid,text,text,text,text)','EXECUTE')::text||'/'||
        has_function_privilege('app_runtime','mdm_api.record_delivery_attempt(uuid,uuid,text,text,text,text,uuid)','EXECUTE')::text||'/'||
        has_function_privilege('app_worker','mdm_api.record_delivery_attempt(uuid,uuid,text,text,text,text,uuid)','EXECUTE')::text||'/'||
        has_function_privilege('app_runtime','mdm_api.record_delivery_attempt_internal(uuid,uuid,text,text,text,text,boolean)','EXECUTE')::text||'/'||
        has_function_privilege('app_worker','mdm_api.record_delivery_attempt_internal(uuid,uuid,text,text,text,text,boolean)','EXECUTE')::text||'/'||
        has_function_privilege('app_runtime','mdm_api.claim_pipeline_events_with_token(text,text[],integer)','EXECUTE')::text||'/'||
        has_function_privilege('app_worker','mdm_api.claim_pipeline_events_with_token(text,text[],integer)','EXECUTE')::text||'/'||
        has_function_privilege('app_runtime','mdm_api.redrive_pipeline_event(uuid,text,uuid,uuid,uuid,uuid,text,text,text)','EXECUTE')::text||'/'||
        has_function_privilege('public','mdm_api.redrive_pipeline_event(uuid,text,uuid,uuid,uuid,uuid,text,text,text)','EXECUTE')::text;`);
    ok("clean install: worker write paths stay worker-only; redrive is runtime-only, never PUBLIC",
      grants === "false/true/false/true/false/false/false/true/true/false", `runtime/worker/token-runtime/token-worker/internal-runtime/internal-worker/claim-runtime/claim-worker/redrive-runtime/redrive-public=${grants}`);

    const volatility = psql(cleanCn, "SELECT string_agg(proname||'='||provolatile::text, ',' ORDER BY proname) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='mdm_api' AND proname IN ('ops_pipeline_backlog','ops_delivery_summary','ops_pipeline_quarantine');");
    ok("clean install: every observability aggregate still declares read-only intent",
      volatility === "ops_delivery_summary=s,ops_pipeline_backlog=s,ops_pipeline_quarantine=s", volatility);

    const invokerViews = psql(cleanCn, "SELECT string_agg(c.relname||'='||coalesce((SELECT o FROM unnest(c.reloptions) o WHERE o LIKE 'security_invoker%'),'unset'), ',' ORDER BY c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='mdm_delivery' AND c.relname IN ('pipeline_event_state','pipeline_quarantine');");
    ok("clean install: both state views run with the invoker's rights (tenant scoping is not bypassed)",
      invokerViews === "pipeline_event_state=security_invoker=true,pipeline_quarantine=security_invoker=true", invokerViews);

    process.stdout.write("[phase1] clean V0001..V0040 verified\n\n");

    // ---------------- PHASE 2: populated V0039 -> V0040 ----------------
    upgCn = startDb();
    for (const f of BEFORE_V0040) apply(upgCn, f);

    const legacyStuck = randomUUID();
    const legacyDone = randomUUID();
    const fresh = randomUUID();
    psql(upgCn, `SET session_replication_role=replica;
      ${outboxRow(legacyStuck, "source-record.received.v1", 6)}
      ${outboxRow(legacyDone, "source-record.received.v1", 5)}
      ${outboxRow(fresh, "source-record.received.v1", 1)}
      ${Array.from({ length: 9 }, (_, i) => legacyAttempt(legacyStuck, "matching", i + 1, "retryable-failure")).join("\n")}
      ${legacyAttempt(legacyDone, "matching", 1, "delivered")}
      SET session_replication_role=DEFAULT;`);

    const surfaceBefore = surfaceParts(surface(upgCn));
    const rowsBefore = rows(upgCn);
    apply(upgCn, V0040);
    const surfaceAfter = surfaceParts(surface(upgCn));
    const rowsAfter = rows(upgCn);

    ok("upgrade: V0040 changes no existing row", rowsBefore === rowsAfter,
      rowsBefore === rowsAfter ? "row fingerprint identical" : "ROWS CHANGED");

    const expectedSurfaceDelta = {
      tables: ["mdm_delivery.delivery_redrive:BASE TABLE", "mdm_delivery.pipeline_event_state:VIEW", "mdm_delivery.pipeline_quarantine:VIEW"],
      columns: [
        "mdm_delivery.delivery_attempt.failure_class",
        "mdm_delivery.delivery_redrive.id",
        "mdm_delivery.delivery_redrive.tenant_id",
        "mdm_delivery.delivery_redrive.event_id",
        "mdm_delivery.delivery_redrive.consumer",
        "mdm_delivery.delivery_redrive.after_attempt",
        "mdm_delivery.delivery_redrive.requested_by",
        "mdm_delivery.delivery_redrive.requested_role",
        "mdm_delivery.delivery_redrive.reason",
        "mdm_delivery.delivery_redrive.requested_at",
      ],
      policies: ["mdm_delivery.delivery_redrive.tenant_isolation"],
    };
    const surfaceGrewCorrectly = exactSurfaceDelta(surfaceBefore, surfaceAfter, expectedSurfaceDelta);
    ok("upgrade: the schema surface grows by exactly the additive column, table and views",
      surfaceGrewCorrectly, `exact delta tables=${expectedSurfaceDelta.tables.length}, columns=${expectedSurfaceDelta.columns.length}, policies=${expectedSurfaceDelta.policies.length}`);

    // The whole point of a bounded budget is that it starts NOW. An event that had been failing for
    // ever before the upgrade must not be buried retroactively by nine historical rows.
    const legacyState = psql(upgCn, `SELECT state FROM mdm_delivery.pipeline_event_state WHERE event_id='${legacyStuck}' AND consumer='matching';`);
    ok("upgrade: a long-failing historical event is NOT retroactively quarantined",
      legacyState === "pending" || legacyState === "waiting", `state=${legacyState}`);

    const backlogHasLegacy = psql(upgCn, "SELECT backlog_count FROM mdm_api.ops_pipeline_backlog() WHERE consumer='matching';");
    ok("upgrade: the historical event is still counted as outstanding work",
      Number(backlogHasLegacy) >= 2, `matching backlog=${backlogHasLegacy} (legacy-stuck + fresh)`);

    const deliveredState = psql(upgCn, `SELECT state FROM mdm_delivery.pipeline_event_state WHERE event_id='${legacyDone}' AND consumer='matching';`);
    ok("upgrade: an already-delivered consumer stays delivered", deliveredState === "delivered", `state=${deliveredState}`);

    // The old five-argument compatibility call carries no classification. It must remain
    // infrastructure-class and therefore must not spend the new irreversible event budget.
    psql(upgCn, asWorker(recordFailure(legacyStuck, "matching", "event")));
    const legacyAfter = psql(upgCn, `SELECT state||'/'||event_failures FROM mdm_delivery.pipeline_event_state WHERE event_id='${legacyStuck}' AND consumer='matching';`);
    ok("upgrade: legacy NULL classifications do not spend the new event budget",
      legacyAfter.split("/")[0] !== "quarantined" && legacyAfter.split("/")[1] === "1", `state/event-failures=${legacyAfter}`);

    if (!V0041) throw new Error("V0041 migration not found");
    // V0041 is deliberately checked at its own intermediate point. Applying V0041 and V0042
    // as one opaque tail would let V0042 replace the claim body before the index-friendly
    // implementation and its partial index were observed.
    apply(upgCn, V0041);
    const v41Index = psql(upgCn, `SELECT indexrelid::regclass::text||'/'||indisvalid::text||'/'||(indpred IS NOT NULL)::text
      FROM pg_index WHERE indexrelid='mdm_delivery.idx_delivery_attempt_delivered'::regclass;`);
    ok("upgrade: V0041 adds the delivered-attempt partial index before V0042",
      v41Index === "mdm_delivery.idx_delivery_attempt_delivered/true/true", v41Index);
    const v41BodyFlags = psql(upgCn, `SELECT string_agg(proname||'/'||
        (prosrc LIKE '%NOT EXISTS%')::text||'/'||
        (prosrc LIKE '%delivery_attempt%')::text||'/'||
        (prosrc LIKE '%consumer_event_policy%')::text||'/'||
        (prosrc LIKE '%pipeline_quarantine%')::text, ',' ORDER BY proname)
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname='mdm_api' AND proname IN ('claim_pipeline_events','ops_pipeline_backlog','ops_pipeline_quarantine');`);
    const v41BodyChecks = v41BodyFlags.split(",").filter(Boolean);
    const v41HotPaths = v41BodyChecks.length === 3
      && v41BodyChecks.every((flags) => flags.split("/").slice(1, 3).every((value) => value === "true"))
      && v41BodyChecks.some((flags) => flags.endsWith("/true"));
    ok("upgrade: V0041 hot paths use anti-joins before V0042 replaces the claim body",
      v41HotPaths, `functions=${v41BodyChecks.length}, antiJoinBodies=${v41BodyChecks.filter((flags) => flags.split("/")[1] === "true").length}`);
    // The populated upgrade proves V0040's no-row-change contract. V0042 is then applied
    // explicitly before the live phase so its claim-token semantics are exercised too.
    for (const f of AFTER_V0041) apply(upgCn, f);

    process.stdout.write("[phase2] populated V0039 -> V0042 verified\n\n");

    // ---------------- PHASE 3: live semantics ----------------
    const budget = Number(psql(upgCn, "SELECT mdm_delivery.pipeline_retry_budget('matching');"));
    // Budget arithmetic on a clean event: exactly budget-1 retryable failures, then a dead-letter.
    const statuses = [];
    for (let i = 0; i < budget; i += 1) {
      psql(upgCn, asWorker(recordFailure(fresh, "matching", "event")));
      statuses.push(psql(upgCn, `SELECT status FROM mdm_delivery.delivery_attempt WHERE event_id='${fresh}' AND consumer='matching' ORDER BY attempt DESC LIMIT 1;`));
    }
    ok("budget: exactly the declared number of event-class failures reaches a terminal state",
      statuses.slice(0, budget - 1).every((s) => s === "retryable-failure") && statuses[budget - 1] === "dead-lettered",
      `statuses=${statuses.join(",")} budget=${budget}`);

    const quarantineAudit = Number(psql(upgCn, `SELECT count(*) FROM mdm_audit.audit_event WHERE action='pipeline-event.quarantined' AND details->>'eventId'='${fresh}';`));
    ok("quarantine is audited as a system act", quarantineAudit === 1, `audit rows=${quarantineAudit}`);

    const inventory = psql(upgCn, `SELECT count(*)||'/'||coalesce(max(last_error_code),'-')||'/'||coalesce(max(failure_class),'-') FROM mdm_delivery.pipeline_quarantine WHERE event_id='${fresh}';`);
    ok("the quarantined event appears in the operator inventory with its diagnostic",
      inventory === "1/probe/event", `inventory=${inventory} (expected exactly 1/probe/event)`);

    const excludedFromBacklog = Number(psql(upgCn, `SELECT count(*) FROM mdm_delivery.pipeline_event_state WHERE event_id='${fresh}' AND consumer='matching' AND state IN ('pending','waiting');`));
    ok("a quarantined event stops holding the backlog open", excludedFromBacklog === 0, `still-actionable rows=${excludedFromBacklog}`);

    // The two views must agree: pipeline_quarantine is an indexable rewrite of
    // pipeline_event_state WHERE state='quarantined', and only a test keeps them honest.
    const viewsAgree = psql(upgCn, `SELECT
      NOT EXISTS (SELECT tenant_id, event_id, consumer FROM mdm_delivery.pipeline_quarantine
                  EXCEPT SELECT tenant_id, event_id, consumer FROM mdm_delivery.pipeline_event_state WHERE state='quarantined')
      AND NOT EXISTS (SELECT tenant_id, event_id, consumer FROM mdm_delivery.pipeline_event_state WHERE state='quarantined'
                      EXCEPT SELECT tenant_id, event_id, consumer FROM mdm_delivery.pipeline_quarantine);`);
    ok("the inventory view and the state machine agree as sets", viewsAgree === "t", `set equality=${viewsAgree}`);

    // A transient failure must never spend the event's budget.
    const transient = randomUUID();
    psql(upgCn, `SET session_replication_role=replica; ${outboxRow(transient, "source-record.received.v1", 1)} SET session_replication_role=DEFAULT;`);
    for (let i = 0; i < budget + 4; i += 1) psql(upgCn, asWorker(recordFailure(transient, "matching", "infrastructure")));
    const transientState = psql(upgCn, `SELECT state||'/'||failures||'/'||event_failures FROM mdm_delivery.pipeline_event_state WHERE event_id='${transient}' AND consumer='matching';`);
    ok("an infrastructure failure never spends the event budget",
      transientState === `waiting/${budget + 4}/0`, `after ${budget + 4} infrastructure failures state/failures/event-failures=${transientState}`);

    // A large number of infrastructure failures must remain retryable. There is deliberately no
    // class-blind safety ceiling: burying a healthy event because the database was unavailable is
    // the irreversible failure this policy is designed to prevent.
    const infrastructureLong = randomUUID();
    psql(upgCn, `SET session_replication_role=replica; ${outboxRow(infrastructureLong, "source-record.received.v1", 1)} SET session_replication_role=DEFAULT;`);
    for (let i = 0; i < 220; i += 1) psql(upgCn, asWorker(recordFailure(infrastructureLong, "matching", "infrastructure")));
    const infrastructureLongState = psql(upgCn, `SELECT state||'/'||failures||'/'||event_failures FROM mdm_delivery.pipeline_event_state WHERE event_id='${infrastructureLong}' AND consumer='matching';`);
    ok("infrastructure failures remain retryable beyond the event budget",
      infrastructureLongState === "waiting/220/0",
      `state/failures/event-failures=${infrastructureLongState}`);

    // V0042 distinguishes itself from the preceding claim bodies with a real lease fence: the
    // committed token claim is not immediately returned to a second worker.
    const claimFenceEvent = randomUUID();
    const claimFenceType = "claim-fence.probe.v1";
    psql(upgCn, `INSERT INTO mdm_delivery.consumer_event_policy(consumer,event_type) VALUES ('matching','${claimFenceType}');
      SET session_replication_role=replica; ${outboxRow(claimFenceEvent, claimFenceType, 100000)} SET session_replication_role=DEFAULT;`);
    const firstClaim = psql(upgCn, asWorker(`SELECT count(*) FROM mdm_api.claim_pipeline_events_with_token('matching',ARRAY['${claimFenceType}']::text[],1);`));
    const secondClaim = psql(upgCn, asWorker(`SELECT count(*) FROM mdm_api.claim_pipeline_events_with_token('matching',ARRAY['${claimFenceType}']::text[],1);`));
    ok("the token claim fence prevents an immediate duplicate claim",
      firstClaim === "1" && secondClaim === "0", `first/second=${firstClaim}/${secondClaim}`);
    psql(upgCn, `DELETE FROM mdm_delivery.pipeline_claim WHERE event_id='${claimFenceEvent}';
      DELETE FROM mdm_delivery.consumer_event_policy WHERE consumer='matching' AND event_type='${claimFenceType}';`);

    // ---- redrive ----
    psql(upgCn, `SET session_replication_role=replica;
      INSERT INTO mdm_security.actor_role_binding(tenant_id,actor_id,role,granted_by)
      VALUES ('${TENANT}','${OPERATOR}','platform_operator','probe');
      SET session_replication_role=DEFAULT;`);
    const asOperator = (sql) => `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='${OPERATOR}'; ${sql}`;
    const redriveCall = (eventId, actor = OPERATOR, role = "platform_operator", consumer = "matching") =>
      `SELECT mdm_api.redrive_pipeline_event('${TENANT}'::uuid,'${actor}',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'${eventId}'::uuid,'${consumer}','${role}','причина устранена');`;

    const wrongRole = psqlError(upgCn, asOperator(redriveCall(fresh, OPERATOR, "data_steward")));
    ok("redrive refuses a role that is not the platform operator",
      wrongRole.failed && /may not redrive/i.test(wrongRole.text), wrongRole.text.split("\n")[0]?.slice(0, 120));

    const unbound = psqlError(upgCn, `SET datapulse.tenant_id='${TENANT}'; SET datapulse.actor_id='nobody-nick'; ${redriveCall(fresh, "nobody-nick")}`);
    ok("redrive refuses an actor without a database-authoritative role binding",
      unbound.failed && /does not hold role/i.test(unbound.text), unbound.text.split("\n")[0]?.slice(0, 120));

    const beforeRedrive = psql(upgCn, "SELECT (SELECT count(*) FROM mdm_delivery.delivery_redrive)||'/'||(SELECT count(*) FROM mdm_delivery.delivery_attempt);");
    psql(upgCn, asOperator(redriveCall(fresh)));
    const afterRedrive = psql(upgCn, "SELECT (SELECT count(*) FROM mdm_delivery.delivery_redrive)||'/'||(SELECT count(*) FROM mdm_delivery.delivery_attempt);");
    ok("an authorized redrive appends a watermark and rewrites no attempt",
      Number(afterRedrive.split("/")[0]) === Number(beforeRedrive.split("/")[0]) + 1
      && afterRedrive.split("/")[1] === beforeRedrive.split("/")[1],
      `redrives/attempts ${beforeRedrive} -> ${afterRedrive}`);

    const reopened = psql(upgCn, `SELECT state FROM mdm_delivery.pipeline_event_state WHERE event_id='${fresh}' AND consumer='matching';`);
    ok("the redriven event becomes claimable again", reopened === "pending" || reopened === "waiting", `state=${reopened}`);

    const historyKept = Number(psql(upgCn, `SELECT count(*) FROM mdm_delivery.delivery_attempt WHERE event_id='${fresh}' AND status='dead-lettered';`));
    ok("the redrive keeps the abandoned history instead of deleting it", historyKept === 1, `dead-lettered rows retained=${historyKept}`);

    const backAfterRedrive = Number(psql(upgCn, "SELECT backlog_count FROM mdm_api.ops_pipeline_backlog() WHERE consumer='matching';"));
    const freshStateAfterRedrive = psql(upgCn, `SELECT state||'/'||failures||'/'||event_failures FROM mdm_delivery.pipeline_event_state WHERE event_id='${fresh}' AND consumer='matching';`);
    const retryingProbeType = "retrying-watermark.probe.v1";
    const retryingProbeConsumer = "retrying-probe";
    const retryingProbeEvent = randomUUID();
    psql(upgCn, `INSERT INTO mdm_delivery.consumer_event_policy(consumer,event_type) VALUES ('${retryingProbeConsumer}','${retryingProbeType}');
      SET session_replication_role=replica; ${outboxRow(retryingProbeEvent, retryingProbeType, 100000)} SET session_replication_role=DEFAULT;`);
    for (let i = 0; i < budget; i += 1) psql(upgCn, asWorker(recordFailure(retryingProbeEvent, retryingProbeConsumer, "event")));
    psql(upgCn, asOperator(redriveCall(retryingProbeEvent, OPERATOR, "platform_operator", retryingProbeConsumer)));
    const retryingAfterRedrive = psql(upgCn, `SELECT retrying_events FROM mdm_api.ops_pipeline_quarantine() WHERE consumer='${retryingProbeConsumer}';`);
    const retryingProbeState = psql(upgCn, `SELECT state FROM mdm_delivery.pipeline_event_state WHERE event_id='${retryingProbeEvent}' AND consumer='${retryingProbeConsumer}';`);
    psql(upgCn, `DELETE FROM mdm_delivery.consumer_event_policy WHERE consumer='${retryingProbeConsumer}' AND event_type='${retryingProbeType}';`);
    ok("a redriven event is counted as outstanding work and retrying metrics reset",
      backAfterRedrive >= 1 && freshStateAfterRedrive === "pending/0/0"
        && retryingAfterRedrive === "0" && retryingProbeState === "pending",
      `matching backlog/state, probe retrying/state=${backAfterRedrive}/${freshStateAfterRedrive},${retryingAfterRedrive}/${retryingProbeState}`);

    const notQuarantined = psqlError(upgCn, asOperator(redriveCall(transient)));
    ok("redrive refuses an event that is merely retrying (it is not a nudge)",
      notQuarantined.failed && /not quarantined/i.test(notQuarantined.text), notQuarantined.text.split("\n")[0]?.slice(0, 120));

    // The budget genuinely restarts after a redrive: the same event can be abandoned again, which
    // is what makes "redrive without fixing the cause" self-limiting rather than dangerous.
    for (let i = 0; i < budget; i += 1) recordTokenFailure(upgCn, fresh, "source-record.received.v1", "matching", "event");
    const requarantined = psql(upgCn, `SELECT state FROM mdm_delivery.pipeline_event_state WHERE event_id='${fresh}' AND consumer='matching';`);
    ok("the budget restarts after a redrive, so an unfixed cause simply returns to quarantine",
      requarantined === "quarantined", `state=${requarantined}`);

    const viewsStillAgree = psql(upgCn, `SELECT
      NOT EXISTS (SELECT tenant_id, event_id, consumer FROM mdm_delivery.pipeline_quarantine
                  EXCEPT SELECT tenant_id, event_id, consumer FROM mdm_delivery.pipeline_event_state WHERE state='quarantined')
      AND NOT EXISTS (SELECT tenant_id, event_id, consumer FROM mdm_delivery.pipeline_event_state WHERE state='quarantined'
                      EXCEPT SELECT tenant_id, event_id, consumer FROM mdm_delivery.pipeline_quarantine);`);
    ok("the two views still agree as sets once redriven and re-quarantined triples exist",
      viewsStillAgree === "t", `set equality=${viewsStillAgree}`);

    // A slow handler can hold a token from generation N while an operator redrives generation N+1.
    // Drive that exact race with a real claim token and verify the stale acknowledgement is a no-op.
    const staleEvent = randomUUID();
    psql(upgCn, `SET session_replication_role=replica; ${outboxRow(staleEvent, "source-record.received.v1", 200000)} SET session_replication_role=DEFAULT;`);
    for (let i = 0; i < budget; i += 1) psql(upgCn, asWorker(recordFailure(staleEvent, "matching", "event")));
    // Preserve a real pre-redrive lease row while the event is quarantined. The
    // production claim function cannot claim a quarantined event, so this is the
    // database-level equivalent of a worker that received the event just before
    // the operator's redrive transaction committed.
    const staleClaimId = randomUUID();
    psql(upgCn, asWorker(`INSERT INTO mdm_delivery.pipeline_claim(claim_id,tenant_id,event_id,consumer,generation,claimed_at)
      VALUES ('${staleClaimId}'::uuid,'${TENANT}'::uuid,'${staleEvent}'::uuid,'matching',0,clock_timestamp());`));
    psql(upgCn, asOperator(redriveCall(staleEvent)));
    for (let i = 0; i < budget; i += 1) recordTokenFailure(upgCn, staleEvent, "source-record.received.v1", "matching", "event");
    psql(upgCn, asOperator(redriveCall(staleEvent)));
    const attemptsBeforeStaleAck = psql(upgCn, `SELECT count(*) FROM mdm_delivery.delivery_attempt WHERE event_id='${staleEvent}' AND consumer='matching';`);
    psql(upgCn, asWorker(`SELECT mdm_api.record_delivery_attempt('${TENANT}'::uuid,'${staleEvent}'::uuid,'matching','delivered',NULL,NULL,'${staleClaimId}'::uuid);`));
    const staleAfterAck = psql(upgCn, `SELECT count(*)||'/'||max(state) FROM mdm_delivery.delivery_attempt a JOIN mdm_delivery.pipeline_event_state s USING (tenant_id,event_id) WHERE a.event_id='${staleEvent}' AND a.consumer='matching' AND s.consumer='matching';`);
    ok("a stale pre-redrive claim cannot append a post-redrive attempt",
      staleClaimId !== "" && staleAfterAck.split("/")[0] === attemptsBeforeStaleAck && staleAfterAck.endsWith("/pending"),
      `claim/attempts-before/after-state=${staleClaimId}/${attemptsBeforeStaleAck}/${staleAfterAck}`);
    const legacyStaleAck = psqlError(upgCn,
      asWorker(`SELECT mdm_api.record_delivery_attempt('${TENANT}'::uuid,'${staleEvent}'::uuid,'matching','delivered',NULL,NULL);`));
    const attemptsAfterLegacyStaleAck = psql(upgCn, `SELECT count(*) FROM mdm_delivery.delivery_attempt WHERE event_id='${staleEvent}' AND consumer='matching';`);
    ok("the legacy acknowledgement overload cannot bypass a post-redrive generation fence",
      legacyStaleAck.failed && /claim token required after redrive/i.test(legacyStaleAck.text)
        && attemptsAfterLegacyStaleAck === attemptsBeforeStaleAck,
      `failed=${legacyStaleAck.failed},attempts-before/after=${attemptsBeforeStaleAck}/${attemptsAfterLegacyStaleAck}`);

    // The gauge that drives DataPulsePublicationDeadLetter must be able to return to zero, or the
    // alert can never clear and nobody reads it.
    psql(upgCn, asOperator(redriveCall(fresh)));
    recordTokenAttempt(upgCn, fresh, "source-record.received.v1", "matching", "delivered", null, null);
    const finalState = psql(upgCn, `SELECT state FROM mdm_delivery.pipeline_event_state WHERE event_id='${fresh}' AND consumer='matching';`);
    ok("a fixed cause drives the event to delivered", finalState === "delivered", `state=${finalState}`);

    // "delivered is absolutely terminal" — through the function AND through a direct insert, so the
    // invariant survives a restore script or a future migration that never read this design.
    const redriveDelivered = psqlError(upgCn, asOperator(redriveCall(fresh)));
    ok("a delivered consumer can never be redriven through the command",
      redriveDelivered.failed && /already delivered|not quarantined/i.test(redriveDelivered.text),
      redriveDelivered.text.split("\n")[0]?.slice(0, 120));

    // Deliberately NOT under session_replication_role=replica: that setting disables user triggers
    // by definition, so asserting a trigger while suppressing it would be a self-defeating test.
    // (Every append-only trigger in this schema shares that property — a superuser replication
    // session can bypass all of them. That is a pre-existing platform characteristic, not something
    // V0040 introduces, and it is why the invariant is ALSO enforced inside the command and in the
    // state machine's delivered branch rather than resting on the trigger alone.)
    const directInsert = psqlError(upgCn,
      `INSERT INTO mdm_delivery.delivery_redrive(id,tenant_id,event_id,consumer,after_attempt,requested_by,requested_role,reason,requested_at)
       VALUES (gen_random_uuid(),'${TENANT}','${fresh}','matching',999,'attacker','platform_operator','обход функции',now());`);
    ok("a delivered consumer can never be redriven by a direct insert either",
      directInsert.failed && /already delivered/i.test(directInsert.text), directInsert.text.split("\n")[0]?.slice(0, 140));

    const immutable = psqlError(upgCn, `UPDATE mdm_delivery.delivery_redrive SET reason='подделка';`);
    ok("the redrive watermark itself is append-only",
      immutable.failed && immutable.text.includes("55000") && /append-only/i.test(immutable.text),
      immutable.text.split("\n")[0]?.slice(0, 120));

    process.stdout.write("[phase3] live retry/quarantine/redrive semantics verified\n\n");
  } finally {
    for (const cn of [cleanCn, upgCn]) if (cn) sh(["docker", "rm", "-f", cn]);
  }

  const passed = checks.filter((c) => c.pass).length;
  const allPassed = passed === checks.length && checks.length === MANDATORY_CHECK_NAMES.length;
  process.stdout.write(`\nDELIVERY-V0040-UPGRADE: ${allPassed ? "PASS" : "FAIL"} — ${passed}/${checks.length} проверок\n`);
  if (allPassed) {
    // The runner observes this nonce from real child stdout before it trusts the receipt.
    emitObservation(checks);
    const receiptPath = writeV40Receipt(checks);
    if (receiptPath) process.stdout.write(`[receipt] wrote delivery-v0040-upgrade completion receipt (${MANDATORY_CHECK_NAMES.length} mandatory checks) to ${receiptPath}\n`);
  }
  process.exitCode = allPassed ? 0 : 1;
}

// Import-safe: the full-gate and quality-gate verifiers must never create a database.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    await run();
  } catch (error) {
    process.stderr.write(`delivery-v0040-upgrade: fatal: ${error.stack ?? error}\n`);
    process.exitCode = 1;
  }
}
