// P3-I3-S3a — executable acceptance proof for Consumer Delivery V1 snapshot RETENTION &
// GARBAGE COLLECTION, against the already-running LOCAL STAGING stack (project
// `datapulse-staging`) plus a REAL, SEPARATE throwaway consumer PostgreSQL. It reuses the S2
// harness's setup/HTTP/consumer-db helpers (imported; the S2 main() runs only when invoked
// directly) so there is ONE source of setup truth.
//
// Bring the stack up first: `node tools/staging.mjs reset --yes && node tools/staging.mjs up`.
// This harness NEVER brings the stack up/down/reset. It manipulates the GLOBAL
// mdm_delivery.delivery_config retention knobs (save/restore) exactly as the S2 suite does for
// part_size, so a reclaim can be exercised in test time rather than after the 24h default.
//
// Evidence groups (mapped to the S3a exit-evidence items):
//   G1  setup + least-privilege: app_worker may EXECUTE the janitor, app_runtime may NOT; the
//       manifest publishes retainedAtLeastUntil                                          [EE10-adj]
//   G2  an eligible snapshot reclaims: payload storage measurably drops, the metadata tombstone
//       + ack/audit history + freshness stay correct                                        [EE1]
//   G3  protected snapshots (current, latest-INSTALLED, N previous, within-guarantee) are NOT
//       reclaimed                                                                            [EE2]
//   G4  a sufficient-window snapshot downloads byte-identical (reference consumer INSTALLED)
//       while a concurrent reclaim sweep runs                                                [EE3]
//   G5  start-window guard: a snapshot with < 900s window makes the reference consumer
//       fail-closed (no download / replica / meta / ack) and re-resolve current              [EE4]
//   G6  a reclaimed id answers its OWNER 410 and a foreign consumer/tenant 404; the exact
//       same-sub/different-iss identity is a counterexample under the controller's predicate   [EE5]
//   G7  status/freshness stays correct (no NPE/500) after an older installed snapshot is
//       reclaimed; the tombstone retains finalized_at                                        [EE6]
//   G8  crash safety: a kill after the reclaim materialised but BEFORE commit leaves the
//       generation fully retained (READY + parts); a clean sweep then fully reclaims it       [EE7]
//   G9  concurrent build + set-projection + reclaim on one subscription: no deadlock, no mixed
//       state, bounded SNAP hold (measured)                                                   [EE8]
//   G10 direct DELETE of a parent, and of a child while the parent is READY, is refused under
//       BOTH app_runtime and the DB owner (55000 / privilege)                                 [EE9]
//   G11 the RUNNING application worker itself (PipelineWorker.poll(), the same tick that expires
//       manual overrides) reclaims an eligible generation with NO manual janitor call — the
//       product path, observed live with a bounded fail-loud wait                        [EE1-drv]
//
// LIVE-WORKER DISCIPLINE: the staging application sweeps reclaim_delivery_snapshots on its own
// 2s poll tick, so (a) buildPastGuarantee() keeps the retention FLOOR at zero but pins
// retention_protected_generations at 1,000,000 during builds — a build must never open a global
// window in which the live worker could prematurely reclaim earlier generations; (b) every
// "became RECLAIMED" assertion right after a manual sweep uses awaitState() (bounded, fail-loud):
// the manual owner-sweep and the worker sweep race under FOR UPDATE SKIP LOCKED, so the winner's
// commit may land milliseconds after the loser returns; (c) G8's crash probe makes its target
// eligible ONLY inside the crashing transaction (uncommitted config change), so the live worker —
// which keeps seeing the committed config — can never legitimately reclaim the target while the
// rollback is being asserted.
//
// Usage: node tools/delivery-s3a-acceptance.mjs
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  dotenv, STAGING, supplierModel, uniqueTaxId,
  passwordToken, clientToken, decodeJwt, api, dbQuery, ackCount,
  ensureModelPublished, ingestGolden, ensurePublished, buildAndFetch,
  spawnConsumerDb, teardownConsumerDb, consumerPsql, dumpReplica, runReferenceConsumer,
} from "./delivery-s2-acceptance.mjs";

const asleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T1 = STAGING.tenant1;

// ------------------------------------------------------------------ retention config (global singleton)
// V0031: the floor knobs can ONLY strengthen the guarantee (retention_min_hours>=24,
// retention_freshness_multiplier>=2, retention_protected_generations>=2). Test-time eligibility is
// therefore NOT created by lowering the floor (forbidden) — it is created by the makeLapsed fixture
// (backdating one snapshot's pinned deadline). retention_protected_generations, however, may still
// be RAISED: SHIELD pins it huge so the live 2s worker cannot reclaim ANY lapsed snapshot mid-setup;
// a group then lowers it to its test N (>=2) only around its own reclaim, then re-SHIELDs. The floor
// stays at the default 24/2 throughout — it is never weakened.
const SHIELD_RETENTION = "24,2,1000000";
const RECLAIM_N2 = "24,2,2"; // current + 2 previous protected — the minimum allowed protection
function getRetention() {
  return dbQuery("SELECT retention_min_hours||','||retention_freshness_multiplier||','||retention_protected_generations FROM mdm_delivery.delivery_config LIMIT 1;");
}
function setRetention(minHours, multiplier, protectedGen) {
  dbQuery(`UPDATE mdm_delivery.delivery_config SET retention_min_hours=${minHours}, retention_freshness_multiplier=${multiplier}, retention_protected_generations=${protectedGen};`);
}
function restoreRetention(saved) {
  const [h, m, g] = saved.split(",");
  setRetention(h, m, g);
}

// ------------------------------------------------------------------ snapshot DB probes
const snapState = (id) => dbQuery(`SELECT state FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND id='${id}';`);
const partCount = (id) => Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id='${T1}' AND snapshot_id='${id}';`));
const itemCount = (id) => Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot_item WHERE tenant_id='${T1}' AND snapshot_id='${id}';`));
const partBytes = (id) => Number(dbQuery(`SELECT coalesce(sum(byte_count),0) FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id='${T1}' AND snapshot_id='${id}';`));
const snapMeta = (id) => dbQuery(`SELECT generation||'|'||item_count||'|'||part_count||'|'||byte_count||'|'||coalesce(stream_sha256,'-')||'|'||coalesce(finalized_at::text,'-')||'|'||coalesce(retained_at_least_until::text,'-') FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND id='${id}';`);
const reclaimedAuditCount = (id) => Number(dbQuery(`SELECT count(*) FROM mdm_audit.audit_event WHERE tenant_id='${T1}' AND action='delivery-snapshot.reclaimed' AND object_id='${id}';`));
const reclaimedOutboxCount = (id) => Number(dbQuery(`SELECT count(*) FROM mdm_delivery.outbox_event WHERE tenant_id='${T1}' AND event_type='delivery-snapshot.reclaimed.v1' AND aggregate_id='${id}';`));

// The exact predicate the controller's 410/404 branch uses (JdbcDeliveryReadPort.isReclaimedForConsumer):
// a reclaimed snapshot is visible ONLY to its exact consumer id, so a same-sub/different-iss consumer
// (a DIFFERENT consumer_id) sees nothing.
const reclaimedForConsumer = (consumerId, snapshotId) => dbQuery(
  `SELECT count(*) FROM mdm_delivery.delivery_snapshot sn JOIN mdm_delivery.delivery_subscription s ON s.id=sn.subscription_id WHERE sn.tenant_id='${T1}' AND sn.id='${snapshotId}' AND s.consumer_id='${consumerId}' AND sn.state='RECLAIMED';`);

// Synchronous reclaim as the DB owner (SECURITY DEFINER runs as its owner regardless of caller).
const reclaim = (limit = 50) => Number(dbQuery(`SELECT mdm_api.reclaim_delivery_snapshots(${limit});`));

// Async reclaim (does not block the event loop), so it can overlap live HTTP builds in G9.
function dbContainerName() {
  const r = spawnSync("docker", ["ps", "--filter", "name=datapulse-staging-database", "--format", "{{.Names}}"], { encoding: "utf8" });
  return (r.stdout ?? "").trim().split(/\r?\n/).filter(Boolean)[0];
}
function appContainerName() {
  const r = spawnSync("docker", ["ps", "--filter", "name=datapulse-staging-application", "--format", "{{.Names}}"], { encoding: "utf8" });
  return (r.stdout ?? "").trim().split(/\r?\n/).filter(Boolean)[0];
}
function reclaimAsync(limit = 50) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", dbContainerName(), "psql", "-tA", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-c", `SELECT mdm_api.reclaim_delivery_snapshots(${limit});`], { encoding: "utf8" });
    let out = ""; let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => (code === 0 ? resolve(Number(out.trim())) : reject(new Error(`reclaim psql exit ${code}: ${err || out}`))));
  });
}

// A long-lived psql session (marker protocol) for the kill-before-commit crash proof.
function openStagingDbSession() {
  const child = spawn("docker", ["exec", "-i", dbContainerName(), "psql", "-tAX", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse"]);
  let out = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", () => {});
  return {
    async exec(sql, timeoutMs = 20_000) {
      const marker = `__DONE_${randomUUID().slice(0, 8)}__`;
      const start = out.length;
      child.stdin.write(`${sql}\n\\echo ${marker}\n`);
      const t0 = Date.now();
      while (!out.includes(marker, start)) {
        if (Date.now() - t0 > timeoutMs) throw new Error(`staging-db session timed out running: ${sql}`);
        await asleep(50);
      }
      return out.slice(start, out.indexOf(marker, start)).trim();
    },
    hardKill() { try { child.kill("SIGKILL"); } catch { /* ignore */ } },
  };
}

// Controlled test fixture: backdate ONLY this ONE snapshot's pinned retention guarantee into the
// past, so it is genuinely past its published guarantee — WITHOUT lowering the global production
// retention config (which V0031 forbids below 24/2/2) and WITHOUT reconstructing the reclaim
// predicate. The immutability trigger is bypassed for this single fixture UPDATE only (superuser
// session_replication_role), never in production; finalized_at is left intact so freshness/status
// keep deriving from the real build time. This is the ONLY way test-time eligibility is created —
// there is no production test-backdoor and no config weakening.
function makeLapsed(snapshotId, { agoSeconds = 3600 } = {}) {
  dbQuery(`SET session_replication_role = replica; UPDATE mdm_delivery.delivery_snapshot SET retained_at_least_until = now() - interval '${agoSeconds} seconds' WHERE tenant_id='${T1}' AND id='${snapshotId}'; SET session_replication_role = DEFAULT;`);
}

// Build a snapshot the real way, then make it a genuinely past-guarantee ("lapsed") snapshot via
// the fixture above. With the default protected_generations=2, a snapshot is reclaim-eligible only
// once it is the 4th-newest-or-older READY generation (rank > current + 2 previous), so a group
// wanting a reclaim builds >= 4 generations and lapses the ones it expects reclaimed.
async function buildPastGuarantee(sub, token) {
  const m = await buildAndFetch(sub, token);
  makeLapsed(m.snapshotId);
  return m;
}

// Bounded fail-loud wait for a snapshot to reach `want`: the manual owner-sweep and the live
// worker sweep race under FOR UPDATE SKIP LOCKED, so the winning transaction's commit can land
// milliseconds AFTER the losing sweep already returned — an instant assert would flake.
async function awaitState(id, want, deadlineMs = 15_000) {
  const t0 = Date.now();
  let state = snapState(id);
  while (state !== want) {
    if (Date.now() - t0 > deadlineMs) throw new Error(`snapshot ${id} did not reach ${want} within ${deadlineMs}ms (state=${state})`);
    await asleep(250);
    state = snapState(id);
  }
  return Date.now() - t0;
}

// ------------------------------------------------------------------ group runner
const TOTAL = 12;
const results = {};
async function group(number, name, fn) {
  try {
    const detail = await fn();
    results[number] = { status: "PASS", name, detail };
    process.stdout.write(`[G${number}/${TOTAL}] PASS  ${name}\n        ${detail}\n`);
  } catch (error) {
    results[number] = { status: "FAIL", name, detail: error.stack ?? error.message };
    process.stdout.write(`[G${number}/${TOTAL}] FAIL  ${name}\n        ${error.stack ?? error.message}\n`);
  }
}

async function main() {
  process.stdout.write(`[delivery-s3a] tenant1=${T1}\n`);
  const RUN_BUDGET_MS = Number(process.env.DELIVERY_S3A_BUDGET_MS ?? 12 * 60 * 1000);
  const savedRetention = getRetention();
  // Shield the whole setup: with protected_generations pinned huge, the live worker cannot reclaim
  // any lapsed snapshot until a group deliberately lowers it to its test N around its own reclaim.
  restoreRetention(SHIELD_RETENTION);
  const openDbs = new Set();
  const watchdog = setTimeout(() => {
    process.stderr.write(`\nBOUNDED TIMEOUT: run exceeded ${RUN_BUDGET_MS}ms — cleaning up and aborting\n`);
    for (const cn of openDbs) spawnSync("docker", ["rm", "-f", cn]);
    try { restoreRetention(savedRetention); } catch { /* ignore */ }
    process.exit(2);
  }, RUN_BUDGET_MS);
  watchdog.unref();

  const tokens = {};
  tokens.reviewer = await passwordToken("reviewer-user", dotenv.REVIEWER_USER_PASSWORD);
  tokens.executor = await passwordToken("executor-user", dotenv.EXECUTOR_USER_PASSWORD);
  tokens.ingest = await passwordToken("ingest-user", dotenv.INGEST_USER_PASSWORD);
  tokens.admin = await clientToken(STAGING.deliveryAdminClientId, dotenv.DELIVERY_ADMIN_CLIENT_SECRET);
  tokens.consumerA = await clientToken(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET);
  tokens.consumerB = await clientToken(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET);
  tokens.consumerT2 = await clientToken(STAGING.consumerT2ClientId, dotenv.CONSUMER_T2_CLIENT_SECRET);

  await ensureModelPublished(tokens.ingest, "supplier", supplierModel);
  const tag = randomUUID().slice(0, 8);
  const m1 = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `s3a-${tag}-a`, { legalName: `S3a Alpha ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-A-${tag}` }), "M1");
  const m2 = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `s3a-${tag}-b`, { legalName: `S3a Bravo ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-B-${tag}` }), "M2");

  const claimsA = decodeJwt(tokens.consumerA);
  const claimsB = decodeJwt(tokens.consumerB);
  const consumerAId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: claimsA.iss, sub: claimsA.sub, azp: claimsA.azp, displayName: "S3a Consumer A" }, 202)).body.commandId;
  const consumerBId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: claimsB.iss, sub: claimsB.sub, azp: claimsB.azp, displayName: "S3a Consumer B" }, 202)).body.commandId;
  const subA = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
    { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName", "/taxId"] }, 202)).body.commandId;
  process.stdout.write(`[setup] M1=${m1.entityId} M2=${m2.entityId} consumerA=${consumerAId} subA=${subA} consumerB=${consumerBId}\n`);

  let cn;

  // ---------------------------------------------------------------- G1
  await group(1, "setup + least privilege: the obsolete single-tx janitor is CLOSED (V0036: neither app_worker nor app_runtime), the bounded-GC pair is app_worker-only; manifest publishes retainedAtLeastUntil", async () => {
    // V0036 revoked the obsolete single-transaction janitor from app_worker; the production retention
    // path is the bounded-GC pair (reclaim_one_delivery_snapshot / cleanup_reclaimed_delivery_payload),
    // still app_worker-ONLY.
    const workerOk = dbQuery("SELECT has_function_privilege('app_worker','mdm_api.reclaim_delivery_snapshots(integer)','EXECUTE');");
    const runtimeOk = dbQuery("SELECT has_function_privilege('app_runtime','mdm_api.reclaim_delivery_snapshots(integer)','EXECUTE');");
    if (workerOk !== "f") throw new Error("app_worker can still EXECUTE the obsolete reclaim_delivery_snapshots (V0036 closure missing)");
    if (runtimeOk !== "f") throw new Error("app_runtime CAN EXECUTE reclaim_delivery_snapshots (least-privilege violation)");
    // NOTE: `bool || '/' || bool` casts boolean to text as 'true'/'false' (unlike a bare boolean
    // column, which psql renders 't'/'f'), so the concatenated pair is compared against 'true/true'.
    const boundedWorker = dbQuery("SELECT has_function_privilege('app_worker','mdm_api.reclaim_one_delivery_snapshot()','EXECUTE')||'/'||has_function_privilege('app_worker','mdm_api.cleanup_reclaimed_delivery_payload(integer)','EXECUTE');");
    const boundedRuntime = dbQuery("SELECT has_function_privilege('app_runtime','mdm_api.reclaim_one_delivery_snapshot()','EXECUTE')||'/'||has_function_privilege('app_runtime','mdm_api.cleanup_reclaimed_delivery_payload(integer)','EXECUTE');");
    if (boundedWorker !== "true/true") throw new Error(`app_worker cannot EXECUTE the bounded-GC pair (${boundedWorker})`);
    if (boundedRuntime !== "false/false") throw new Error(`app_runtime CAN EXECUTE the bounded-GC pair (${boundedRuntime})`);
    const manifest = await buildAndFetch(subA, tokens.consumerA);
    if (!manifest.retainedAtLeastUntil) throw new Error(`manifest is missing retainedAtLeastUntil: ${JSON.stringify(manifest)}`);
    const until = Date.parse(manifest.retainedAtLeastUntil);
    const finalized = Date.parse(manifest.finalizedAt);
    // default 24h floor -> at least ~24h beyond finalized
    if (!(until - finalized >= 23 * 3600 * 1000)) throw new Error(`retention floor too small: retained=${manifest.retainedAtLeastUntil} finalized=${manifest.finalizedAt}`);
    cn = await spawnConsumerDb(`s3a-${tag}`);
    openDbs.add(cn);
    return `app_worker=EXECUTE, app_runtime=denied; manifest.retainedAtLeastUntil=${manifest.retainedAtLeastUntil} (~24h past finalizedAt=${manifest.finalizedAt}); consumer db ${cn} ready`;
  });

  // ---------------------------------------------------------------- G2 (EE1)
  await group(2, "eligible snapshot reclaims: payload storage measurably drops; tombstone + ack/audit history + freshness stay correct", async () => {
    // Four lapsed generations (protection N=2 => the oldest is the only reclaim-eligible one);
    // install the 2nd (its ack must survive). Eligibility comes from the makeLapsed fixture, not
    // from any config weakening.
    const s1 = await buildPastGuarantee(subA, tokens.consumerA);
    const s2 = await buildPastGuarantee(subA, tokens.consumerA);
    const s3 = await buildPastGuarantee(subA, tokens.consumerA);
    const s4 = await buildPastGuarantee(subA, tokens.consumerA);
    await api("POST", `/delivery/snapshots/${s2.snapshotId}/ack`, tokens.consumerA, { outcome: "INSTALLED" }, 202);
    const ackBefore = ackCount(s2.snapshotId);
    const bytesBefore = partBytes(s1.snapshotId);
    const metaBefore = snapMeta(s1.snapshotId);
    if (bytesBefore <= 0) throw new Error(`precondition: s1 has no payload bytes (${bytesBefore})`);

    setRetention(24, 2, 2);
    let reclaimed;
    try {
      reclaimed = reclaim(50);
      await awaitState(s1.snapshotId, "RECLAIMED"); // the live worker may be the committing winner
    } finally { restoreRetention(SHIELD_RETENTION); }
    if (partCount(s1.snapshotId) !== 0 || itemCount(s1.snapshotId) !== 0) throw new Error(`s1 payload not freed (parts=${partCount(s1.snapshotId)}, items=${itemCount(s1.snapshotId)})`);
    if (partBytes(s1.snapshotId) !== 0) throw new Error(`s1 still reports payload bytes`);
    if (snapMeta(s1.snapshotId) !== metaBefore) throw new Error(`tombstone metadata changed:\n  before=${metaBefore}\n  after =${snapMeta(s1.snapshotId)}`);
    if (ackCount(s2.snapshotId) !== ackBefore || ackBefore < 1) throw new Error(`ack history not preserved (${ackBefore} -> ${ackCount(s2.snapshotId)})`);
    if (reclaimedAuditCount(s1.snapshotId) !== 1) throw new Error(`expected exactly one reclaim audit_event, got ${reclaimedAuditCount(s1.snapshotId)}`);
    if (reclaimedOutboxCount(s1.snapshotId) !== 1) throw new Error(`expected exactly one reclaim outbox_event, got ${reclaimedOutboxCount(s1.snapshotId)}`);
    // freshness still correct, derived from the retained finalized_at of the (protected) installed s2
    const status = await api("GET", `/delivery/subscriptions/${subA}/status`, tokens.admin, undefined, 200);
    if (!["FRESH", "STALE"].includes(status.body.state)) throw new Error(`freshness broken after reclaim: ${JSON.stringify(status.body)}`);
    if (status.body.snapshotFinalizedAt !== s2.finalizedAt) throw new Error(`freshness must derive from the installed snapshot's retained finalizedAt: ${status.body.snapshotFinalizedAt} != ${s2.finalizedAt}`);
    return `reclaimed s1 (gen ${s1.generation}); freed ${bytesBefore} payload byte(s) (parts+items gone), tombstone metadata byte-identical; s2 INSTALLED ack preserved; exactly 1 audit + 1 outbox; status=${status.body.state} from s2.finalizedAt (reclaim count=${reclaimed})`;
  });

  // ---------------------------------------------------------------- G3 (EE2)
  await group(3, "protected snapshots (current, latest-INSTALLED, N previous, within-guarantee) are NOT reclaimed", async () => {
    // Fresh subscription so counts are unambiguous.
    const subP = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    // Build 4 past-guarantee generations; install p2.
    const p1 = await buildPastGuarantee(subP, tokens.consumerA);
    const p2 = await buildPastGuarantee(subP, tokens.consumerA);
    const p3 = await buildPastGuarantee(subP, tokens.consumerA);
    const p4 = await buildPastGuarantee(subP, tokens.consumerA);
    await api("POST", `/delivery/snapshots/${p2.snapshotId}/ack`, tokens.consumerA, { outcome: "INSTALLED" }, 202);
    // A within-guarantee current (24h) on top.
    const p5 = await buildAndFetch(subP, tokens.consumerA);

    setRetention(24, 2, 2); // N=2: current + 2 previous protected
    try {
      reclaim(50);
      await awaitState(p1.snapshotId, "RECLAIMED"); // eligible oldest — worker/manual race winner commits
    } finally { restoreRetention(SHIELD_RETENTION); }

    const state = (id) => snapState(id);
    // p5 = current (within guarantee too) protected; p4,p3 = 2 previous protected; p2 = latest-installed protected.
    for (const [name, id] of [["current p5", p5.snapshotId], ["prev p4", p4.snapshotId], ["prev p3", p3.snapshotId], ["installed p2", p2.snapshotId]]) {
      if (state(id) !== "READY") throw new Error(`${name} was wrongly reclaimed (state=${state(id)})`);
      if (partCount(id) < 1) throw new Error(`${name} lost its payload while protected`);
    }
    // p1 (oldest, 4 newer, not installed) SHOULD have been reclaimed -> proves the sweep did run.
    if (state(p1.snapshotId) !== "RECLAIMED") throw new Error(`p1 (eligible oldest) was not reclaimed -> the protection test would be vacuous (state=${state(p1.snapshotId)})`);
    return `N=2: current(p5, also within 24h guarantee), 2 previous(p4,p3) and latest-installed(p2) all retained READY with payload; only the eligible oldest p1 was reclaimed`;
  });

  // ---------------------------------------------------------------- G4 (EE3)
  await group(4, "a sufficient-window snapshot downloads byte-identical (reference consumer INSTALLED) while a concurrent reclaim sweep runs", async () => {
    // A within-guarantee snapshot for subA; some past-guarantee fodder on subP for the sweep.
    const subP = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    await buildPastGuarantee(subP, tokens.consumerA);
    await buildPastGuarantee(subP, tokens.consumerA);
    await buildPastGuarantee(subP, tokens.consumerA);
    await buildPastGuarantee(subP, tokens.consumerA); // 4th so the concurrent sweep has a genuinely eligible target
    const target = await buildAndFetch(subA, tokens.consumerA); // 24h window
    setRetention(24, 2, 2);
    let installResult;
    try {
      // Run the real reference consumer (byte-level verification) and a reclaim sweep concurrently.
      const [result] = await Promise.all([
        Promise.resolve().then(() => runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, cn, { snapshot: target.snapshotId })),
        reclaimAsync(50),
      ]);
      installResult = result;
    } finally { restoreRetention(SHIELD_RETENTION); }
    if (installResult.outcome !== "INSTALLED") throw new Error(`sufficient-window install failed during concurrent GC: ${JSON.stringify(installResult)}`);
    if (installResult.snapshotId !== target.snapshotId) throw new Error(`install target drifted: ${installResult.snapshotId} != ${target.snapshotId}`);
    if (snapState(target.snapshotId) !== "READY") throw new Error(`within-guarantee target was reclaimed by the concurrent sweep (state=${snapState(target.snapshotId)})`);
    return `reference consumer INSTALLED snapshot ${target.snapshotId} byte-identical (all byte-level checks passed) while a reclaim sweep ran concurrently; target stayed READY`;
  });

  // ---------------------------------------------------------------- G5 (EE4)
  await group(5, "start-window guard: a <900s-window snapshot makes the consumer fail-closed (no download/replica/meta/ack) and re-resolve current", async () => {
    const subW = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    const cnW = await spawnConsumerDb(`s3a-w-${tag}`);
    openDbs.add(cnW);
    try {
      const shortSnap = await buildPastGuarantee(subW, tokens.consumerA); // window ~0s
      const current = await buildAndFetch(subW, tokens.consumerA); // 24h window (becomes current)
      const ackShortBefore = ackCount(shortSnap.snapshotId);
      const result = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subW, cnW, { snapshot: shortSnap.snapshotId });
      if (result.outcome !== "INSTALLED") throw new Error(`start-window guard should re-resolve current and install, got ${JSON.stringify(result)}`);
      if (result.snapshotId === shortSnap.snapshotId) throw new Error(`the short-window snapshot was installed instead of being skipped`);
      if (result.snapshotId !== current.snapshotId) throw new Error(`guard did not switch to current: installed ${result.snapshotId}, current ${current.snapshotId}`);
      if (ackCount(shortSnap.snapshotId) !== ackShortBefore) throw new Error(`the short-window snapshot was acknowledged (${ackShortBefore} -> ${ackCount(shortSnap.snapshotId)})`);
      const metaSnap = consumerPsql(cnW, "SELECT snapshot_id FROM delivery_replica_meta WHERE singleton;");
      if (metaSnap !== current.snapshotId) throw new Error(`consumer replica meta points at ${metaSnap}, expected current ${current.snapshotId}`);
      return `short-window snapshot ${shortSnap.snapshotId} skipped fail-closed (no download/replica/meta/ack); guard re-resolved current ${current.snapshotId} and installed it (replica meta -> current)`;
    } finally { teardownConsumerDb(cnW); openDbs.delete(cnW); }
  });

  // ---------------------------------------------------------------- G6 (EE5)
  await group(6, "reclaimed id: owner=410; foreign consumer/tenant=404; same-sub/different-iss is a counterexample under the controller predicate", async () => {
    const subX = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    const x1 = await buildPastGuarantee(subX, tokens.consumerA);
    await buildPastGuarantee(subX, tokens.consumerA); // newer, so x1 is not current
    await buildPastGuarantee(subX, tokens.consumerA);
    await buildPastGuarantee(subX, tokens.consumerA); // 4th: x1 is the oldest of 4 -> reclaim-eligible at N=2
    // Before reclaim, x1 manifest is a normal 200.
    await api("GET", `/delivery/snapshots/${x1.snapshotId}`, tokens.consumerA, undefined, 200);
    setRetention(24, 2, 2);
    try {
      reclaim(50);
      await awaitState(x1.snapshotId, "RECLAIMED");
    } finally { restoreRetention(SHIELD_RETENTION); }

    // Owner -> 410 with a ProblemDetail.
    const owner = await api("GET", `/delivery/snapshots/${x1.snapshotId}`, tokens.consumerA);
    if (owner.status !== 410) throw new Error(`owner expected 410, got ${owner.status}: ${JSON.stringify(owner.body)}`);
    // Foreign consumer (same tenant, registered) -> 404, no existence leak.
    const foreignConsumer = await api("GET", `/delivery/snapshots/${x1.snapshotId}`, tokens.consumerB);
    if (foreignConsumer.status !== 404) throw new Error(`foreign consumer expected 404, got ${foreignConsumer.status}`);
    // Foreign tenant: register the tenant-2 consumer so it PASSES resolveConsumer (otherwise it
    // would 403 as "not registered" — a different gate). A registered tenant-2 consumer asking for
    // a tenant-1 snapshot is filtered by RLS -> 404, proving no cross-tenant existence leak.
    const claimsT2 = decodeJwt(tokens.consumerT2);
    dbQuery(`INSERT INTO mdm_delivery.delivery_consumer(id,tenant_id,iss,sub,azp,display_name,active,created_at,created_by) VALUES (gen_random_uuid(),'${STAGING.tenant2}','${claimsT2.iss}','${claimsT2.sub}',${claimsT2.azp ? `'${claimsT2.azp}'` : "NULL"},'S3a T2 consumer',true,now(),'s3a-seed') ON CONFLICT (tenant_id,iss,sub) DO NOTHING;`);
    const foreignTenant = await api("GET", `/delivery/snapshots/${x1.snapshotId}`, tokens.consumerT2);
    if (foreignTenant.status !== 404) throw new Error(`foreign tenant expected 404, got ${foreignTenant.status}: ${JSON.stringify(foreignTenant.body)}`);

    // Same-sub / different-iss counterexample under the EXACT controller predicate: a second
    // consumer sharing consumer A's sub but a DIFFERENT iss is a DIFFERENT consumer_id, so the
    // 410-eligibility predicate returns nothing for it (would answer 404), while consumer A's own
    // id returns the row (answers 410).
    const altIssConsumerId = (await api("POST", "/delivery/consumers", tokens.admin,
      { iss: `s3a-alt-iss-${tag}`, sub: claimsA.sub, displayName: "S3a same-sub different-iss" }, 202)).body.commandId;
    const ownerSees = reclaimedForConsumer(consumerAId, x1.snapshotId);
    const altSees = reclaimedForConsumer(altIssConsumerId, x1.snapshotId);
    if (ownerSees !== "1") throw new Error(`the exact owner id must see the reclaimed row (got ${ownerSees})`);
    if (altSees !== "0") throw new Error(`a same-sub/different-iss consumer id must NOT see the reclaimed row (got ${altSees}) — identity-binding leak`);
    return `reclaimed ${x1.snapshotId}: owner=410, foreign-consumer=404, foreign-tenant=404; same-sub/different-iss (${altIssConsumerId}) sees 0 rows under the controller predicate while owner (${consumerAId}) sees 1`;
  });

  // ---------------------------------------------------------------- G7 (EE6)
  await group(7, "status/freshness stays correct (no NPE/500) after an older installed snapshot is reclaimed; the tombstone retains finalized_at", async () => {
    const subF = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    const fa = await buildPastGuarantee(subF, tokens.consumerA);
    await api("POST", `/delivery/snapshots/${fa.snapshotId}/ack`, tokens.consumerA, { outcome: "INSTALLED" }, 202); // older install
    const fb = await buildPastGuarantee(subF, tokens.consumerA);
    await api("POST", `/delivery/snapshots/${fb.snapshotId}/ack`, tokens.consumerA, { outcome: "INSTALLED" }, 202); // newer install (latest-installed)
    await buildPastGuarantee(subF, tokens.consumerA); // fc
    await buildPastGuarantee(subF, tokens.consumerA); // current — so the older install fa is the 4th-newest (rank>3, not latest-installed) => eligible

    setRetention(24, 2, 2);
    try {
      reclaim(50);
      await awaitState(fa.snapshotId, "RECLAIMED");
    } finally { restoreRetention(SHIELD_RETENTION); }
    if (snapState(fb.snapshotId) !== "READY") throw new Error(`latest-installed fb must be protected (state=${snapState(fb.snapshotId)})`);
    // fa tombstone retains finalized_at
    const faFinalized = dbQuery(`SELECT finalized_at FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND id='${fa.snapshotId}';`);
    if (!faFinalized || faFinalized === "") throw new Error(`reclaimed fa lost its finalized_at (freshness source)`);
    // status: FRESH from fb's finalized_at, no 500
    const status = await api("GET", `/delivery/subscriptions/${subF}/status`, tokens.admin, undefined, 200);
    if (!["FRESH", "STALE"].includes(status.body.state)) throw new Error(`status broken: ${JSON.stringify(status.body)}`);
    if (status.body.snapshotFinalizedAt !== fb.finalizedAt) throw new Error(`freshness must derive from the current latest-installed fb.finalizedAt: ${status.body.snapshotFinalizedAt} != ${fb.finalizedAt}`);
    if (status.body.lastInstalledSnapshotId !== fb.snapshotId) throw new Error(`lastInstalledSnapshotId regressed: ${status.body.lastInstalledSnapshotId} != ${fb.snapshotId}`);
    return `older installed fa reclaimed (tombstone keeps finalized_at=${faFinalized}); status=${status.body.state} from latest-installed fb.finalizedAt with no NPE/500`;
  });

  // ---------------------------------------------------------------- G8 (EE7)
  await group(8, "crash safety: a kill after the reclaim materialised but BEFORE commit leaves the generation fully retained; a clean sweep then fully reclaims it", async () => {
    const subK = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    // Build 4 FRESH generations (retained_at_least_until in the future, so the committed state never
    // makes any of them reclaim-eligible; the live 2s worker never touches them). k1 is the oldest
    // (rank 4). reclaim is GLOBAL, so it may also sweep other subscriptions' eligible generations in
    // the same txn — the crash rolls ALL of them back, so we assert atomicity on OUR target k1.
    const k1 = await buildAndFetch(subK, tokens.consumerA);
    await buildAndFetch(subK, tokens.consumerA);
    await buildAndFetch(subK, tokens.consumerA);
    await buildAndFetch(subK, tokens.consumerA);
    const partsBefore = partCount(k1.snapshotId);
    if (partsBefore < 1) throw new Error(`precondition: k1 has no parts`);

    // k1 becomes eligible ONLY inside the crashing transaction: both the recency knob (lowered to N=2)
    // and k1's backdated guarantee are UNCOMMITTED (the latter via session_replication_role, a
    // fixture-only trigger bypass), so every other transaction — including the application worker's
    // own 2s reclaim sweep — keeps seeing the committed SHIELD config AND k1's committed future
    // deadline, under which k1 is doubly protected. The kill rolls back BOTH, so no concurrent
    // legitimate reclaim can touch k1 while the rollback is being asserted.
    const session = openStagingDbSession();
    try {
      await session.exec("BEGIN;");
      await session.exec("UPDATE mdm_delivery.delivery_config SET retention_protected_generations=2;");
      await session.exec(`SET session_replication_role = replica; UPDATE mdm_delivery.delivery_snapshot SET retained_at_least_until = now() - interval '1 hour' WHERE tenant_id='${T1}' AND id='${k1.snapshotId}'; SET session_replication_role = DEFAULT;`);
      const n = await session.exec("SELECT mdm_api.reclaim_delivery_snapshots(1000);");
      if (!(Number(n.trim()) >= 1)) throw new Error(`reclaim swept nothing inside the txn (returned ${n}); k1 was expected eligible`);
      // k1 materialised INSIDE the open transaction (visible in this session), NOT yet committed
      const inTxState = await session.exec(`SELECT state FROM mdm_delivery.delivery_snapshot WHERE id='${k1.snapshotId}';`);
      const inTxParts = await session.exec(`SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${k1.snapshotId}';`);
      if (inTxState.trim() !== "RECLAIMED" || inTxParts.trim() !== "0") throw new Error(`k1 reclaim did not materialise in-txn (state=${inTxState}, parts=${inTxParts})`);
      session.hardKill(); // crash BEFORE COMMIT
      await asleep(1500);
    } finally { session.hardKill(); }

    // Fresh connection: the crash rolled everything back -> fully RETAINED (READY + all parts).
    if (snapState(k1.snapshotId) !== "READY") throw new Error(`after crash-before-commit, k1 is not READY (state=${snapState(k1.snapshotId)}) — atomicity violated`);
    if (partCount(k1.snapshotId) !== partsBefore) throw new Error(`after crash-before-commit, k1 has ${partCount(k1.snapshotId)} parts, expected ${partsBefore} (READY with missing parts!)`);

    // A clean sweep now fully reclaims it (converges): a COMMITTED lapse (fixture) + N=2, so the
    // manual sweep and the live worker legitimately race; state convergence is the oracle.
    makeLapsed(k1.snapshotId);
    setRetention(24, 2, 2);
    let n2;
    try {
      n2 = reclaim(1000);
      await awaitState(k1.snapshotId, "RECLAIMED");
    } finally { restoreRetention(SHIELD_RETENTION); }
    if (partCount(k1.snapshotId) !== 0) throw new Error(`clean sweep did not converge (state=${snapState(k1.snapshotId)}, parts=${partCount(k1.snapshotId)})`);
    return `kill after materialisation before commit -> k1 rolled back fully RETAINED (READY + ${partsBefore} parts, never READY-with-missing-parts); clean sweep then fully reclaimed it (manual sweep returned ${n2}, racing the live worker)`;
  });

  // ---------------------------------------------------------------- G9 (EE8)
  await group(9, "concurrent build + set-projection + reclaim on one subscription: no deadlock, no mixed state, bounded SNAP hold (measured)", async () => {
    const subC = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    // eligible fodder on subC for the concurrent reclaim
    await buildPastGuarantee(subC, tokens.consumerA);
    await buildPastGuarantee(subC, tokens.consumerA);
    await buildPastGuarantee(subC, tokens.consumerA);
    await buildPastGuarantee(subC, tokens.consumerA);

    setRetention(24, 2, 2);
    let hold, buildRes, projRes, reclaimRes;
    try {
      const t0 = Date.now();
      const settled = await Promise.allSettled([
        api("POST", `/delivery/subscriptions/${subC}/snapshots`, tokens.consumerA, {}),
        api("POST", `/delivery/subscriptions/${subC}/projection`, tokens.admin, { fieldAllowlist: ["/legalName", "/taxId"] }),
        reclaimAsync(50),
      ]);
      hold = Date.now() - t0;
      [buildRes, projRes, reclaimRes] = settled;
    } finally { restoreRetention(SHIELD_RETENTION); }

    for (const [name, r] of [["build", buildRes], ["set-projection", projRes], ["reclaim", reclaimRes]]) {
      if (r.status === "rejected") {
        if (/40P01|deadlock/i.test(String(r.reason))) throw new Error(`DEADLOCK on ${name}: ${r.reason}`);
        throw new Error(`${name} failed unexpectedly: ${r.reason}`);
      }
    }
    if (buildRes.value.status !== 202) throw new Error(`concurrent build not accepted: ${buildRes.value.status}`);
    if (projRes.value.status !== 202) throw new Error(`concurrent set-projection not accepted: ${projRes.value.status}`);
    // No mixed state: every READY snapshot of subC has all its parts; no READY-with-zero-parts.
    const broken = dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot sn WHERE sn.tenant_id='${T1}' AND sn.subscription_id='${subC}' AND sn.state='READY' AND sn.part_count>0 AND NOT EXISTS (SELECT 1 FROM mdm_delivery.delivery_snapshot_part p WHERE p.tenant_id=sn.tenant_id AND p.snapshot_id=sn.id);`);
    if (broken !== "0") throw new Error(`found ${broken} READY snapshot(s) with missing parts (mixed state)`);
    if (hold > 60_000) throw new Error(`SNAP contention held ${hold}ms (> 60s) — unjustified block`);
    return `build(202) + set-projection(202) + reclaim(${reclaimRes.value}) raced with NO deadlock and NO mixed state; the three contending operations settled in ${hold}ms (bounded SNAP hold)`;
  });

  // ---------------------------------------------------------------- G10 (EE9)
  await group(10, "direct DELETE of a parent, and of a child while the parent is READY, is refused under BOTH app_runtime and the DB owner", async () => {
    const subD = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    const d1 = await buildAndFetch(subD, tokens.consumerA); // READY, within guarantee
    const dbErr = (sql, user) => {
      const r = spawnSync("docker", ["exec", "-i", dbContainerName(), "psql", "-tA", "-v", "VERBOSITY=verbose", "-U", user, "-d", "datapulse", "-c", sql], { encoding: "utf8" });
      return { status: r.status, out: ((r.stdout ?? "") + (r.stderr ?? "")).trim() };
    };
    const cases = [
      ["owner: DELETE parent (READY)", `DELETE FROM mdm_delivery.delivery_snapshot WHERE id='${d1.snapshotId}';`, "postgres", /55000|append-only/i],
      ["owner: DELETE child part (parent READY)", `DELETE FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${d1.snapshotId}';`, "postgres", /55000|RECLAIMED/i],
      ["owner: DELETE child item (parent READY)", `DELETE FROM mdm_delivery.delivery_snapshot_item WHERE snapshot_id='${d1.snapshotId}';`, "postgres", /55000|RECLAIMED/i],
    ];
    const observed = [];
    for (const [name, sql, user, rx] of cases) {
      const r = dbErr(sql, user);
      if (r.status === 0) throw new Error(`${name}: DELETE unexpectedly SUCCEEDED`);
      if (!rx.test(r.out)) throw new Error(`${name}: refused but not by the guard: ${r.out.split("\n").find((l) => /ERROR/.test(l)) ?? r.out}`);
      observed.push(`${name}=refused`);
    }
    // app_runtime has no DML grant at all: a direct DELETE is a privilege refusal (defense in depth).
    const rt = dbErr(`SET ROLE app_runtime; SET datapulse.tenant_id='${T1}'; DELETE FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${d1.snapshotId}';`, "postgres");
    if (rt.status === 0) throw new Error(`app_runtime DELETE unexpectedly SUCCEEDED`);
    if (!/permission denied|42501|55000/i.test(rt.out)) throw new Error(`app_runtime DELETE refused but not by privilege/guard: ${rt.out}`);
    observed.push("app_runtime child DELETE=refused");
    // the snapshot survived every refused attempt, byte-identical
    if (snapState(d1.snapshotId) !== "READY" || partCount(d1.snapshotId) < 1) throw new Error(`d1 was damaged by a refused DELETE (state=${snapState(d1.snapshotId)}, parts=${partCount(d1.snapshotId)})`);
    return `every out-of-band DELETE refused [${observed.join("; ")}]; the READY snapshot ${d1.snapshotId} stayed intact`;
  });

  // ---------------------------------------------------------------- G11 (EE1, worker-driven)
  await group(11, "the RUNNING application worker itself reclaims an eligible generation from its existing poll tick — no manual janitor call", async () => {
    const subV = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    const w1 = await buildPastGuarantee(subV, tokens.consumerA); // oldest lapsed -> the eligible one
    await buildPastGuarantee(subV, tokens.consumerA);
    const w2 = await buildPastGuarantee(subV, tokens.consumerA); // stays protected (recency)
    await buildPastGuarantee(subV, tokens.consumerA); // current — so w1 is the 4th-newest (rank>3) => eligible at N=2
    if (snapState(w1.snapshotId) !== "READY" || partCount(w1.snapshotId) < 1) throw new Error(`precondition: w1 not READY-with-payload`);
    const logsSince = new Date().toISOString();

    // Commit a permissive window (protectedGen=2, the minimum) and DO NOT call any janitor: from here
    // on the ONLY reclaim driver is the application's PipelineWorker.poll() (the same existing 2s tick
    // that expires manual overrides), which since P3-I3-S3c calls the bounded-GC pair
    // mdm_api.reclaim_one_delivery_snapshot + cleanup_reclaimed_delivery_payload (app_worker-only; the
    // obsolete single-tx reclaim_delivery_snapshots is CLOSED by V0036 and this probe issues no psql
    // sweep). w1 (oldest of 4, not installed, past guarantee) must therefore be reclaimed BY THE
    // PRODUCT within a bounded number of ticks — fail-loud at 45s (>20 ticks).
    setRetention(24, 2, 2);
    let elapsed;
    try {
      elapsed = await awaitState(w1.snapshotId, "RECLAIMED", 45_000);
    } finally { restoreRetention(SHIELD_RETENTION); }

    if (partCount(w1.snapshotId) !== 0 || itemCount(w1.snapshotId) !== 0) throw new Error(`worker reclaim left payload behind (parts=${partCount(w1.snapshotId)}, items=${itemCount(w1.snapshotId)})`);
    if (reclaimedAuditCount(w1.snapshotId) !== 1 || reclaimedOutboxCount(w1.snapshotId) !== 1) throw new Error(`worker reclaim evidence wrong (audit=${reclaimedAuditCount(w1.snapshotId)}, outbox=${reclaimedOutboxCount(w1.snapshotId)})`);
    if (snapState(w2.snapshotId) !== "READY" || partCount(w2.snapshotId) < 1) throw new Error(`current w2 must survive the worker sweep (state=${snapState(w2.snapshotId)})`);
    // Attribution: the PipelineWorker's own log line for this sweep (supporting evidence; the DB
    // transition above is load-bearing since the probe made no janitor call itself).
    const logs = spawnSync("docker", ["logs", "--since", logsSince, appContainerName()], { encoding: "utf8" });
    const logLine = (((logs.stdout ?? "") + (logs.stderr ?? "")).split("\n")
      .filter((line) => line.includes("reclaimed") && line.includes("delivery snapshot generations")).pop() ?? "").trim();
    return `PipelineWorker reclaimed w1 ${w1.snapshotId} in ${elapsed}ms (~${Math.max(1, Math.ceil(elapsed / 2000))} poll tick(s)) with NO manual janitor call; payload 0/0, audit+outbox 1/1, current w2 survived READY; app log: ${logLine ? logLine.slice(-150) : "(line not captured in window)"}`;
  });

  // ---------------------------------------------------------------- G12 (EE2, exact-current counterexample)
  await group(12, "exact-current counterexample: the true current READY (NOT the max generation) is protected while FAILED generations sit above it; a genuinely-eligible older READY is reclaimed", async () => {
    // Fresh subscription. Build 4 lapsed READY generations (g1<g2<g3<g4) — g4 is the TRUE current
    // (highest READY). Then insert 3 FAILED snapshots with STRICTLY HIGHER generations above g4, so
    // the max generation of the subscription is a FAILED one, not the current. The buggy V0030
    // predicate (count of strictly-newer generations across ALL states > N) would treat g4 as
    // reclaim-eligible (3 FAILED newer > 2); the corrected V0031 ranks only READY, so g4 is rank 1
    // (current) and protected, while g1 (rank 4) is the only eligible one.
    const subCE = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
      { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;
    const g1 = await buildPastGuarantee(subCE, tokens.consumerA);
    const g2 = await buildPastGuarantee(subCE, tokens.consumerA);
    const g3 = await buildPastGuarantee(subCE, tokens.consumerA);
    const g4 = await buildPastGuarantee(subCE, tokens.consumerA); // the TRUE current (highest READY)
    // Three FAILED generations ABOVE the current (higher generation, no payload) via a controlled
    // fixture (delivery_snapshot has no INSERT guard; generations come from the real sequence so they
    // are strictly greater than g4's).
    dbQuery(`SET datapulse.tenant_id='${T1}';
      INSERT INTO mdm_delivery.delivery_snapshot(id,tenant_id,subscription_id,projection_id,projection_revision,contract_revision,entity_type,state,generation,cut_at,media_type,item_count,part_count,byte_count,failure_reason,created_at,created_by)
      SELECT gen_random_uuid(),'${T1}','${subCE}', pj.id, 1,1,'supplier','FAILED', nextval('mdm_delivery.delivery_snapshot_generation_seq'), now(),'application/x-ndjson',0,0,0,'seeded failure', now(),'s3a-ce'
        FROM mdm_delivery.delivery_projection pj, generate_series(1,3) g
       WHERE pj.tenant_id='${T1}' AND pj.subscription_id='${subCE}' AND pj.revision=(SELECT max(revision) FROM mdm_delivery.delivery_projection WHERE tenant_id='${T1}' AND subscription_id='${subCE}');`);
    const maxGen = dbQuery(`SELECT max(generation)||'|'||max(generation) FILTER (WHERE state='READY') FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND subscription_id='${subCE}';`);
    const [absMax, readyMax] = maxGen.split("|");
    if (!(Number(absMax) > Number(readyMax))) throw new Error(`precondition: the max generation (${absMax}) must be a FAILED one above the current READY (${readyMax})`);
    const currentId = dbQuery(`SELECT mdm_delivery.current_snapshot_id('${T1}','${subCE}');`);
    if (currentId !== g4.snapshotId) throw new Error(`canonical current_snapshot_id=${currentId} != the highest READY g4=${g4.snapshotId}`);
    const g4MetaBefore = snapMeta(g4.snapshotId);

    setRetention(24, 2, 2);
    try {
      reclaim(50);
      await awaitState(g1.snapshotId, "RECLAIMED"); // the genuinely-eligible oldest — proves the sweep ran
    } finally { restoreRetention(SHIELD_RETENTION); }

    // The TRUE current g4 survives READY with byte-identical payload despite 3 FAILED generations above it.
    if (snapState(g4.snapshotId) !== "READY") throw new Error(`the TRUE current g4 was wrongly reclaimed (state=${snapState(g4.snapshotId)}) — defect A regression`);
    if (partCount(g4.snapshotId) < 1) throw new Error(`current g4 lost its payload while protected`);
    if (snapMeta(g4.snapshotId) !== g4MetaBefore) throw new Error(`current g4 metadata changed: before=${g4MetaBefore} after=${snapMeta(g4.snapshotId)}`);
    // g2, g3 (the 2 previous READY) also protected; g1 (oldest READY) was the only reclaim.
    for (const [nm, id] of [["prev g3", g3.snapshotId], ["prev g2", g2.snapshotId]]) {
      if (snapState(id) !== "READY") throw new Error(`${nm} (protected previous) was wrongly reclaimed (state=${snapState(id)})`);
    }
    return `current g4 (gen ${g4.generation}, READY) protected & byte-identical with ${absMax - readyMax} FAILED generation(s) above it (max gen ${absMax} is FAILED); previous g3,g2 protected; only the genuinely-eligible oldest g1 reclaimed`;
  });

  if (cn) { teardownConsumerDb(cn); openDbs.delete(cn); }
  restoreRetention(savedRetention);

  process.stdout.write("\n=== DELIVERY S3a ACCEPTANCE SUMMARY ===\n");
  let passed = 0;
  for (let n = 1; n <= TOTAL; n += 1) {
    const r = results[n] ?? { status: "MISSING", name: `group ${n}`, detail: "not run" };
    if (r.status === "PASS") passed += 1;
    process.stdout.write(`[G${n}/${TOTAL}] ${r.status}  ${r.name}\n`);
  }
  process.stdout.write(`\n${passed}/${TOTAL} evidence groups passed\n`);
  clearTimeout(watchdog);
  if (passed !== TOTAL) process.exit(1);
}

main().catch((error) => {
  process.stderr.write(`\nFATAL: ${error.stack ?? error.message}\n`);
  try { restoreRetention(getRetention()); } catch { /* ignore */ }
  process.exit(1);
});
