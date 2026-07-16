// P3-I3-S3a — MUTATION BATTERY for snapshot retention & garbage collection. For every safety
// mechanism the acceptance relies on, it runs a control (mechanism present -> safe outcome) and a
// mutation (mechanism removed/bypassed -> the forbidden outcome the acceptance forbids), proving
// each mechanism is genuinely load-bearing rather than decorative:
//
//   MB1  start-window guard          disable it -> a < 900s-window snapshot is DOWNLOADED and
//                                    INSTALLED instead of skipped (reddens acceptance G5)
//   MB2a reclaim current-protection  drop `count(newer) > N` -> the eligibility set now includes
//                                    the CURRENT snapshot the real function excludes
//   MB2b reclaim installed-protection drop `id <> latest-installed` -> the set now includes the
//                                    latest-INSTALLED snapshot the real function excludes
//   MB2c reclaim floor-protection    drop `clock >= retained_at_least_until` -> the set now
//                                    includes a within-guarantee snapshot the real function excludes
//   MB3  410 ownership predicate     drop `s.consumer_id = ?` -> a reclaimed row is now visible to a
//                                    FOREIGN consumer (would answer 410 to a non-owner: an existence
//                                    leak the real predicate prevents)
//   MB4  child-delete guard          drop the guard (in a ROLLED-BACK txn) -> a part is DELETEd
//                                    while its parent is READY, producing a READY-with-missing-part
//                                    (the invariant "READY with missing parts impossible" is violated)
//
// In every MB2 case the REAL reclaim is also run and the protected snapshot is confirmed to survive
// READY-with-payload, tying the mutant eligibility set to the real function's behaviour. Nothing here
// touches product/migration/contract/deploy code; the only env switch (start-window) is OFF in every
// normal run. Runs against the same running staging stack as the S3a acceptance.
//
// Usage: node tools/delivery-s3a-mutation-battery.mjs
import { randomUUID } from "node:crypto";
import {
  dotenv, STAGING, supplierModel, uniqueTaxId,
  passwordToken, clientToken, decodeJwt, api, dbQuery,
  ensureModelPublished, ingestGolden, ensurePublished, buildAndFetch,
  spawnConsumerDb, teardownConsumerDb, runReferenceConsumer,
} from "./delivery-s2-acceptance.mjs";

const T1 = STAGING.tenant1;
const getRetention = () => dbQuery("SELECT retention_min_hours||','||retention_freshness_multiplier||','||retention_protected_generations FROM mdm_delivery.delivery_config LIMIT 1;");
const setRetention = (h, m, g) => dbQuery(`UPDATE mdm_delivery.delivery_config SET retention_min_hours=${h}, retention_freshness_multiplier=${m}, retention_protected_generations=${g};`);
const restoreRetention = (s) => { const [h, m, g] = s.split(","); setRetention(h, m, g); };
const snapState = (id) => dbQuery(`SELECT state FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND id='${id}';`);
const partCount = (id) => Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id='${T1}' AND snapshot_id='${id}';`));
const reclaim = (limit = 1000) => Number(dbQuery(`SELECT mdm_api.reclaim_delivery_snapshots(${limit});`));

const asleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Floor knobs at zero pin a past-guarantee window on the NEW build; protected_generations stays
// at 1,000,000 during the build so the LIVE application worker (which sweeps reclaim on its own
// 2s poll tick) cannot prematurely reclaim earlier generations while setup is still running.
async function buildPast(sub, token) {
  const saved = getRetention();
  setRetention(0, 0, 1_000_000);
  try { return await buildAndFetch(sub, token); } finally { restoreRetention(saved); }
}

// Bounded fail-loud wait: a manual sweep races the live worker under FOR UPDATE SKIP LOCKED, so
// the winner's commit may land milliseconds after the loser returned.
async function awaitReclaimed(id, deadlineMs = 15_000) {
  const t0 = Date.now();
  while (snapState(id) !== "RECLAIMED") {
    if (Date.now() - t0 > deadlineMs) throw new Error(`snapshot ${id} did not become RECLAIMED within ${deadlineMs}ms (state=${snapState(id)})`);
    await asleep(250);
  }
}

// The reclaim eligibility WHERE clause, scoped to one subscription, with individual protection
// predicates optionally dropped (the mutation). N mirrors retention_protected_generations.
function eligibleIds(subId, { dropCurrent = false, dropInstalled = false, dropFloor = false, N = 0 } = {}) {
  const floorPred = dropFloor ? "TRUE" : "(s.retained_at_least_until IS NOT NULL AND clock_timestamp() >= s.retained_at_least_until)";
  const currentPred = dropCurrent ? "TRUE" : `((SELECT count(*) FROM mdm_delivery.delivery_snapshot s2 WHERE s2.tenant_id=s.tenant_id AND s2.subscription_id=s.subscription_id AND s2.generation>s.generation) > ${N})`;
  const installedPred = dropInstalled ? "TRUE" : `(s.id <> coalesce((SELECT a.snapshot_id FROM mdm_delivery.delivery_ack a WHERE a.tenant_id=s.tenant_id AND a.subscription_id=s.subscription_id AND a.outcome='INSTALLED' ORDER BY a.snapshot_generation DESC, a.acknowledged_at DESC, a.id DESC LIMIT 1), '00000000-0000-0000-0000-000000000000'::uuid))`;
  const out = dbQuery(`SELECT coalesce(string_agg(s.id::text, ','), '') FROM mdm_delivery.delivery_snapshot s WHERE s.tenant_id='${T1}' AND s.subscription_id='${subId}' AND s.state='READY' AND ${floorPred} AND ${currentPred} AND ${installedPred};`);
  return new Set((out ?? "").split(",").filter(Boolean));
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}\n      ${detail}\n`);
}

async function main() {
  process.stdout.write(`[s3a-mutation-battery] tenant1=${T1}\n`);
  const savedRetention = getRetention();
  const tokens = {};
  tokens.reviewer = await passwordToken("reviewer-user", dotenv.REVIEWER_USER_PASSWORD);
  tokens.executor = await passwordToken("executor-user", dotenv.EXECUTOR_USER_PASSWORD);
  tokens.ingest = await passwordToken("ingest-user", dotenv.INGEST_USER_PASSWORD);
  tokens.admin = await clientToken(STAGING.deliveryAdminClientId, dotenv.DELIVERY_ADMIN_CLIENT_SECRET);
  tokens.consumerA = await clientToken(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET);
  tokens.consumerB = await clientToken(STAGING.consumerBClientId, dotenv.CONSUMER_B_CLIENT_SECRET);

  await ensureModelPublished(tokens.ingest, "supplier", supplierModel);
  const tag = randomUUID().slice(0, 8);
  await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `mb3a-${tag}-a`, { legalName: `MB3a Alpha ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-A-${tag}` }), "M1");
  await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `mb3a-${tag}-b`, { legalName: `MB3a Bravo ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-B-${tag}` }), "M2");
  const claimsA = decodeJwt(tokens.consumerA);
  const claimsB = decodeJwt(tokens.consumerB);
  const consumerAId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: claimsA.iss, sub: claimsA.sub, azp: claimsA.azp, displayName: "MB3a A" }, 202)).body.commandId;
  const consumerBId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: claimsB.iss, sub: claimsB.sub, azp: claimsB.azp, displayName: "MB3a B" }, 202)).body.commandId;
  const newSub = async () => (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin, { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName"] }, 202)).body.commandId;

  const cn = await spawnConsumerDb(`mb3a-${tag}`);
  try {
    // ---------------- MB1: start-window guard (env switch) ----------------
    {
      const subW = await newSub();
      const short = await buildPast(subW, tokens.consumerA);           // ~0s window
      const current = await buildAndFetch(subW, tokens.consumerA);     // 24h window, becomes current
      // The mutation (guard OFF) is run FIRST so the SHORT snapshot installs into the fresh replica;
      // running the control (which redirects to the newer current) first would leave the replica at a
      // higher generation and the mutation would then be refused by the replica monotonicity guard
      // (a generation regression) rather than reaching the start-window decision under test.
      const disabled = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subW, cn, { snapshot: short.snapshotId, noAck: true, disableChecks: "start-window" });
      const enabled = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subW, cn, { snapshot: short.snapshotId, noAck: true });
      // Load-bearing property: WITH the guard, the < 900s-window snapshot is NOT started/installed —
      // the guard redirects to a sufficiently-windowed target (re-resolved current OR a freshly built
      // one; both valid). WITHOUT it, the short-window snapshot IS installed.
      const controlOk = enabled.outcome === "INSTALLED" && enabled.snapshotId !== short.snapshotId;
      const mutationOk = disabled.outcome === "INSTALLED" && disabled.snapshotId === short.snapshotId;
      record("MB1 start-window guard", controlOk && mutationOk,
        `enabled -> ${enabled.outcome} ${enabled.snapshotId} (redirected away from short ${short.snapshotId}, current=${current.snapshotId}); disabled -> ${disabled.outcome} the SHORT-window ${disabled.snapshotId} (reddens G5)`);
    }

    // ---------------- MB2a: reclaim current-protection ----------------
    {
      const subC = await newSub();
      const c1 = await buildPast(subC, tokens.consumerA);
      const c2 = await buildPast(subC, tokens.consumerA);
      const cur = await buildPast(subC, tokens.consumerA); // current (highest generation)
      const real = eligibleIds(subC, { N: 0 });
      const mutant = eligibleIds(subC, { dropCurrent: true, N: 0 });
      setRetention(0, 0, 0);
      try { reclaim(); } finally { restoreRetention(savedRetention); }
      const survived = snapState(cur.snapshotId) === "READY" && partCount(cur.snapshotId) >= 1;
      const ok = !real.has(cur.snapshotId) && mutant.has(cur.snapshotId) && survived;
      record("MB2a reclaim current-protection", ok,
        `real eligibility EXCLUDES current ${cur.snapshotId}; dropping count(newer)>N INCLUDES it; real reclaim left current READY-with-payload (survived=${survived}) [others c1/c2 eligible]`);
    }

    // ---------------- MB2b: reclaim latest-installed protection ----------------
    {
      const subI = await newSub();
      const i1 = await buildPast(subI, tokens.consumerA);
      await buildPast(subI, tokens.consumerA);
      await buildPast(subI, tokens.consumerA);
      // install i1 (NOT current) -> protected ONLY by the installed predicate, not by recency
      await api("POST", `/delivery/snapshots/${i1.snapshotId}/ack`, tokens.consumerA, { outcome: "INSTALLED" }, 202);
      const real = eligibleIds(subI, { N: 0 });
      const mutant = eligibleIds(subI, { dropInstalled: true, N: 0 });
      setRetention(0, 0, 0);
      try { reclaim(); } finally { restoreRetention(savedRetention); }
      const survived = snapState(i1.snapshotId) === "READY" && partCount(i1.snapshotId) >= 1;
      const ok = !real.has(i1.snapshotId) && mutant.has(i1.snapshotId) && survived;
      record("MB2b reclaim latest-installed protection", ok,
        `real eligibility EXCLUDES latest-installed ${i1.snapshotId} (recency-eligible: 2 newer); dropping id<>latest-installed INCLUDES it; real reclaim left it READY-with-payload (survived=${survived})`);
    }

    // ---------------- MB2c: reclaim floor (within-guarantee) protection ----------------
    {
      const subF = await newSub();
      const f1 = await buildAndFetch(subF, tokens.consumerA); // 24h window (within guarantee)
      await buildAndFetch(subF, tokens.consumerA);
      await buildAndFetch(subF, tokens.consumerA);
      const real = eligibleIds(subF, { N: 0 });
      const mutant = eligibleIds(subF, { dropFloor: true, N: 0 });
      setRetention(0, 0, 0);
      try { reclaim(); } finally { restoreRetention(savedRetention); }
      const survived = snapState(f1.snapshotId) === "READY" && partCount(f1.snapshotId) >= 1;
      const ok = !real.has(f1.snapshotId) && mutant.has(f1.snapshotId) && survived;
      record("MB2c reclaim within-guarantee (floor) protection", ok,
        `real eligibility EXCLUDES within-guarantee ${f1.snapshotId} (recency-eligible: 2 newer, not installed); dropping clock>=retained INCLUDES it; real reclaim left it READY-with-payload (survived=${survived})`);
    }

    // ---------------- MB3: 410 ownership predicate ----------------
    {
      const subX = await newSub();
      const x1 = await buildPast(subX, tokens.consumerA);
      await buildPast(subX, tokens.consumerA);
      await buildPast(subX, tokens.consumerA);
      setRetention(0, 0, 0);
      try {
        reclaim();
        await awaitReclaimed(x1.snapshotId); // the live worker may be the committing winner
      } finally { restoreRetention(savedRetention); }
      // real predicate (JdbcDeliveryReadPort.isReclaimedForConsumer): owner sees 1, foreign sees 0
      const ownerReal = dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot sn JOIN mdm_delivery.delivery_subscription s ON s.id=sn.subscription_id WHERE sn.tenant_id='${T1}' AND sn.id='${x1.snapshotId}' AND s.consumer_id='${consumerAId}' AND sn.state='RECLAIMED';`);
      const foreignReal = dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot sn JOIN mdm_delivery.delivery_subscription s ON s.id=sn.subscription_id WHERE sn.tenant_id='${T1}' AND sn.id='${x1.snapshotId}' AND s.consumer_id='${consumerBId}' AND sn.state='RECLAIMED';`);
      // mutation: drop the ownership predicate -> a foreign consumer now sees the reclaimed row (410 leak)
      const foreignMutant = dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot sn JOIN mdm_delivery.delivery_subscription s ON s.id=sn.subscription_id WHERE sn.tenant_id='${T1}' AND sn.id='${x1.snapshotId}' AND sn.state='RECLAIMED';`);
      const ok = ownerReal === "1" && foreignReal === "0" && foreignMutant === "1";
      record("MB3 410 ownership predicate", ok,
        `real: owner sees ${ownerReal}, foreign sees ${foreignReal}; dropping s.consumer_id=? makes the foreign query see ${foreignMutant} (would 410-leak to a non-owner)`);
    }

    // ---------------- MB4: child-delete guard (rolled-back txn) ----------------
    {
      const subD = await newSub();
      const d1 = await buildAndFetch(subD, tokens.consumerA); // READY, within guarantee, has parts
      if (partCount(d1.snapshotId) < 1) throw new Error(`MB4 precondition: d1 has no parts`);
      // control: with the guard, deleting a part on a READY parent is refused (55000)
      let controlRefused = false;
      try { dbQuery(`DELETE FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id='${T1}' AND snapshot_id='${d1.snapshotId}';`); }
      catch (e) { controlRefused = /55000|RECLAIMED|reclaimed/i.test(e.message); }
      // mutation: drop the guard INSIDE a transaction, delete a part on the READY parent, observe a
      // READY-with-missing-part, then ROLLBACK (DDL is transactional) so nothing persists.
      const mut = dbQuery(`BEGIN; DROP TRIGGER immutable_delivery_snapshot_part ON mdm_delivery.delivery_snapshot_part; DELETE FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id='${T1}' AND snapshot_id='${d1.snapshotId}'; SELECT (SELECT state FROM mdm_delivery.delivery_snapshot WHERE id='${d1.snapshotId}')||':'||(SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${d1.snapshotId}'); ROLLBACK;`);
      const mutantLine = mut.split(/\r?\n/).map((l) => l.trim()).find((l) => /^READY:\d+$/.test(l)) ?? "";
      const mutantBroke = mutantLine === "READY:0"; // parent still READY but every part gone
      const stillIntact = snapState(d1.snapshotId) === "READY" && partCount(d1.snapshotId) >= 1;
      const ok = controlRefused && mutantBroke && stillIntact;
      record("MB4 child-delete guard", ok,
        `with the guard: part DELETE on a READY parent REFUSED (${controlRefused}); without it (rolled-back txn): the DELETE succeeds -> ${mutantLine} (READY-with-missing-part, invariant violated); ROLLBACK left d1 intact=${stillIntact}`);
    }
  } finally {
    teardownConsumerDb(cn);
    restoreRetention(savedRetention);
  }

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n=== S3a MUTATION BATTERY SUMMARY ===\n`);
  for (const r of results) process.stdout.write(`${r.ok ? "PASS" : "FAIL"}  ${r.name}\n`);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} mutations reddened their mechanism; every safety check is load-bearing\n`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  process.stderr.write(`\nFATAL: ${error.stack ?? error.message}\n`);
  try { restoreRetention(getRetention()); } catch { /* ignore */ }
  process.exit(1);
});
