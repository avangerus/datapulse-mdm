// P3-I3-S3a-C2 — committed MUTATION BATTERY for the child-proof gate binding (Blocker 4B). It proves
// that a mandatory child-proof stage receipt ("delivery-upgrade" / "barrier") is CAUSALLY and
// CRYPTOGRAPHICALLY bound to a specific, successfully re-verified CHILD proof — so the control-flow
// false-green (wrap the child run+verify in `if (false) { ... }` and still call
// appendReceipt("<stage>")) reddens the gate. Every RED case reproduces exactly what a skipped /
// stubbed / gutted child leaves behind, and each is checked against the REAL child receipt verifiers
// (verifyBarrierReceipt / verifyDeliveryUpgradeReceipt) and the SAME binding predicate
// tools/quality-gate.mjs applies in gateMandatoryStagesPresent.
//
// CONTROL (mechanism in force): the barrier child is actually run (throwaway postgres), it writes a
// genuine HMAC completion receipt, the verifier returns a proof token, and a stage receipt BOUND to
// that token authenticates -> GREEN.
// MUTANTS (each flips exactly the input the control-flow mutant would produce):
//   M1 if(false)/removal  : the child never ran -> its receipt file is ABSENT -> verify ok:false ->
//                           no proof to bind -> the (self-issued) stage receipt cannot authenticate.
//   M2 self-issued no-proof: the parent still called appendReceipt("<stage>") but WITHOUT a proof (the
//                           pre-fix behaviour) -> the receipt is not proof-bound -> rejected.
//   M3 forged proof       : the parent bound a fabricated proof token -> != the verified child proof.
//   M4 gutted child       : the child ran fewer checks (executedNames short) -> verify ok:false.
//   M5 tampered digest    : the child receipt's migration-oracle digest was altered -> verify ok:false.
// The same RED cases are asserted for the delivery-upgrade verifier without a throwaway DB (absent /
// gutted receipts need no live run to prove rejection).
//
// Usage: node tools/delivery-gate-proof-mutation-battery.mjs
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { verifyBarrierReceipt, barrierOracleDigest } from "./delivery-ack-gc-barrier.mjs";
import { verifyDeliveryUpgradeReceipt } from "./delivery-v0030-upgrade.mjs";

const root = resolve(import.meta.dirname, "..");
const results = [];
const record = (name, ok, detail) => { results.push({ name, ok }); process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}\n      ${detail}\n`); };
const eqHex = (a, b) => { const x = Buffer.from(a, "hex"), y = Buffer.from(b, "hex"); return x.length === y.length && timingSafeEqual(x, y); };

// The EXACT binding predicate from tools/quality-gate.mjs gateMandatoryStagesPresent (child-proof branch):
// a stage receipt authenticates iff the child receipt re-verified (childVerdict.ok, has a proof), the
// stage receipt carries that SAME proof, and its HMAC is over "<stage>:<runId>:<proof>" under runSecret.
function stageAuthenticates(entry, { runId, runSecret, childVerdict }) {
  if (!entry || entry.runId !== runId || typeof entry.stage !== "string" || typeof entry.hmac !== "string") return false;
  if (!childVerdict || !childVerdict.ok || typeof childVerdict.proof !== "string" || entry.proof !== childVerdict.proof) return false;
  const expected = createHmac("sha256", runSecret).update(`${entry.stage}:${entry.runId}:${childVerdict.proof}`).digest("hex");
  return eqHex(expected, entry.hmac);
}
// The pre-fix / self-issued stage receipt (no proof, HMAC over "<stage>:<runId>") the false-green used.
const selfIssuedReceipt = (stage, runId, runSecret) => ({ stage, runId, pid: 1, timestamp: "x", hmac: createHmac("sha256", runSecret).update(`${stage}:${runId}`).digest("hex") });
// A correctly child-proof-bound stage receipt (what the fixed full-gate writes).
const boundReceipt = (stage, runId, runSecret, proof) => ({ stage, runId, pid: 1, timestamp: "x", proof, hmac: createHmac("sha256", runSecret).update(`${stage}:${runId}:${proof}`).digest("hex") });

// C3 root of trust — the PRIMARY-OBSERVATION acceptance predicate the fixed full-gate applies in
// runChildProofStage (pinned copy): a child-proof stage is accepted ONLY when the OUTER RUNNER observed
// the child's own `<observeMark> <protocol> <observeNonce> ...` line in the REAL captured stdout of a
// real spawn (carrying THIS run's nonce) AND the receipt independently verifies. The receipt HMAC alone
// is NOT sufficient: the parent shares the run secret, so it can compute a valid receipt WITHOUT running
// the child — but it cannot fabricate the observed nonce line without a real spawn it captured.
function observedAcceptance({ capturedStdout, observeMark, observeNonce, receiptVerdict }) {
  const observed = (capturedStdout ?? "").split(/\r?\n/).some((line) => {
    const parts = line.trim().split(/\s+/);
    return parts[0] === observeMark && parts.includes(observeNonce);
  });
  return observed && !!receiptVerdict && receiptVerdict.ok === true;
}
// Re-derive a child probe's MANDATORY_CHECK_NAMES from its source (the parent knows these), so P1 can
// forge a fully-valid receipt exactly as a malicious/skipping parent would — from static inputs only.
function mandatoryNamesFromSource(relPath) {
  const src = readFileSync(join(root, relPath), "utf8");
  const block = src.match(/const MANDATORY_CHECK_NAMES = \[([\s\S]*?)\n\];/)[1];
  return [...block.matchAll(/^\s*"((?:[^"\\]|\\.)*)"\s*,\s*$/gm)].map((m) => m[1]);
}
// Compute a fully-valid completion-receipt HMAC the way the child would — the parent CAN do this because
// challenge, secret, the on-disk oracle digest and the mandatory names are all static inputs it holds.
function forgeReceipt({ protocol, challenge, secret, oracleDigest, names }) {
  const executedNames = [...names].sort();
  const message = [protocol, challenge, oracleDigest, executedNames.join(""), String(executedNames.length)].join("\n");
  const hmac = createHmac("sha256", secret).update(message).digest("hex");
  return { protocol, challenge, oracleDigest, executedNames, count: executedNames.length, hmac };
}

const work = mkdtempSync(join(tmpdir(), "gate-proof-mut-"));
try {
  const runId = randomUUID();
  const runSecret = randomBytes(32).toString("hex");

  // ---------- run the REAL barrier child once to obtain a genuine CONTROL receipt ----------
  const bReceiptPath = join(work, "barrier-receipt.json");
  const bChallenge = randomBytes(24).toString("hex");
  const bSecret = randomBytes(32).toString("hex");
  const bObserveNonce = randomBytes(24).toString("hex"); // the ROOT-chosen observation nonce
  const bObserveMark = "[ack-gc-barrier-observed]";
  process.stdout.write("[gate-proof-mut] running the real ACK<->GC barrier child (throwaway postgres) to mint a genuine completion receipt...\n");
  const bRun = spawnSync(process.execPath, [join(root, "tools", "delivery-ack-gc-barrier.mjs")], {
    encoding: "utf8",
    env: { ...process.env, DELIVERY_BARRIER_RECEIPT_PATH: bReceiptPath, DELIVERY_BARRIER_RECEIPT_CHALLENGE: bChallenge, DELIVERY_BARRIER_RECEIPT_SECRET: bSecret, DELIVERY_BARRIER_RECEIPT_OBSERVE_NONCE: bObserveNonce },
  });
  if (bRun.status !== 0) throw new Error(`barrier child did not pass (exit ${bRun.status}); cannot mint a control receipt:\n${(bRun.stdout ?? "").slice(-500)}\n${(bRun.stderr ?? "").slice(-300)}`);
  const bCapturedStdout = bRun.stdout ?? ""; // the REAL captured stdout the outer runner observes

  // CONTROL: the child ran -> verify ok + proof; a bound stage receipt authenticates.
  const controlVerdict = verifyBarrierReceipt({ root, receiptPath: bReceiptPath, challenge: bChallenge, secret: bSecret });

  // ========================= C3 PRIMARY-OBSERVATION ANCHOR (Sol's blind spot) =========================
  // CONTROL-OBS: the real captured stdout carries the observation line with THIS run's nonce, and the
  // receipt verifies -> the observation-anchored acceptance ACCEPTS.
  record("CONTROL barrier observation: the real child echoed the root nonce in captured stdout -> accepted",
    observedAcceptance({ capturedStdout: bCapturedStdout, observeMark: bObserveMark, observeNonce: bObserveNonce, receiptVerdict: controlVerdict }),
    `observation line present for nonce ${bObserveNonce.slice(0, 10)}…; receipt ok=${controlVerdict.ok}`);

  // P1 EXACT PARENT-FORGERY (the defect 38cbbfb currently passes green): a parent that KNOWS the
  // challenge, secret, on-disk oracle digest and mandatory names computes a FULLY-VALID receipt WITHOUT
  // running the child. The receipt VERIFIES (ok=true) — proving the HMAC alone is forgeable — yet with NO
  // real spawn the parent has NO captured observation line, so the observation-anchored acceptance
  // REJECTS it. This is the class M1 (absent-file) never covered.
  const forged = forgeReceipt({ protocol: "datapulse-delivery-ack-gc-barrier/1", challenge: bChallenge, secret: bSecret, oracleDigest: barrierOracleDigest(root), names: mandatoryNamesFromSource("tools/delivery-ack-gc-barrier.mjs") });
  const forgedPath = join(work, "barrier-forged.json"); writeFileSync(forgedPath, JSON.stringify(forged));
  const forgedVerdict = verifyBarrierReceipt({ root, receiptPath: forgedPath, challenge: bChallenge, secret: bSecret });
  record("P1 exact parent-forgery barrier: a valid receipt computed WITHOUT a real spawn verifies BUT the primary-observation acceptance REJECTS it (no observed nonce)",
    forgedVerdict.ok === true && observedAcceptance({ capturedStdout: "", observeMark: bObserveMark, observeNonce: bObserveNonce, receiptVerdict: forgedVerdict }) === false,
    `forged receipt HMAC verifies (ok=${forgedVerdict.ok}) — the symmetric secret is shared — but with no captured observation line the outer runner does NOT accept it`);

  // P2 if(false) around the real run: the receipt may still verify (e.g. a stale valid receipt), but the
  // spawn did not happen in THIS run, so there is NO captured observation -> rejected.
  record("P2 if(false) barrier: a valid receipt without a real spawn in THIS run has no captured observation -> rejected",
    observedAcceptance({ capturedStdout: "", observeMark: bObserveMark, observeNonce: bObserveNonce, receiptVerdict: controlVerdict }) === false,
    "even the genuine control receipt does not authenticate the stage when the outer runner captured no observation line for this run");
  const controlEntry = boundReceipt("barrier", runId, runSecret, controlVerdict.proof);
  record("CONTROL barrier: real child receipt verifies and a proof-bound stage receipt authenticates",
    controlVerdict.ok && typeof controlVerdict.proof === "string" && stageAuthenticates(controlEntry, { runId, runSecret, childVerdict: controlVerdict }),
    `verify ok=${controlVerdict.ok}; proof=${(controlVerdict.proof ?? "").slice(0, 12)}…; bound stage receipt authenticated`);

  // M1 if(false)/removal: the child never ran -> receipt ABSENT -> verify fails -> no proof to bind.
  const absentVerdict = verifyBarrierReceipt({ root, receiptPath: join(work, "does-not-exist.json"), challenge: bChallenge, secret: bSecret });
  const m1SelfIssued = selfIssuedReceipt("barrier", runId, runSecret); // the false-green's self-issued receipt
  record("M1 if(false)/removal barrier: child receipt absent -> verify RED and the self-issued stage receipt cannot authenticate",
    !absentVerdict.ok && !stageAuthenticates(m1SelfIssued, { runId, runSecret, childVerdict: absentVerdict }),
    `child verify ok=${absentVerdict.ok} (${absentVerdict.reason}); self-issued stage receipt authenticated=${stageAuthenticates(m1SelfIssued, { runId, runSecret, childVerdict: absentVerdict })}`);

  // M2 self-issued no-proof against the REAL child verdict: even with the child present, a stage
  // receipt lacking the proof binding (the pre-fix appendReceipt("<stage>")) is rejected.
  record("M2 self-issued no-proof barrier: an unbound (no-proof) stage receipt is rejected even when the child DID run",
    !stageAuthenticates(selfIssuedReceipt("barrier", runId, runSecret), { runId, runSecret, childVerdict: controlVerdict }),
    "a stage receipt without the child proof token does not authenticate under the child-proof binding");

  // M3 forged proof: a fabricated proof token != the verified child proof.
  record("M3 forged-proof barrier: a stage receipt bound to a fabricated proof token is rejected",
    !stageAuthenticates(boundReceipt("barrier", runId, runSecret, randomBytes(32).toString("hex")), { runId, runSecret, childVerdict: controlVerdict }),
    "entry.proof != the verified child receipt's proof -> not authenticated");

  // M4 gutted child: the receipt records FEWER than the mandatory checks.
  const good = JSON.parse(readFileSync(bReceiptPath, "utf8"));
  const gutted = { ...good, executedNames: good.executedNames.slice(0, -1), count: good.executedNames.length - 1 };
  const guttedPath = join(work, "gutted.json"); writeFileSync(guttedPath, JSON.stringify(gutted));
  const guttedVerdict = verifyBarrierReceipt({ root, receiptPath: guttedPath, challenge: bChallenge, secret: bSecret });
  record("M4 gutted-child barrier: a receipt with fewer than the mandatory checks fails verification",
    !guttedVerdict.ok, `verify ok=${guttedVerdict.ok} (${guttedVerdict.reason})`);

  // M5 tampered digest: the migration-oracle digest was altered.
  const tampered = { ...good, oracleDigest: "0".repeat(64) };
  const tamperedPath = join(work, "tampered.json"); writeFileSync(tamperedPath, JSON.stringify(tampered));
  const tamperedVerdict = verifyBarrierReceipt({ root, receiptPath: tamperedPath, challenge: bChallenge, secret: bSecret });
  record("M5 tampered-digest barrier: a receipt whose migration-oracle digest was altered fails verification",
    !tamperedVerdict.ok, `verify ok=${tamperedVerdict.ok} (${tamperedVerdict.reason})`);

  // ---------- delivery-upgrade verifier: the same RED cases need no live run ----------
  const duChallenge = randomBytes(24).toString("hex");
  const duSecret = randomBytes(32).toString("hex");
  const duAbsent = verifyDeliveryUpgradeReceipt({ root, receiptPath: join(work, "no-du.json"), challenge: duChallenge, secret: duSecret });
  record("M1 if(false)/removal delivery-upgrade: absent child receipt -> verify RED (no proof to bind)",
    !duAbsent.ok, `verify ok=${duAbsent.ok} (${duAbsent.reason})`);
  // a receipt whose HMAC/checkset cannot possibly match (fabricated) is rejected
  const duForged = join(work, "du-forged.json");
  writeFileSync(duForged, JSON.stringify({ protocol: "datapulse-delivery-upgrade/1", challenge: duChallenge, oracleDigest: "0".repeat(64), executedNames: [], count: 0, hmac: "0".repeat(64) }));
  const duForgedVerdict = verifyDeliveryUpgradeReceipt({ root, receiptPath: duForged, challenge: duChallenge, secret: duSecret });
  record("M4/M5 gutted/forged delivery-upgrade: a hollowed receipt (empty checkset, wrong digest) fails verification",
    !duForgedVerdict.ok, `verify ok=${duForgedVerdict.ok} (${duForgedVerdict.reason})`);

  // P1/P2 delivery-upgrade primary-observation anchor: even a receipt the verifier would accept
  // (ok:true) does NOT authenticate the delivery-upgrade stage without a captured observation line for
  // this run — the same anchor the barrier P1 above proves is forgery-resistant. (The barrier case
  // demonstrates the from-static-inputs forgery concretely; here we assert the delivery-upgrade stage's
  // acceptance carries the identical observation requirement.)
  record("P1/P2 delivery-upgrade: a would-be-valid receipt without a captured observation line is NOT accepted (observation is the anchor, not the forgeable HMAC)",
    observedAcceptance({ capturedStdout: "", observeMark: "[delivery-upgrade-observed]", observeNonce: randomBytes(24).toString("hex"), receiptVerdict: { ok: true, proof: "x" } }) === false
    && observedAcceptance({ capturedStdout: "[delivery-upgrade-observed] datapulse-delivery-upgrade/1 SOME_OTHER_NONCE d", observeMark: "[delivery-upgrade-observed]", observeNonce: randomBytes(24).toString("hex"), receiptVerdict: { ok: true, proof: "x" } }) === false,
    "no captured observation nonce for THIS run -> the delivery-upgrade stage is not accepted regardless of the receipt verdict; a stale/other-run observation nonce also does not authenticate");
} catch (e) {
  process.stdout.write(`\nFATAL: ${e.stack ?? e.message}\n`);
  results.push({ name: "fatal", ok: false });
} finally {
  try { rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
}

const passed = results.filter((r) => r.ok).length;
process.stdout.write(`\n=== GATE CHILD-PROOF MUTATION BATTERY SUMMARY ===\n`);
for (const r of results) process.stdout.write(`${r.ok ? "PASS" : "FAIL"}  ${r.name}\n`);
process.stdout.write(`\n${passed}/${results.length} child-proof binding checks passed (control-flow false-green reproduced and reddened)\n`);
process.exit(passed === results.length && results.length > 0 ? 0 : 1);
