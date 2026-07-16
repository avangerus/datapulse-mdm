// P3-I3-S3a(-C1) — MUTATION BATTERY for snapshot retention & garbage collection. For every safety
// mechanism the acceptance relies on, it pairs a CONTROL (mechanism in force -> safe outcome) with a
// MUTATION (the observable INPUT the mechanism keys on is changed -> the forbidden outcome), proving
// each mechanism is genuinely load-bearing rather than decorative. Crucially, no case reconstructs
// the production reclaim predicate in the test: eligibility is decided ONLY by the real
// mdm_api.reclaim_delivery_snapshots, and each case flips exactly ONE observable snapshot attribute
// (recency rank / latest-installed / guarantee window) and observes the real function's decision.
//
//   MB1  start-window guard          disable it (env switch) -> a <900s-window snapshot is DOWNLOADED
//                                    and INSTALLED instead of skipped (reddens acceptance G5)
//   MB2a reclaim recency-protection  the ONLY difference between a survivor and a reclaimed snapshot
//                                    is recency RANK (rank <= current+2previous survives; rank beyond
//                                    is reclaimed) — the real reclaim decides, observed
//   MB2b reclaim installed-protection two snapshots BOTH beyond the recency buffer: the INSTALLED one
//                                    survives, the non-installed one is reclaimed (install is the only
//                                    difference) — the real reclaim decides, observed
//   MB2c reclaim floor-protection    two snapshots BOTH beyond the recency buffer: the still-within-
//                                    guarantee one survives, the lapsed one is reclaimed (the guarantee
//                                    window is the only difference) — the real reclaim decides
//   MB3  410 ownership binding       a reclaimed id answers its OWNER 410 and a FOREIGN consumer 404
//                                    over the real HTTP surface (no existence leak) — observed, not a
//                                    reconstructed SQL predicate
//   MB4  child-delete guard          drop the REAL guard trigger (in a ROLLED-BACK txn) -> a part is
//                                    DELETEd while its parent is READY, producing a READY-with-missing-
//                                    part (the invariant "READY with missing parts impossible" broken)
//
// Test-time eligibility is created ONLY by the makeLapsed fixture (backdating one snapshot's pinned
// deadline via a superuser trigger bypass); the global retention config is NEVER weakened below the
// V0031 floor (24/2/2) — protected_generations is only ever RAISED to shield the live 2s worker
// during setup and lowered to the minimum 2 around each reclaim. Runs against the same running
// staging stack as the S3a acceptance.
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
// V0031: the floor knobs (min_hours/multiplier) can only strengthen the guarantee, so eligibility is
// NEVER created by lowering them. protected_generations may still be RAISED — SHIELD pins it huge so
// the live worker cannot reclaim any lapsed snapshot mid-setup; a case lowers it to the minimum 2
// only around its own reclaim, then re-SHIELDs.
const SHIELD = "24,2,1000000";
const getRetention = () => dbQuery("SELECT retention_min_hours||','||retention_freshness_multiplier||','||retention_protected_generations FROM mdm_delivery.delivery_config LIMIT 1;");
const setRetention = (h, m, g) => dbQuery(`UPDATE mdm_delivery.delivery_config SET retention_min_hours=${h}, retention_freshness_multiplier=${m}, retention_protected_generations=${g};`);
const restoreRetention = (s) => { const [h, m, g] = s.split(","); setRetention(h, m, g); };
const snapState = (id) => dbQuery(`SELECT state FROM mdm_delivery.delivery_snapshot WHERE tenant_id='${T1}' AND id='${id}';`);
const partCount = (id) => Number(dbQuery(`SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id='${T1}' AND snapshot_id='${id}';`));
const reclaim = (limit = 1000) => Number(dbQuery(`SELECT mdm_api.reclaim_delivery_snapshots(${limit});`));

const asleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Controlled fixture: backdate ONLY this snapshot's pinned guarantee into the past so it is genuinely
// past its guarantee, WITHOUT weakening the global config. The immutability trigger is bypassed for
// this single fixture UPDATE (superuser session_replication_role), never in production; finalized_at
// is untouched.
const makeLapsed = (id) => dbQuery(`SET session_replication_role = replica; UPDATE mdm_delivery.delivery_snapshot SET retained_at_least_until = now() - interval '1 hour' WHERE tenant_id='${T1}' AND id='${id}'; SET session_replication_role = DEFAULT;`);
async function buildLapsed(sub, token) { const m = await buildAndFetch(sub, token); makeLapsed(m.snapshotId); return m; }

// Bounded fail-loud wait: a manual sweep races the live worker under FOR UPDATE SKIP LOCKED, so the
// winner's commit may land milliseconds after the loser returned.
async function awaitReclaimed(id, deadlineMs = 15_000) {
  const t0 = Date.now();
  while (snapState(id) !== "RECLAIMED") {
    if (Date.now() - t0 > deadlineMs) throw new Error(`snapshot ${id} did not become RECLAIMED within ${deadlineMs}ms (state=${snapState(id)})`);
    await asleep(250);
  }
}
// Run the real reclaim at the minimum protection (N=2), racing/joining the live worker, then re-shield.
async function reclaimAtMinProtection(waitId) {
  setRetention(24, 2, 2);
  try { reclaim(); if (waitId) await awaitReclaimed(waitId); } finally { restoreRetention(SHIELD); }
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}\n      ${detail}\n`);
}

async function main() {
  process.stdout.write(`[s3a-mutation-battery] tenant1=${T1}\n`);
  const savedRetention = getRetention();
  restoreRetention(SHIELD); // shield the whole setup from the live worker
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
      const short = await buildLapsed(subW, tokens.consumerA);          // < 900s window (lapsed)
      const current = await buildAndFetch(subW, tokens.consumerA);      // 24h window, becomes current
      // The mutation (guard OFF) is run FIRST so the SHORT snapshot installs into the fresh replica;
      // running the control first would leave the replica at a higher generation and the mutation
      // would then be refused by the replica monotonicity guard rather than reaching the guard.
      const disabled = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subW, cn, { snapshot: short.snapshotId, noAck: true, disableChecks: "start-window" });
      const enabled = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subW, cn, { snapshot: short.snapshotId, noAck: true });
      const controlOk = enabled.outcome === "INSTALLED" && enabled.snapshotId !== short.snapshotId;
      const mutationOk = disabled.outcome === "INSTALLED" && disabled.snapshotId === short.snapshotId;
      record("MB1 start-window guard", controlOk && mutationOk,
        `enabled -> ${enabled.outcome} ${enabled.snapshotId} (redirected away from short ${short.snapshotId}, current=${current.snapshotId}); disabled -> ${disabled.outcome} the SHORT-window ${disabled.snapshotId} (reddens G5)`);
    }

    // ---------------- MB2a: reclaim recency-protection (rank is the only difference) ----------------
    {
      const sub = await newSub();
      const s1 = await buildLapsed(sub, tokens.consumerA); // oldest -> rank 4
      await buildLapsed(sub, tokens.consumerA);
      const s3 = await buildLapsed(sub, tokens.consumerA); // rank 2 -> recency-protected
      await buildLapsed(sub, tokens.consumerA);            // current
      await reclaimAtMinProtection(s1.snapshotId);
      // Both s1 and s3 are lapsed and not installed; the ONLY difference is recency rank (4 vs 2).
      const eligibleReclaimed = snapState(s1.snapshotId) === "RECLAIMED";
      const protectedSurvived = snapState(s3.snapshotId) === "READY" && partCount(s3.snapshotId) >= 1;
      record("MB2a reclaim recency-protection", eligibleReclaimed && protectedSurvived,
        `both lapsed+uninstalled; the ONLY difference is recency rank: the real reclaim RECLAIMED the beyond-buffer s1 (${snapState(s1.snapshotId)}) and RETAINED the within-buffer s3 READY-with-payload (survived=${protectedSurvived})`);
    }

    // ---------------- MB2b: reclaim latest-installed protection (install is the only difference) ----------------
    {
      const sub = await newSub();
      const i1 = await buildLapsed(sub, tokens.consumerA); // rank 5 -> beyond buffer, NOT installed
      const i2 = await buildLapsed(sub, tokens.consumerA); // rank 4 -> beyond buffer, INSTALLED
      await buildLapsed(sub, tokens.consumerA);
      await buildLapsed(sub, tokens.consumerA);
      await buildLapsed(sub, tokens.consumerA);            // current
      await api("POST", `/delivery/snapshots/${i2.snapshotId}/ack`, tokens.consumerA, { outcome: "INSTALLED" }, 202);
      await reclaimAtMinProtection(i1.snapshotId);
      // i1 and i2 are BOTH lapsed and beyond the recency buffer; the ONLY difference is that i2 is the
      // latest-INSTALLED snapshot.
      const nonInstalledReclaimed = snapState(i1.snapshotId) === "RECLAIMED";
      const installedSurvived = snapState(i2.snapshotId) === "READY" && partCount(i2.snapshotId) >= 1;
      record("MB2b reclaim latest-installed protection", nonInstalledReclaimed && installedSurvived,
        `both lapsed & beyond the recency buffer; the ONLY difference is the install: the real reclaim RECLAIMED the non-installed i1 (${snapState(i1.snapshotId)}) and RETAINED the latest-INSTALLED i2 READY-with-payload (survived=${installedSurvived})`);
    }

    // ---------------- MB2c: reclaim within-guarantee (floor) protection (the window is the only difference) ----------------
    {
      const sub = await newSub();
      const f1 = await buildLapsed(sub, tokens.consumerA);   // rank 5 -> beyond buffer, LAPSED
      const f2 = await buildAndFetch(sub, tokens.consumerA); // rank 4 -> beyond buffer, still WITHIN 24h guarantee
      await buildLapsed(sub, tokens.consumerA);
      await buildLapsed(sub, tokens.consumerA);
      await buildLapsed(sub, tokens.consumerA);              // current
      await reclaimAtMinProtection(f1.snapshotId);
      // f1 and f2 are BOTH beyond the recency buffer and neither is installed; the ONLY difference is
      // that f2 is still inside its published guarantee.
      const lapsedReclaimed = snapState(f1.snapshotId) === "RECLAIMED";
      const withinGuaranteeSurvived = snapState(f2.snapshotId) === "READY" && partCount(f2.snapshotId) >= 1;
      record("MB2c reclaim within-guarantee (floor) protection", lapsedReclaimed && withinGuaranteeSurvived,
        `both beyond the recency buffer & uninstalled; the ONLY difference is the guarantee window: the real reclaim RECLAIMED the lapsed f1 (${snapState(f1.snapshotId)}) and RETAINED the within-guarantee f2 READY-with-payload (survived=${withinGuaranteeSurvived})`);
    }

    // ---------------- MB3: 410 ownership binding (real HTTP surface, no reconstruction) ----------------
    {
      const subX = await newSub();
      const x1 = await buildLapsed(subX, tokens.consumerA); // rank 4 -> eligible
      await buildLapsed(subX, tokens.consumerA);
      await buildLapsed(subX, tokens.consumerA);
      await buildLapsed(subX, tokens.consumerA);            // current
      await reclaimAtMinProtection(x1.snapshotId);
      // Observed over the real controller: the exact OWNER gets 410 Gone; a FOREIGN registered
      // consumer gets 404 (no existence leak). The ownership binding is what separates the two.
      const owner = await api("GET", `/delivery/snapshots/${x1.snapshotId}`, tokens.consumerA);
      const foreign = await api("GET", `/delivery/snapshots/${x1.snapshotId}`, tokens.consumerB);
      const ok = owner.status === 410 && foreign.status === 404;
      record("MB3 410 ownership binding", ok,
        `reclaimed ${x1.snapshotId}: owner (consumerA) -> HTTP ${owner.status} (Gone), foreign (consumerB) -> HTTP ${foreign.status} (no existence leak); the (tenant, consumer) binding separates 410 from 404`);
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
      // mutation: drop the REAL guard trigger INSIDE a transaction, delete a part on the READY parent,
      // observe a READY-with-missing-part, then ROLLBACK (DDL is transactional) so nothing persists.
      const mut = dbQuery(`BEGIN; DROP TRIGGER immutable_delivery_snapshot_part ON mdm_delivery.delivery_snapshot_part; DELETE FROM mdm_delivery.delivery_snapshot_part WHERE tenant_id='${T1}' AND snapshot_id='${d1.snapshotId}'; SELECT (SELECT state FROM mdm_delivery.delivery_snapshot WHERE id='${d1.snapshotId}')||':'||(SELECT count(*) FROM mdm_delivery.delivery_snapshot_part WHERE snapshot_id='${d1.snapshotId}'); ROLLBACK;`);
      const mutantLine = mut.split(/\r?\n/).map((l) => l.trim()).find((l) => /^READY:\d+$/.test(l)) ?? "";
      const mutantBroke = mutantLine === "READY:0"; // parent still READY but every part gone
      const stillIntact = snapState(d1.snapshotId) === "READY" && partCount(d1.snapshotId) >= 1;
      record("MB4 child-delete guard", controlRefused && mutantBroke && stillIntact,
        `with the guard: part DELETE on a READY parent REFUSED (${controlRefused}); without it (rolled-back txn): the DELETE succeeds -> ${mutantLine} (READY-with-missing-part, invariant violated); ROLLBACK left d1 intact=${stillIntact}`);
    }
  } finally {
    teardownConsumerDb(cn);
    restoreRetention(savedRetention);
  }

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n=== S3a MUTATION BATTERY SUMMARY ===\n`);
  for (const r of results) process.stdout.write(`${r.ok ? "PASS" : "FAIL"}  ${r.name}\n`);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} mechanisms proven load-bearing (observable contract, no production-predicate reconstruction)\n`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  process.stderr.write(`\nFATAL: ${error.stack ?? error.message}\n`);
  try { restoreRetention(getRetention()); } catch { /* ignore */ }
  process.exit(1);
});
