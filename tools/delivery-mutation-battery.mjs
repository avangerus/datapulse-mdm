// P3-I3-S2-E1 — MUTATION BATTERY. Proves each of the four isolated verification checks in the
// reference consumer is genuinely LOAD-BEARING (not decorative): for every check it drives the REAL
// reference consumer twice against the same fault —
//   * check ENABLED  (control)  -> the fault is caught: REJECTED at its target stage, replica intact
//                                  (i.e. the committed G14 sub-case's assertion HOLDS), and
//   * check DISABLED (mutation) -> the fault is no longer caught: the un-rejected snapshot INSTALLS
//                                  (i.e. the committed G14 sub-case's assertion would go RED).
// It then runs the REAL delivery-s2-acceptance.mjs with ALL FOUR checks disabled and asserts it
// cannot stay green (G14 fails). Finally it prints the mutation -> reddened-case mapping.
//
// The disable switches are env-gated and OFF in every normal run; nothing here touches product,
// migration, contract, or deploy code. The harness helpers are IMPORTED from delivery-s2-acceptance
// (which runs its own main() only when invoked directly), so there is one source of setup truth.
//
// (G11 status-ordering and G13 consumer-guard are proven on the REAL Java/consumer artifacts by the
// live acceptance groups; their mutation coverage is Hoare's on those artifacts, not switches here.)
//
// Usage: node tools/delivery-mutation-battery.mjs   (needs the same running staging stack as S2)
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  dotenv, STAGING, supplierModel, uniqueTaxId,
  passwordToken, clientToken, decodeJwt, api, dbQuery, ackCount,
  ensureModelPublished, ingestGolden, ensurePublished, buildAndFetch,
  spawnConsumerDb, teardownConsumerDb, dumpReplica, runReferenceConsumer,
} from "./delivery-s2-acceptance.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const ACCEPTANCE = join(ROOT, "tools", "delivery-s2-acceptance.mjs");

// Each check id, the fault that ONLY it catches, and the stage at which the ENABLED check rejects.
const BATTERY = [
  { check: "content-sha-header", fault: "bad-content-sha-header", stage: "byte-level" },
  { check: "manifest-byte-count", fault: "bad-manifest-byte-count", stage: "byte-level" },
  { check: "part-item-count", fault: "bad-part-item-count", stage: "byte-level" },
  { check: "snapshot-id-binding", fault: "manifest-snapshot-id", stage: "binding" },
];

async function main() {
  process.stdout.write(`[mutation-battery] tenant1=${STAGING.tenant1}\n`);
  const tokens = {};
  tokens.reviewer = await passwordToken("reviewer-user", dotenv.REVIEWER_USER_PASSWORD);
  tokens.executor = await passwordToken("executor-user", dotenv.EXECUTOR_USER_PASSWORD);
  tokens.ingest = await passwordToken("ingest-user", dotenv.INGEST_USER_PASSWORD);
  tokens.admin = await clientToken(STAGING.deliveryAdminClientId, dotenv.DELIVERY_ADMIN_CLIENT_SECRET);
  tokens.consumerA = await clientToken(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET);

  await ensureModelPublished(tokens.ingest, "supplier", supplierModel);
  const tag = randomUUID().slice(0, 8);
  const m1 = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `mb-${tag}-a`, { legalName: `MB Alpha ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-A-${tag}` }), "M1");
  const m2 = await ensurePublished(tokens, "supplier", await ingestGolden(tokens, "supplier", `mb-${tag}-b`, { legalName: `MB Bravo ${tag}`, taxId: uniqueTaxId(), registrationNumber: `REG-B-${tag}` }), "M2");
  const claimsA = decodeJwt(tokens.consumerA);
  const consumerAId = (await api("POST", "/delivery/consumers", tokens.admin, { iss: claimsA.iss, sub: claimsA.sub, azp: claimsA.azp, displayName: "MB Consumer A" }, 202)).body.commandId;
  const subA = (await api("POST", `/delivery/consumers/${consumerAId}/subscriptions`, tokens.admin,
    { entityType: "supplier", targetFreshnessSeconds: 900, fieldAllowlist: ["/legalName", "/taxId"] }, 202)).body.commandId;
  process.stdout.write(`[setup] M1=${m1.entityId} M2=${m2.entityId} consumerA=${consumerAId} subA=${subA}\n`);

  const results = [];
  const cn = await spawnConsumerDb(`mb-${tag}`);
  try {
    // A genuine multi-part target (part_size=1, needed for bad-part-item-count) and a content-
    // identical alternate built back-to-back (no publish between), so disabling snapshot-id-binding
    // installs the un-requested-but-real alt cleanly.
    const priorPartSize = dbQuery("SELECT part_size FROM mdm_delivery.delivery_config LIMIT 1;");
    dbQuery("UPDATE mdm_delivery.delivery_config SET part_size=1;");
    let target, alt;
    try {
      target = await buildAndFetch(subA, tokens.consumerA);
      alt = await buildAndFetch(subA, tokens.consumerA);
      if (target.partCount < 2) throw new Error(`expected a multi-part target, got partCount=${target.partCount}`);
    } finally {
      dbQuery(`UPDATE mdm_delivery.delivery_config SET part_size=${priorPartSize};`);
    }

    // One clean baseline install to protect; a rejected (control) install never changes it, so its
    // content stays valid across the loop (each disabled install writes the same published-set content).
    const base = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, cn, { snapshot: target.snapshotId, noAck: true });
    if (base.outcome !== "INSTALLED") throw new Error(`baseline install did not converge: ${JSON.stringify(base)}`);
    const baseDump = dumpReplica(cn);
    const baseAck = ackCount(target.snapshotId);

    for (const b of BATTERY) {
      const opts = { snapshot: target.snapshotId, fault: b.fault, altSnapshot: alt.snapshotId };
      // control — check ENABLED: the fault is caught at its target stage; the replica is untouched
      // and no ack leaks (exactly the committed G14 assertion).
      const enabled = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, cn, opts);
      if (enabled.outcome !== "REJECTED" || enabled.stage !== b.stage) {
        throw new Error(`${b.check}: control (enabled) expected REJECTED@${b.stage}, got ${JSON.stringify(enabled)}`);
      }
      if (dumpReplica(cn) !== baseDump) throw new Error(`${b.check}: control (enabled) run mutated the replica`);
      if (ackCount(target.snapshotId) !== baseAck) throw new Error(`${b.check}: control (enabled) run leaked an ack`);

      // mutation — check DISABLED: the SAME fault now slips through and INSTALLS, so the committed
      // G14 assertion (which expects REJECTED) would go RED. noAck keeps the ledger clean.
      const disabled = runReferenceConsumer(STAGING.consumerAClientId, dotenv.CONSUMER_A_CLIENT_SECRET, subA, cn, { ...opts, disableChecks: b.check, noAck: true });
      if (disabled.outcome !== "INSTALLED") {
        throw new Error(`${b.check}: disabling the check did NOT let its fault through (expected INSTALLED, got ${JSON.stringify(disabled)}) — not load-bearing, or another check caught it`);
      }
      results.push({ check: b.check, fault: b.fault, enabled: `REJECTED@${b.stage}`, disabled: "INSTALLED" });
      process.stdout.write(`PASS  disable ${b.check.padEnd(20)} -> fault ${b.fault.padEnd(24)} : enabled=REJECTED@${b.stage}, disabled=INSTALLED  (G14/${b.fault} reddened)\n`);
    }

    // ALL FOUR disabled -> the REAL acceptance cannot stay green (G14 fails). This runs the full
    // suite once; only G14 flips (the other groups' checks are untouched by these four switches).
    process.stdout.write(`\n[all-four] running delivery-s2-acceptance.mjs with DELIVERY_DISABLE_CHECKS=<all four>...\n`);
    const allOff = spawnSync(process.execPath, [ACCEPTANCE], {
      encoding: "utf8", cwd: ROOT,
      env: { ...process.env, DELIVERY_DISABLE_CHECKS: BATTERY.map((b) => b.check).join(",") },
    });
    const out = (allOff.stdout ?? "") + (allOff.stderr ?? "");
    const g14Failed = /\[G14\/\d+\]\s+FAIL/.test(out);
    if (allOff.status === 0 || !g14Failed) {
      throw new Error(`all-four-disabled: acceptance stayed green or G14 did not fail (exit ${allOff.status}). tail:\n${out.slice(-1200)}`);
    }
    const summaryLine = out.split("\n").reverse().find((l) => /evidence groups passed/.test(l)) ?? "(summary line not found)";
    process.stdout.write(`PASS  all four disabled -> acceptance exited ${allOff.status}, G14 FAIL, "${summaryLine.trim()}"\n`);
  } finally {
    teardownConsumerDb(cn);
  }

  process.stdout.write(`\n=== MUTATION -> REDDENED COMMITTED CASE ===\n`);
  for (const r of results) {
    process.stdout.write(`  disable ${r.check.padEnd(20)} reddens G14/${r.fault.padEnd(24)} (enabled ${r.enabled} -> disabled ${r.disabled})\n`);
  }
  process.stdout.write(`  disable ALL FOUR      reddens delivery-s2-acceptance.mjs itself (G14 FAIL -> non-green)\n`);
  const ok = results.length === BATTERY.length;
  process.stdout.write(`\n${results.length}/${BATTERY.length} single-check mutations reddened their committed case; all-four-off is non-green\n`);
  if (!ok) process.exit(1);
}

main().catch((error) => {
  process.stderr.write(`\nFATAL: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
