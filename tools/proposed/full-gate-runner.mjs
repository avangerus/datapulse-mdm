// PROPOSED inner runner tools/full-gate-runner.mjs (frozen; requires a manual,
// out-of-band copy by a human: the agent cannot modify its own poka-yoke).
//
// P3-I3-S3a-C4 (external trust root). This file carries ALL of the full-gate
// orchestration logic (the stages, the cross-process lock, the runtime receipts
// and — critically — the OBSERVER of the child-proof stages). It is NOT a
// canonical entrypoint: it is spawned ONLY by the minimal trust-root
// tools/full-gate.mjs, which reads THIS file's exact bytes, verifies them
// against a reviewed sha256 pin baked into the root, and refuses to run unless
// they match. That is the whole point of the split: the code whose behaviour is
// verified (the child-proof observer) can no longer change its own execution and
// its own observation at the same time, because a byte change here is caught by
// the root's independent hash check BEFORE this file is ever executed (the C4
// blocker: a mutated observer that dead-codes runTrackedCapture and fabricates
// the observation/receipt in-process is rejected by the root purely by hash, so
// it never runs its faking logic). Consequences of the split, enforced by
// quality-gate:
//   * this runner NEVER emits the canonical "ALL QUALITY GATES PASSED" token —
//     only the root does, and only after this runner exits 0. This runner prints
//     a distinct, non-canonical completion line and self-accepts NOTHING.
//   * no canonical path (stop-gate, CI, the Bash allowlist) invokes this runner
//     directly; it is a child of the root, spawned via child_process (never a
//     pre-tool-visible Bash command), and is deliberately absent from the Bash
//     exec allowlist.
//   * quality-gate's orchestration-reading gates (mandatory-stage tripwire,
//     numeric-boundary wiring, child-proof observation, per-stage child-proof
//     wiring) read THIS runner, while the entrypoint/hook gates (stop-gate runs
//     tools/full-gate.mjs, HOOK_INTEGRITY commands) stay on the root name.
//
// Changes vs the prior proposed version (audit-5 hardening):
//  1. Stage 4 readiness probe uses TCP (`pg_isready -h 127.0.0.1`): the official
//     postgres image's temporary initdb server answers on the unix socket only.
//  2. SERIALIZE-ONLY lock: the lock file is created with an exclusive open
//     (writeFileSync flag "wx") carrying an owner token. A second run does NOT
//     read or adopt another run's result. It BLOCKS until the lock frees, then
//     loops back and acquires the lock ITSELF, and runs the full gate itself.
//     There is no result file and no adoption path (removed from the prior
//     proposed version, which is exactly the defect audit-5 flags: adopting a
//     foreign PASS means a run that never executed its own stages can exit 0).
//     An empty or partially written lock is never treated as stale. A fully-written
//     stale token is reported fail-closed for manual inspection/removal; automatic
//     delete/reacquire would let two reclaimers remove a fresh lock between their read
//     and exclusive-create attempts.
//  3. SIGINT/SIGTERM are handled: the handler tears down the EXACT resources
//     this run created — recorded in `activeResources` as they are created
//     ({ composeFiles, env, projectName } for a compose stack and/or
//     dbContainerName for a throwaway database container) — and releases the
//     lock before exiting. No wildcard teardown that could hit an unrelated
//     stack: `down` always names this run's -p <project> and -f <files>.
//  4. New stage 5/7: role-aware executable probes (tools/probe-runner.mjs,
//     tools/probe-concurrency.mjs). tools/probes-v14.sql is SECTION-GATED
//     (`-v section=...`) and role-aware (app_runtime / app_worker); confirmed
//     from tools/probe-concurrency.mjs's own source that it — and, per its
//     header, tools/probe-runner.mjs too — is fully self-contained: each
//     stands up its OWN throwaway postgres (startDatabase(), fully migrated),
//     runs its probes, and tears its own container down (stopDatabase()) when
//     invoked directly. This gate therefore just runs both as plain
//     subprocesses and does not manage a database for this stage itself. A
//     non-zero exit from either probe script fails the gate.
//  5. Stage 7/7 runs the 16-step phase-1 E2E (tools/e2e-phase1.mjs).
//
// `docker compose down -v` below removes only THIS run's isolated volumes; it
// runs via spawnSync (not the Claude Bash tool), so the pre-tool rule does not
// apply.
//
// Audit-6 hardening on top of the above:
//  1. The stage-4 readiness probe now forces the FULL TCP form
//     (`pg_isready -h 127.0.0.1 -p 5432 -U postgres -d datapulse`), not just
//     `-h` alone, so a stray socket-only listener cannot satisfy it. NOTE:
//     tools/probe-runner.mjs and tools/probe-concurrency.mjs (active files,
//     out of scope for this bundle) manage their OWN throwaway database and
//     their own readiness probe independently -- this gate does not stand up
//     or probe a database for the probes stage (see stageProbes() below), so
//     this fix only covers stageDatabase()'s own throwaway postgres.
//  2. startThrowawayPostgres() now self-cleans: the container name is known
//     the instant `docker run` returns, and everything after that (the
//     readiness loop / timeout) is wrapped in its own try/catch that issues
//     `docker rm -f` and re-throws on ANY failure, so this function alone
//     never leaks a container -- it does not depend on the caller's finally.
//     stageDatabase()'s own try/finally is kept as a second, redundant layer
//     that also removes the container on a later migration/verify failure
//     (harmless double `docker rm -f`).
//  3. activeResources gains `dbContainerNamePrefixes`: a list of container
//     NAME PREFIXES (not exact names, since this process does not create or
//     know the exact throwaway container name tools/probe-runner.mjs /
//     tools/probe-concurrency.mjs pick internally) that are live during the
//     probes stage. teardownActiveResources() now also does a best-effort
//     `docker ps -a --filter name=<prefix>` sweep + `docker rm -f` for each
//     matching name, so a SIGINT/SIGTERM during the probes stage also tears
//     down whatever throwaway DB the child script had up at that moment (its
//     containers are named `probe-v14-db-*`, confirmed from
//     tools/probe-concurrency.mjs's own startDatabase()). The e2e stage
//     already registered its exact compose project ("datapulse-e2e") in
//     `activeResources.compose` since audit-5; that is unchanged.
//  4. releaseLock() is tightened to a strict allow-list check: it deletes the
//     lock file ONLY when it can read back a token whose uuid equals this
//     process's ownerToken. Previously it also deleted on an unreadable/null
//     token (the "not ours anymore" comment covered the wrong-owner case but
//     fell through to unlink on a parse failure); that could unlink a lock
//     that a legitimate concurrent holder is still mid-write on. Now it is a
//     pure allow-list: no match -> no delete, ever.
//  5. Runtime stage receipts: this run's `runId` is stamped into a receipts
//     file (named by runId, so concurrent runs never collide) each time a
//     mandatory stage (probes, probe-concurrency, e2e) actually completes.
//     After all 7 stages succeed, this process re-invokes
//     tools/quality-gate.mjs with FULL_GATE_RUN_ID=<runId> so its
//     MANDATORY_STAGES gate can verify those receipts -- proof the stages
//     truly executed in THIS run, not merely that their source still calls
//     the right subprocess. The receipts file is removed in the top-level
//     finally regardless of outcome.
//
// Audit-7 hardening on top of the above:
//  1. Compose teardown env (requirement 5a): stageE2E()'s activeResources.compose.env
//     used to be bare `process.env`, but tools/e2e-phase1.mjs generates
//     POSTGRES_PASSWORD / APP_DB_PASSWORD / OIDC_ISSUER_URI / E2E_JWKS_DIR
//     itself, inside its OWN process -- none of which this gate can observe.
//     A signal during that stage's `docker compose ... down` would then fail
//     on the compose files' required (`:?`) interpolations and leave the
//     stack up. stageE2E() now assembles a teardown-only placeholder merge
//     (this process's own env plus a safe placeholder for each variable the
//     compose files require) so `down` can always parse and run, regardless
//     of the child's actual generated secrets (irrelevant to a teardown).
//  2. Run-scoped probe container namespace (requirement 5b): the audit-6
//     `dbContainerNamePrefixes = ["probe-v14-db-"]` swept EVERY host
//     container matching that fixed prefix on signal, including ones
//     belonging to an unrelated concurrent run. stageProbes() now derives a
//     namespace from this run's own `runId` (`probe-<runId>-`) and passes it
//     to both probe children via PROBE_CONTAINER_NAMESPACE;
//     tools/probe-concurrency.mjs's startDatabase() honours that env var
//     (falling back to the old fixed prefix when unset, so a standalone
//     `node tools/probe-concurrency.mjs` or CI run is unaffected) so the
//     sweep is now scoped to exactly this run.
//  3. Tracked, killable probe children (requirement 5c): stageProbes() used
//     the synchronous run()/spawnSync(), which gives no handle to the child
//     while it is running -- a signal during the (longest-running) probes
//     stage left the child orphaned. It now uses runTracked(), an async
//     spawn() whose live ChildProcess is recorded on activeResources.child;
//     the SIGINT/SIGTERM handler kills it before any other teardown step,
//     and the call is still awaited exactly like the spawnSync it replaces.
//  4. HMAC-bound receipts (requirement 5d): a receipt's mere PRESENCE
//     ({stage, runId, pid, timestamp}) was self-attested and forgeable by
//     anything able to write to the OS temp dir. A fresh `runSecret` is now
//     generated at run start; every receipt carries an HMAC-SHA256 over
//     "<stage>:<runId>" keyed by that secret, and the secret itself is passed
//     to tools/quality-gate.mjs ONLY via FULL_GATE_RUN_SECRET, in the single
//     verifyMandatoryStageReceipts() call after all 7 stages succeed --
//     mirroring tools/quality-gate.mjs's HMAC verification of those receipts.
//  5. Lock staleness bounded by time, not just liveness (requirement 5f): a
//     lock whose owner pid is alive but whose `createdAt` predates the
//     ~45-min run-deadline ceiling is now treated as stale and reclaimable --
//     defends against PID reuse, where a dead owner's pid gets recycled to an
//     unrelated, still-running process and `processAlive()` would otherwise
//     report true forever. The owner-token allow-list in releaseLock() is
//     unchanged.
//
// P3-I3-S3a adds one mandatory stage: stageDeliveryUpgrade() runs the delivery
// retention/reclaim populated-upgrade probe (tools/delivery-v0030-upgrade.mjs)
// right after stageUpgrade(), with the identical tracked-spawn / run-scoped
// container-namespace / HMAC-receipt ("delivery-upgrade") pattern. See the
// stage's own comment for what the probe proves.

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { verifyNumericReceipt } from "./numeric-boundary-corpus.mjs";
import { verifyDeliveryUpgradeReceipt } from "./delivery-v0030-upgrade.mjs";
import { verifyBarrierReceipt } from "./delivery-ack-gc-barrier.mjs";
import { verifyAckRecoveryReceipt } from "./delivery-ack-recovery-barrier.mjs";
import { verifyBoundedGcReceipt } from "./delivery-bounded-gc-barrier.mjs";
import { verifyDeliveryV34UpgradeReceipt } from "./delivery-v0034-upgrade.mjs";
import { verifyDeliveryV0040UpgradeReceipt } from "./delivery-v0040-upgrade.mjs";
import { verifyCapacityReceipt } from "./delivery-s3b-capacity.mjs";
import { verifyPresentationS1AcceptanceReceipt } from "./presentation-s1-acceptance.mjs";
import { verifyPresentationS1UpgradeReceipt } from "./presentation-s1-upgrade.mjs";
import { verifyOpsV39UpgradeReceipt } from "./ops-v0039-upgrade.mjs";

const root = resolve(import.meta.dirname, "..");
// P3-I3-S3b/S3c: release mode adds the heavy 100k capacity certification as a MANDATORY stage. A normal
// `node tools/full-gate.mjs` run leaves this false, runs WITHOUT capacity, and is NOT release-certified.
const RELEASE = process.env.FULL_GATE_RELEASE === "1";
const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8"));
const lockFile = join(tmpdir(), "datapulse-full-gate.lock");
const ownerToken = randomUUID();
let holdsLock = false;

// Audit-6, requirement 7: a run id for this full-gate invocation, and the
// receipts file it writes stage-completion proofs to. Named by runId so two
// concurrent runs (waiting on the serialize-only lock, one after another)
// never share or clobber a receipts file.
const runId = randomUUID();
const receiptsFile = join(tmpdir(), `datapulse-full-gate-receipts-${runId}.json`);
// Audit-7, requirement 5d: a per-run secret, generated fresh for every
// invocation and NEVER written to the receipts file itself. Each receipt is
// bound to this run via an HMAC-SHA256, so a receipts file is only proof of
// execution when accompanied by the secret that produced it (passed to
// tools/quality-gate.mjs via FULL_GATE_RUN_SECRET, exactly once, alongside
// FULL_GATE_RUN_ID -- see verifyMandatoryStageReceipts() below). Without the
// secret, mere presence of a {stage, runId, pid, timestamp} entry is
// self-attested and forgeable by anything able to write to the OS temp dir.
const runSecret = randomBytes(32).toString("hex");

// P3-I2-R10 (Sol constraint: a call is not proof of execution). The numeric-fidelity corpus writes an HMAC
// completion receipt only after a genuine full MANDATORY_IDS run; full-gate generates its OWN receipt path,
// challenge and secret here, hands them to the e2e stage (which passes them to the corpus), and — after the
// e2e subprocess exits 0 — independently verifies that receipt with this secret before recording a SEPARATE
// mandatory "numeric-corpus" stage receipt. A stubbed / commented / if(false) corpus call leaves no valid
// receipt, so this verification fails and the gate goes red even though e2e "ran".
const numericReceipt = {
  path: join(tmpdir(), `datapulse-numeric-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
};

// P3-I3-S3a-C1 (same Sol constraint applied to the delivery-upgrade stage): the delivery retention
// upgrade probe writes an HMAC completion receipt only after a genuine full mandatory-check run,
// bound to the migration-oracle digest. full-gate generates its OWN receipt path/challenge/secret
// here, hands them to the delivery-upgrade child via env, and — after the child exits 0 —
// independently verifies that receipt with this secret BEFORE recording the mandatory
// "delivery-upgrade" stage receipt. A stubbed / commented / if(false) child call, a gutted probe
// (fewer checks), or a self-consistent migration tamper leaves no valid receipt, so this
// verification fails and the gate goes red even though the child "ran".
// P3-I3-S3a-C3 (root of trust): the HMAC receipt is NOT the anchor — the parent generates the secret,
// so it could compute the same receipt WITHOUT spawning the child (symmetric-MAC self-attestation). The
// anchor is this runner's PRIMARY OBSERVATION of the real spawn: a fresh `observeNonce` chosen HERE is
// handed to the child, and the child echoes it into its REAL stdout ONLY after every mandatory check
// passes on a real throwaway database. This runner CAPTURES that real stdout (runTrackedCapture) and
// requires the observation line with THIS nonce before recording the stage — a receipt computed without
// a real spawn has no such observed line. The receipt HMAC remains a redundant integrity re-check.
const deliveryUpgradeReceipt = {
  path: join(tmpdir(), `datapulse-delivery-upgrade-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[delivery-upgrade-observed]",
};

// P3-I3-S3a-C2: the deterministic ACK<->GC barrier is a MANDATORY stage with the SAME child-produced
// HMAC receipt discipline as delivery-upgrade, hardened by the C3 primary-observation anchor above.
const barrierReceipt = {
  path: join(tmpdir(), `datapulse-delivery-barrier-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[ack-gc-barrier-observed]",
};

// P3-I3-S3a-C3: the deterministic concurrent ACK-recovery barrier (defect family A) is a MANDATORY
// child-proof stage with the same primary-observation anchor.
const ackRecoveryReceipt = {
  path: join(tmpdir(), `datapulse-delivery-ack-recovery-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[ack-recovery-observed]",
};

// P3-I3-S3c: the bounded-GC populated-upgrade oracle (tools/delivery-v0034-upgrade.mjs; clean
// V0001..V0035 install + populated V0033 -> V0034 -> V0035 upgrade with orphan repair) is a MANDATORY
// STANDARD child-proof stage — the exact delivery-v0030-upgrade precedent applied to the S3c migrations.
const deliveryV34UpgradeReceipt = {
  path: join(tmpdir(), `datapulse-delivery-v0034-upgrade-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[delivery-v0034-upgrade-observed]",
};

// P2-I5-C1: the bounded retry/quarantine/redrive populated-upgrade oracle is a
// mandatory standard child-proof stage. Its receipt proves the exact live
// checks; its observed nonce makes a real child spawn the primary anchor.
const deliveryV40UpgradeReceipt = {
  path: join(tmpdir(), `datapulse-delivery-v0040-upgrade-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[delivery-v0040-upgrade-observed]",
};

// P3-I3-S3c: the deterministic bounded-GC serialization barrier (tools/delivery-bounded-gc-barrier.mjs) is
// a MANDATORY STANDARD child-proof stage with the same primary-observation anchor as the other barriers.
const boundedGcBarrierReceipt = {
  path: join(tmpdir(), `datapulse-delivery-bounded-gc-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[bounded-gc-barrier-observed]",
};

// P3-I3-S3b/S3c: the 100k capacity certification (tools/delivery-s3b-capacity.mjs) is a MANDATORY
// child-proof stage ONLY in release mode (RELEASE). Same primary-observation discipline.
const capacityReceipt = {
  path: join(tmpdir(), `datapulse-delivery-s3b-capacity-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[s3b-capacity-observed]",
};

// P2-I4 (owner residual): the P2-I3-CLOSEOUT presentation live-acceptance probe
// (tools/presentation-s1-acceptance.mjs; V0037 domainLabel invariant + V0038 restored
// validations, live on a full-chain throwaway database) is promoted to a MANDATORY STANDARD
// child-proof stage with the same primary-observation anchor as the delivery probes.
const presentationAcceptanceReceipt = {
  path: join(tmpdir(), `datapulse-presentation-s1-acceptance-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[presentation-s1-acceptance-observed]",
};

// P2-I4 (owner residual): the populated V0037 -> V0038 upgrade oracle
// (tools/presentation-s1-upgrade.mjs) — same promotion, same discipline.
const presentationUpgradeReceipt = {
  path: join(tmpdir(), `datapulse-presentation-s1-upgrade-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[presentation-s1-upgrade-observed]",
};

// P2-I4 outcome A: the V0039 observability-functions oracle (tools/ops-v0039-upgrade.mjs;
// clean V0001..V0039 least-privilege surface + populated V0038 -> V0039 upgrade with exact
// seeded-truth backlog/delivery aggregates) is a MANDATORY STANDARD child-proof stage.
const opsV39UpgradeReceipt = {
  path: join(tmpdir(), `datapulse-ops-v0039-upgrade-receipt-${runId}.json`),
  challenge: randomBytes(24).toString("hex"),
  secret: randomBytes(32).toString("hex"),
  observeNonce: randomBytes(24).toString("hex"),
  observeMark: "[ops-v0039-upgrade-observed]",
};

// A stage receipt may be CAUSALLY BOUND to a specific successfully-verified child proof: when a `proof`
// token is supplied, the receipt carries it and its HMAC is over "<stage>:<runId>:<proof>". A parent
// that skips the child (if(false) / stub / early return / commented call) cannot obtain a valid proof
// token — the child receipt verifier returns none — so it cannot forge a bound stage receipt, and
// quality-gate (which independently re-verifies the child receipt to re-derive the expected proof)
// reddens. Non-child stages pass no proof and keep the plain "<stage>:<runId>" binding.
function appendReceipt(stage, proof) {
  let receipts = [];
  try {
    receipts = JSON.parse(readFileSync(receiptsFile, "utf8"));
    if (!Array.isArray(receipts)) receipts = [];
  } catch {
    receipts = [];
  }
  const message = proof ? `${stage}:${runId}:${proof}` : `${stage}:${runId}`;
  const hmac = createHmac("sha256", runSecret).update(message).digest("hex");
  const entry = { stage, runId, pid: process.pid, timestamp: new Date().toISOString(), hmac };
  if (proof) entry.proof = proof;
  receipts.push(entry);
  writeFileSync(receiptsFile, JSON.stringify(receipts));
  log("receipt", `stage "${stage}" completed -- ${proof ? "child-proof-bound " : ""}HMAC receipt recorded for run ${runId}`);
}

// Exact-resource tracking for signal-safe teardown (audit-5, requirement 2;
// extended by audit-6, requirement 3). Stages run strictly serially, so at
// most one compose stack, one throwaway DB container the gate itself created,
// and one set of "unknown-name" prefixes belonging to a child script are ever
// "live" at a time; this object is the single source of truth for what a
// SIGINT/SIGTERM handler must tear down.
const activeResources = {
  compose: null, // { projectName: string, composeFiles: string[], env: object } | null
  dbContainerName: null, // string | null
  dbContainerNamePrefixes: [], // string[] -- best-effort name-prefix sweep for child-owned containers
  child: null, // ChildProcess | null -- currently-running tracked probe-stage subprocess (audit-7, requirement 5c)
};

function log(stage, message) {
  process.stdout.write(`\n[full-gate] ${stage}: ${message}\n`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: root, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
  }
}

function capture(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", cwd: root, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}: ${result.stderr}`);
  }
  return result.stdout;
}

// Audit-7, requirement 5c: a TRACKED async spawn, used in place of the
// synchronous run()/spawnSync() ONLY for the probes-stage children
// (tools/probe-runner.mjs, tools/probe-concurrency.mjs). Those two children
// are, by a wide margin, the longest-running and most interruption-prone part
// of this gate (each stands up its own throwaway postgres and drives many
// live SQL scenarios), so they are the ones a SIGINT/SIGTERM is most likely
// to land on mid-flight. spawnSync gives no way to observe or kill the child
// while it is still running (the call does not return until the child has
// already exited), so a signal received during it left an orphaned child.
// runTracked() instead uses async spawn() and records the live ChildProcess
// on activeResources.child; the signal handler below kills it before tearing
// down anything else. The promise still only resolves after the child has
// actually exited, so callers remain "awaited" exactly like a spawnSync call.
function runTracked(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: "inherit", cwd: root, ...options });
    activeResources.child = child;
    child.on("error", (error) => {
      activeResources.child = null;
      reject(error);
    });
    child.on("exit", (code, signal) => {
      activeResources.child = null;
      if (signal) {
        reject(new Error(`${command} ${args.join(" ")} was terminated by signal ${signal}`));
      } else if (code !== 0) {
        reject(new Error(`${command} ${args.join(" ")} exited with ${code}`));
      } else {
        resolvePromise();
      }
    });
  });
}

// P3-I3-S3a-C3: a tracked spawn that ALSO CAPTURES the child's real stdout (while still echoing it to
// this runner's stdout so a live run is still visible). Used ONLY for the child-proof stages, whose
// acceptance is anchored on this runner OBSERVING a root-chosen nonce in the child's REAL output — a
// forgeable HMAC receipt alone is not proof, because the parent shares its secret. Resolves with the
// captured stdout on exit 0; rejects on a non-zero exit or a signal, exactly like runTracked.
function runTrackedCapture(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ["inherit", "pipe", "inherit"], cwd: root, ...options });
    activeResources.child = child;
    let captured = "";
    child.stdout.on("data", (chunk) => { captured += chunk.toString(); process.stdout.write(chunk); });
    child.on("error", (error) => { activeResources.child = null; reject(error); });
    child.on("exit", (code, signal) => {
      activeResources.child = null;
      if (signal) reject(new Error(`${command} ${args.join(" ")} was terminated by signal ${signal}`));
      else if (code !== 0) reject(new Error(`${command} ${args.join(" ")} exited with ${code}`));
      else resolvePromise(captured);
    });
  });
}

// P3-I3-S3a-C3 root-of-trust acceptance for a child-proof stage. This runner DIRECTLY spawns the
// sha-pinned child (its bytes are pinned in quality-gate + frozen by pre-tool), CAPTURES its real
// stdout, and requires the PRIMARY-OBSERVATION line — the child's own `<observeMark> <protocol>
// <observeNonce> <resultsDigest>` echoed ONLY after all real checks passed, carrying THIS run's fresh
// nonce. Only then does it independently re-verify the child receipt (redundant integrity) and record
// the stage receipt BOUND to the verified proof. A parent that skips the real spawn (if(false) / stub /
// removed call / a receipt forged from known inputs) cannot produce the observed nonce line, so the
// stage is not accepted no matter what receipt file exists. Returns { proof }.
async function runChildProofStage(stage, probeRelPath, receipt, verify, env) {
  const captured = await runTrackedCapture(process.execPath, [join(root, probeRelPath)], { env });
  const observed = captured.split(/\r?\n/).some((line) => {
    const parts = line.trim().split(/\s+/);
    return parts[0] === receipt.observeMark && parts.includes(receipt.observeNonce);
  });
  if (!observed) {
    throw new Error(`${stage}: no primary-observation line "${receipt.observeMark} ... ${receipt.observeNonce}" in the child's real stdout — the child was not observed to run to completion in THIS run (a computed receipt without a real spawn cannot produce it)`);
  }
  const verdict = verify({ root, receiptPath: receipt.path, challenge: receipt.challenge, secret: receipt.secret });
  if (!verdict.ok) throw new Error(`${stage} completion receipt did not verify: ${verdict.reason}`);
  appendReceipt(stage, verdict.proof);
  return verdict;
}

function childProofEnv(receipt, envPrefix, extra = {}) {
  return {
    ...process.env,
    [`${envPrefix}_RECEIPT_PATH`]: receipt.path,
    [`${envPrefix}_RECEIPT_CHALLENGE`]: receipt.challenge,
    [`${envPrefix}_RECEIPT_SECRET`]: receipt.secret,
    [`${envPrefix}_RECEIPT_OBSERVE_NONCE`]: receipt.observeNonce,
    ...extra,
  };
}

function sleep(milliseconds) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds);
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readToken(path) {
  try {
    const text = readFileSync(path, "utf8");
    if (!text.trim()) return null; // empty / mid-write: NOT stale
    const token = JSON.parse(text);
    if (typeof token.pid === "number" && typeof token.uuid === "string") return token;
    return null; // partially written: NOT stale
  } catch {
    return null;
  }
}

// The same ~45-min ceiling the overall acquireOrWait() deadline uses. A
// legitimate full-gate run always completes, crashes, or is signalled well
// within this window (it is the run's own timeout budget), so a lock older
// than this can never still belong to the run that created it.
const LOCK_MAX_AGE_MS = 45 * 60_000;

// Audit-7, requirement 5f: bound lock staleness by TIME, not just liveness.
// The prior version reclaimed a lock only when its owner pid was dead --
// which is unsafe under PID reuse: if the OS recycles the original owner's
// pid to an unrelated, still-running process, `processAlive(token.pid)`
// reports true forever and the lock can never be reclaimed. A lock whose
// `createdAt` is older than the run deadline cannot possibly still be a live
// full-gate run (every run either finishes or is bounded by that same
// ceiling), so it is reported as stale and requires manual inspection/removal;
// it is never auto-deleted regardless of whether its recorded pid currently
// happens to be alive.
function isLockStale(token) {
  if (!processAlive(token.pid)) return true;
  if (typeof token.createdAt !== "number" || Date.now() - token.createdAt > LOCK_MAX_AGE_MS) return true;
  return false;
}

// Acquire the lock, blocking (never adopting a foreign result) until it does.
// Serialize-only: a waiter never reads another run's PASS/FAIL. It waits for
// the lock to free, then loops back to the top and tries to create the lock
// file itself. This function only returns once THIS process holds the lock;
// on timeout it throws.
function acquireOrWait() {
  const overallDeadline = Date.now() + LOCK_MAX_AGE_MS;
  while (Date.now() < overallDeadline) {
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, uuid: ownerToken, createdAt: Date.now() }), { flag: "wx" });
      holdsLock = true;
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const token = readToken(lockFile);
    if (token === null) {
      // Empty or partially written lock — a concurrent creator; wait, never reclaim.
      sleep(1000);
      continue;
    }
    if (isLockStale(token)) throw new Error(`stale full-gate lock at ${lockFile}; inspect the owner and remove it manually before retrying`);
    // A live, fresh run owns the lock. Wait for it to release, then
    // re-attempt acquisition ourselves. We NEVER read a result file and NEVER
    // adopt the other run's PASS/FAIL — this run always executes the full
    // gate itself once (and only once) it holds the lock.
    const waitingOn = token.uuid;
    while (Date.now() < overallDeadline) {
      sleep(3000);
      const current = readToken(lockFile);
      if (current === null || current.uuid !== waitingOn) break; // released; go re-acquire
      if (isLockStale(current)) throw new Error(`stale full-gate lock at ${lockFile}; inspect the owner and remove it manually before retrying`);
    }
  }
  throw new Error(`timed out waiting for the full-gate lock (${lockFile}); if a run crashed, remove it manually`);
}

// Audit-6, requirement 4: a strict allow-list check, not a deny-list. The lock
// file is deleted ONLY when it can be read back AND its uuid equals this
// process's ownerToken. An unreadable/null/partially-written token, or a
// token whose uuid does not match, both result in NO delete -- never an
// unconditional unlink. `holdsLock` is still cleared either way so this
// process stops treating itself as the owner.
function releaseLock() {
  if (!holdsLock) return;
  const token = readToken(lockFile);
  if (token && token.uuid === ownerToken) {
    try { rmSync(lockFile, { force: true }); } catch { /* best effort */ }
  }
  holdsLock = false;
}

// Tear down EXACTLY the resources this run created — no wildcards. Reads from
// `activeResources`, which stage functions update as they create/release
// resources, so a signal mid-stage sees precisely what's live right now.
function teardownActiveResources() {
  const { compose, dbContainerName, dbContainerNamePrefixes } = activeResources;
  if (compose) {
    spawnSync(
      "docker",
      ["compose", "-p", compose.projectName, ...compose.composeFiles, "down", "-v", "--remove-orphans"],
      { stdio: "ignore", cwd: root, env: compose.env },
    );
    activeResources.compose = null;
  }
  if (dbContainerName) {
    spawnSync("docker", ["rm", "-f", dbContainerName], { stdio: "ignore" });
    activeResources.dbContainerName = null;
  }
  // Audit-6, requirement 3: best-effort sweep for containers a child stage
  // (tools/probe-runner.mjs / tools/probe-concurrency.mjs) created under its
  // own name that this process never learns exactly -- only the prefix it is
  // documented to use. `docker ps -a --filter name=<prefix>` lists every
  // container whose name CONTAINS the prefix; each is force-removed. This is
  // deliberately best-effort: if docker itself is unreachable during teardown
  // this must not throw out of a signal handler.
  for (const prefix of dbContainerNamePrefixes ?? []) {
    const list = spawnSync("docker", ["ps", "-a", "--filter", `name=${prefix}`, "--format", "{{.Names}}"], { encoding: "utf8" });
    const names = (list.stdout ?? "").split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
    for (const name of names) {
      spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    }
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    process.stderr.write(`\n[full-gate] ${signal} received — tearing down this run's exact resources and releasing the lock\n`);
    // Audit-7, requirement 5c: kill the tracked probes-stage child (if any)
    // BEFORE the rest of teardown, so a signal landing mid-probe never leaves
    // an orphaned node/docker process behind.
    if (activeResources.child) {
      try { activeResources.child.kill(signal); } catch { /* best effort */ }
      activeResources.child = null;
    }
    teardownActiveResources();
    releaseLock();
    process.exit(130);
  });
}
process.on("exit", () => {
  if (holdsLock) releaseLock();
});

function stagePolicy() {
  log("1/7 policy", "running tools/quality-gate.mjs");
  run(process.execPath, [join(root, "tools", "quality-gate.mjs")]);
}

function stageBackend() {
  log("2/7 backend", "gradle build with tests in docker");
  run("docker", [
    "run", "--rm",
    "-v", `${root}:/workspace`,
    "-v", "datapulse-gradle-cache:/home/gradle/.gradle",
    "-w", "/workspace",
    `gradle:${versions.gradle}-jdk25-alpine`,
    "gradle", "--no-daemon", "build",
  ]);
}

function stageFrontend() {
  log("3/7 frontend", "npm ci + audit + typecheck + build in docker");
  run("docker", [
    "run", "--rm",
    "-v", `${join(root, "frontend")}:/workspace`,
    "-w", "/workspace",
    `node:${versions.node}-alpine${versions.alpine}`,
    "sh", "-lc",
    "export npm_config_registry=https://registry.npmjs.org npm_config_fetch_retries=5 npm_config_fetch_retry_factor=2 npm_config_fetch_retry_mintimeout=1000 npm_config_fetch_retry_maxtimeout=60000; npm ci --ignore-scripts || exit 1; audit_ok=0; for _ in 1 2 3 4 5; do if npm audit --audit-level=high; then audit_ok=1; break; fi; sleep 5; done; if [ \"$audit_ok\" != \"1\" ]; then exit 1; fi; npm run gate",
  ]);
}

function applyMigrations(container) {
  const migrations = readdirSync(join(root, "database", "migrations"))
    .filter((name) => /^V\d{4}__.+\.sql$/.test(name))
    .sort();
  for (const migration of migrations) {
    run("docker", ["cp", join(root, "database", "migrations", migration), `${container}:/tmp/apply.sql`]);
    run("docker", ["exec", container, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/apply.sql"]);
    process.stdout.write(`[full-gate] applied ${migration}\n`);
  }
}

// Audit-6, requirement 1 + 2: the readiness probe forces the FULL TCP form
// (`-h 127.0.0.1 -p 5432`), and (requirement 2) this function self-cleans:
// the container name is fixed the instant `docker run` returns, and
// everything after that is wrapped in its own try/catch that force-removes
// the container and re-throws on ANY failure (readiness timeout, or any
// other exception raised while waiting). This function alone never leaks a
// container; it does not rely on stageDatabase()'s finally to clean up.
function startThrowawayPostgres(container) {
  run("docker", [
    "run", "-d", "--name", container,
    "-e", "POSTGRES_PASSWORD=fullgate",
    "-e", "POSTGRES_DB=datapulse",
    `postgres:${versions.postgres}-alpine${versions.alpine}`,
  ]);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = spawnSync("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", "postgres", "-d", "datapulse"], { encoding: "utf8" });
      if (probe.status === 0) { ready = true; break; }
      sleep(1000);
    }
    if (!ready) throw new Error(`throwaway postgres ${container} did not become ready in 60s`);
  } catch (error) {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    throw error;
  }
}

function stageDatabase() {
  log("4/7 database", "clean postgres: apply all migrations + verify invariants");
  const container = `fullgate-db-${randomUUID().slice(0, 8)}`;
  activeResources.dbContainerName = container;
  try {
    startThrowawayPostgres(container);
    applyMigrations(container);
    run("docker", ["cp", join(root, "database", "verify-invariants.sql"), `${container}:/tmp/verify.sql`]);
    run("docker", ["exec", container, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-f", "/tmp/verify.sql"]);
  } finally {
    // Redundant with startThrowawayPostgres()'s own catch (requirement 2) for
    // the readiness-timeout case, but this is the layer that also covers a
    // later migration/verify failure. A second `docker rm -f` on an
    // already-removed container is a harmless no-op.
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    activeResources.dbContainerName = null;
  }
}

async function stageProbes() {
  log("5/7 probes", "role-aware executable probes (tools/probe-runner.mjs, tools/probe-concurrency.mjs), each managing its own throwaway DB");
  // Ground truth from tools/probe-concurrency.mjs's own source (read while
  // building this stage): it exports startDatabase()/stopDatabase() — a
  // throwaway postgres container is created, fully migrated and torn down
  // INSIDE that module — and its own `main()` (run when invoked directly via
  // `node tools/probe-concurrency.mjs`) calls startDatabase()/stopDatabase()
  // itself around the standalone lock_cluster deadlock-free demonstration.
  // Its header states these primitives are "consumed by tools/probe-runner.mjs"
  // for the section-gated, role-aware probes-v14.sql probes, so probe-runner.mjs
  // is expected to follow the same self-contained pattern: stand up its own
  // throwaway DB, apply migrations, run each probes-v14.sql section under the
  // role it requires, tear its DB down, and exit non-zero on any probe failure.
  // This gate does NOT stand up or hand over a database of its own for this
  // stage — unlike stageDatabase()/stageComposeSmoke(), there is no exact
  // container name to record.
  //
  // Audit-7, requirement 5b: the fixed `probe-v14-db-` prefix used below by
  // audit-6 was NOT scoped to this run — teardownActiveResources()'s sweep
  // (`docker ps -a --filter name=<prefix>` + `docker rm -f`) would force-
  // remove ANY host container matching that prefix, including ones belonging
  // to a totally unrelated concurrent run or developer session. Instead,
  // generate a per-run container namespace from this run's own `runId` and
  // pass it to both probe children via PROBE_CONTAINER_NAMESPACE;
  // tools/probe-concurrency.mjs's startDatabase() (the sole place either
  // child names its throwaway container) honours that env var and falls back
  // to the old fixed prefix when it is absent, so a standalone
  // `node tools/probe-concurrency.mjs` or CI invocation is unaffected. The
  // sweep in teardownActiveResources() below now only ever matches THIS run's
  // containers.
  const probeNamespace = `probe-${runId}-`;
  const probeEnv = { ...process.env, PROBE_CONTAINER_NAMESPACE: probeNamespace };
  activeResources.dbContainerNamePrefixes = [probeNamespace];
  try {
    // Audit-7, requirement 5c: runTracked (async spawn, tracked on
    // activeResources.child) replaces the synchronous run()/spawnSync() used
    // here previously, so a SIGINT/SIGTERM landing mid-probe can actually
    // kill the live child instead of leaving it orphaned. Still awaited here,
    // exactly like the spawnSync call it replaces.
    await runTracked(process.execPath, [join(root, "tools", "probe-runner.mjs")], { env: probeEnv });
    // Audit-6, requirement 7: a runtime receipt proves this stage actually
    // completed in THIS run, not merely that full-gate.mjs's source still
    // calls it.
    appendReceipt("probes");
    await runTracked(process.execPath, [join(root, "tools", "probe-concurrency.mjs")], { env: probeEnv });
    appendReceipt("probe-concurrency");
  } finally {
    activeResources.dbContainerNamePrefixes = [];
  }
}

// Audit-8, requirement 3: the migration-UPGRADE probe (tools/upgrade-probe.mjs)
// -- a FROZEN ORACLE that proves a POPULATED V0015 database upgrades to
// V0016+V0017 safely (quarantine + author-set backfill on real legacy rows,
// not an empty-schema apply). It manages its own throwaway container exactly
// like tools/probe-runner.mjs / tools/probe-concurrency.mjs, so this stage
// follows the identical pattern used by stageProbes() just above: runTracked()
// runs tools/upgrade-probe.mjs as a tracked async spawn() (killable on
// SIGINT/SIGTERM, not the synchronous spawnSync()), under a run-scoped
// PROBE_CONTAINER_NAMESPACE so a signal-driven teardown sweep only ever
// touches THIS run's containers, and appends an HMAC-bound receipt on
// completion.
async function stageUpgrade() {
  log("5b/7 upgrade", "migration-upgrade-safety probe (tools/upgrade-probe.mjs): a populated V0015 database upgrades through V0016+V0017");
  const upgradeNamespace = `upgrade-${runId}-`;
  const upgradeEnv = { ...process.env, PROBE_CONTAINER_NAMESPACE: upgradeNamespace };
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, upgradeNamespace];
  try {
    await runTracked(process.execPath, [join(root, "tools", "upgrade-probe.mjs")], { env: upgradeEnv });
    appendReceipt("upgrade");
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== upgradeNamespace);
  }
}

// P3-I3-S3a: the delivery retention/reclaim migration-upgrade probe. A second
// populated-upgrade FROZEN ORACLE in the exact stageUpgrade() mould: it proves
// (phase 1) a CLEAN V0001..V0030 install exposes the retention surface with
// least privilege (reclaim janitor executable by app_worker ONLY), and
// (phase 2) a POPULATED V0029 database upgrades through V0030 — the pinned
// retention-guarantee backfill lands on every legacy READY snapshot with all
// other columns byte-identical, an end-to-end reclaim leaves an explainable
// RECLAIMED metadata tombstone (payload deleted, audit+outbox evidence,
// protected newer generations intact), and the child-delete guard survives.
// Keycloak-independent (throwaway postgres only), so the stage is
// CI-compatible. It runs tools/delivery-v0030-upgrade.mjs as a tracked async
// spawn() under a run-scoped PROBE_CONTAINER_NAMESPACE (the probe honours the
// same prefix contract as tools/upgrade-probe.mjs) and appends an HMAC-bound
// "delivery-upgrade" receipt on completion.
async function stageDeliveryUpgrade() {
  log("5c/7 delivery-upgrade", "delivery retention upgrade probe (tools/delivery-v0030-upgrade.mjs): clean V0001..V0031 install + populated V0029->V0030 and V0030->V0031 upgrades");
  const deliveryUpgradeNamespace = `delivery-upgrade-${runId}-`;
  const { path: duPath, challenge: duChallenge, secret: duSecret } = deliveryUpgradeReceipt;
  const deliveryUpgradeEnv = {
    ...process.env,
    PROBE_CONTAINER_NAMESPACE: deliveryUpgradeNamespace,
    DELIVERY_UPGRADE_RECEIPT_PATH: duPath,
    DELIVERY_UPGRADE_RECEIPT_CHALLENGE: duChallenge,
    DELIVERY_UPGRADE_RECEIPT_SECRET: duSecret,
  };
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, deliveryUpgradeNamespace];
  try {
    // C3 root of trust: acceptance is this runner's PRIMARY OBSERVATION of the real spawn — it captures
    // the child's real stdout and requires the observation line carrying THIS run's nonce BEFORE it
    // re-verifies the receipt and records the stage (see runChildProofStage). A stubbed/commented/gutted
    // child or a receipt forged from known inputs without a real spawn cannot produce the observed nonce.
    await runChildProofStage("delivery-upgrade", "tools/delivery-v0030-upgrade.mjs", deliveryUpgradeReceipt, verifyDeliveryUpgradeReceipt, childProofEnv(deliveryUpgradeReceipt, "DELIVERY_UPGRADE", { PROBE_CONTAINER_NAMESPACE: deliveryUpgradeNamespace }));
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== deliveryUpgradeNamespace);
  }
}

// P3-I3-S3a-C2: the deterministic ACK<->GC serialization barrier (tools/delivery-ack-gc-barrier.mjs)
// — a MANDATORY stage that proves ack and retention-GC serialize on the SAME advisory lock with no
// 40P01, ack-wins/GC-wins convergence and tombstone-ack idempotency, against a throwaway postgres. Run
// exactly like stageDeliveryUpgrade: runTracked() runs it as a tracked async spawn() under a run-scoped
// container namespace,
// handed THIS run's receipt path/challenge/secret so the CHILD produces the HMAC completion receipt,
// independently verified BEFORE the "barrier" stage receipt is recorded, and that stage receipt is
// BOUND to the child proof. A stubbed / commented / if(false) / fewer-checks barrier leaves no valid
// child receipt, so verification throws and the gate reddens.
async function stageBarrier() {
  log("5d/7 barrier", "deterministic ACK<->GC serialization barrier (tools/delivery-ack-gc-barrier.mjs)");
  const barrierNamespace = `delivery-ack-gc-barrier-${runId}-`;
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, barrierNamespace];
  try {
    await runChildProofStage("barrier", "tools/delivery-ack-gc-barrier.mjs", barrierReceipt, verifyBarrierReceipt, childProofEnv(barrierReceipt, "DELIVERY_BARRIER", { PROBE_CONTAINER_NAMESPACE: barrierNamespace }));
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== barrierNamespace);
  }
}

// P3-I3-S3a-C3: the deterministic two-process ACK-recovery barrier (tools/delivery-ack-recovery-barrier.mjs)
// — a MANDATORY child-proof stage proving the reference consumer's durable pending-ack concurrency
// (only one install wins on the meta lock, the second cannot overwrite, insert-only pending,
// compare-and-delete clear, durable same-key recovery across processes). Same primary-observation
// acceptance as the other child-proof stages.
async function stageAckRecovery() {
  log("5e/7 ack-recovery", "deterministic concurrent ACK-recovery barrier (tools/delivery-ack-recovery-barrier.mjs)");
  const ackRecoveryNamespace = `delivery-ack-recovery-barrier-${runId}-`;
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, ackRecoveryNamespace];
  try {
    await runChildProofStage("ack-recovery", "tools/delivery-ack-recovery-barrier.mjs", ackRecoveryReceipt, verifyAckRecoveryReceipt, childProofEnv(ackRecoveryReceipt, "DELIVERY_ACK_RECOVERY", { PROBE_CONTAINER_NAMESPACE: ackRecoveryNamespace }));
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== ackRecoveryNamespace);
  }
}

// P3-I3-S3c: the bounded-GC populated-upgrade oracle — a MANDATORY STANDARD child-proof stage in the
// exact stageDeliveryUpgrade() mould: clean V0001..V0035 least-privilege surface + populated
// V0033 -> V0034 -> V0035 upgrade (byte-identity, V0035 orphan repair, tombstone/cleanup end-to-end).
async function stageDeliveryV34Upgrade() {
  log("5c2/7 delivery-v0034-upgrade", "bounded-GC upgrade probe (tools/delivery-v0034-upgrade.mjs): clean V0001..V0035 install + populated V0033->V0034->V0035 upgrade");
  const v34Namespace = `delivery-v0034-upgrade-${runId}-`;
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, v34Namespace];
  try {
    await runChildProofStage("delivery-v0034-upgrade", "tools/delivery-v0034-upgrade.mjs", deliveryV34UpgradeReceipt, verifyDeliveryV34UpgradeReceipt, childProofEnv(deliveryV34UpgradeReceipt, "DELIVERY_V34_UPGRADE", { PROBE_CONTAINER_NAMESPACE: v34Namespace }));
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== v34Namespace);
  }
}

// P2-I5-C1: V0039 -> V0040 proves the bounded pipeline retry, quarantine and
// redrive contract on populated data. Use the same observed child-proof path as
// the other frozen upgrade oracles; a child exit code or a parent-made receipt
// is not sufficient to record this mandatory stage.
async function stageDeliveryV40Upgrade() {
  log("5i2/7 delivery-v0040-upgrade", "bounded pipeline retry/quarantine/redrive upgrade probe (tools/delivery-v0040-upgrade.mjs): clean V0001..V0042 install + populated V0039->V0042");
  const v40Namespace = `delivery-v0040-upgrade-${runId}-`;
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, v40Namespace];
  try {
    await runChildProofStage("delivery-v0040-upgrade", "tools/delivery-v0040-upgrade.mjs", deliveryV40UpgradeReceipt, verifyDeliveryV0040UpgradeReceipt, childProofEnv(deliveryV40UpgradeReceipt, "DELIVERY_V40_UPGRADE", { PROBE_CONTAINER_NAMESPACE: v40Namespace }));
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== v40Namespace);
  }
}

// P3-I3-S3c: the deterministic bounded-GC serialization barrier — a MANDATORY STANDARD child-proof stage
// proving the split retention GC (reclaim_one tombstone under a units-of-ms SNAP hold + advisory-lock-free
// chunked cleanup) serialises correctly (G1-G8) against a throwaway postgres. Same observed child-proof
// pattern as stageBarrier / stageAckRecovery.
async function stageBoundedGcBarrier() {
  log("5f/7 bounded-gc-barrier", "deterministic bounded-GC serialization barrier (tools/delivery-bounded-gc-barrier.mjs)");
  const boundedGcNamespace = `delivery-bounded-gc-barrier-${runId}-`;
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, boundedGcNamespace];
  try {
    await runChildProofStage("bounded-gc-barrier", "tools/delivery-bounded-gc-barrier.mjs", boundedGcBarrierReceipt, verifyBoundedGcReceipt, childProofEnv(boundedGcBarrierReceipt, "DELIVERY_BOUNDED_GC", { PROBE_CONTAINER_NAMESPACE: boundedGcNamespace }));
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== boundedGcNamespace);
  }
}

// P2-I4 (owner residual): the presentation live-acceptance probe — a MANDATORY STANDARD
// child-proof stage in the exact stageDeliveryV34Upgrade() mould. It proves, on a full-chain
// throwaway database: the V0037 domainLabel publication invariant (conflict 23514 with zero
// side effect, TOCTOU-free under real concurrency, cross-tenant isolation), the declared-
// attribute search allowlist, the V0038 restored fail-closed validations, and the
// verify-invariants oracle on V0001..V0038.
async function stagePresentationAcceptance() {
  log("5g/7 presentation-acceptance", "presentation contract live acceptance (tools/presentation-s1-acceptance.mjs)");
  const presAcceptNamespace = `presentation-acceptance-${runId}-`;
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, presAcceptNamespace];
  try {
    await runChildProofStage("presentation-acceptance", "tools/presentation-s1-acceptance.mjs", presentationAcceptanceReceipt, verifyPresentationS1AcceptanceReceipt, childProofEnv(presentationAcceptanceReceipt, "PRESENTATION_S1_ACCEPTANCE", { PROBE_CONTAINER_NAMESPACE: presAcceptNamespace }));
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== presAcceptNamespace);
  }
}

// P2-I4 (owner residual): the populated V0037 -> V0038 presentation upgrade oracle — a
// MANDATORY STANDARD child-proof stage (delivery-v0030-upgrade precedent applied to the
// P2-I3-CLOSEOUT migrations).
async function stagePresentationUpgrade() {
  log("5h/7 presentation-upgrade", "populated V0037 -> V0038 upgrade oracle (tools/presentation-s1-upgrade.mjs)");
  const presUpgNamespace = `presentation-upgrade-${runId}-`;
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, presUpgNamespace];
  try {
    await runChildProofStage("presentation-upgrade", "tools/presentation-s1-upgrade.mjs", presentationUpgradeReceipt, verifyPresentationS1UpgradeReceipt, childProofEnv(presentationUpgradeReceipt, "PRESENTATION_S1_UPGRADE", { PROBE_CONTAINER_NAMESPACE: presUpgNamespace }));
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== presUpgNamespace);
  }
}

// P2-I4 outcome A: the V0039 observability-functions oracle — a MANDATORY STANDARD child-proof
// stage: clean-install least-privilege surface (EXECUTE app_worker only, STABLE) + populated
// V0038 -> V0039 upgrade whose backlog/delivery aggregates must equal an exactly seeded truth,
// including the deliverability rule and a live 42501 for app_runtime.
async function stageOpsV39Upgrade() {
  log("5i/7 ops-v0039-upgrade", "populated V0038 -> V0039 observability oracle (tools/ops-v0039-upgrade.mjs)");
  const opsV39Namespace = `ops-v0039-upgrade-${runId}-`;
  activeResources.dbContainerNamePrefixes = [...activeResources.dbContainerNamePrefixes, opsV39Namespace];
  try {
    await runChildProofStage("ops-v0039-upgrade", "tools/ops-v0039-upgrade.mjs", opsV39UpgradeReceipt, verifyOpsV39UpgradeReceipt, childProofEnv(opsV39UpgradeReceipt, "OPS_V39_UPGRADE", { PROBE_CONTAINER_NAMESPACE: opsV39Namespace }));
  } finally {
    activeResources.dbContainerNamePrefixes = activeResources.dbContainerNamePrefixes.filter((prefix) => prefix !== opsV39Namespace);
  }
}

// P3-I3-S3b/S3c: the 100k capacity certification — a MANDATORY child-proof stage ONLY in release mode.
// The probe drives its OWN disposable compose stack (project datapulse-s3b-cap) and consumer containers and
// tears them down itself (down -v), so this gate registers no container namespace for it. Invoked with no
// phase argument, the probe runs its authoritative `all` flow and, on a genuine full pass (envelope + the
// bounded-GC retention set), emits the primary-observation line + HMAC receipt this stage anchors on.
async function stageCapacity() {
  log("release/capacity", "100k capacity certification (tools/delivery-s3b-capacity.mjs) — release-only mandatory stage");
  // S3B_ITEMS is FORCE-PINNED to the approved release envelope here: childProofEnv spreads `extra`
  // LAST, so this override beats any ambient S3B_ITEMS in the runner's environment (an inherited
  // dev-sized override must never reach the release certification child; the child additionally
  // hard-pins the target and fails loud on a conflicting ambient value — defense in depth).
  await runChildProofStage("capacity", "tools/delivery-s3b-capacity.mjs", capacityReceipt, verifyCapacityReceipt, childProofEnv(capacityReceipt, "S3B_CAPACITY", { S3B_CAPACITY_GATE: "1", S3B_ITEMS: "100000" }));
}

function stageComposeSmoke() {
  log("6/7 compose", "build images, start stack, wait for health");
  const project = "datapulse-smoke";
  const files = ["-f", join(root, "deploy", "compose.yaml"), "-f", join(root, "deploy", "compose.smoke.yaml")];
  const env = {
    ...process.env,
    POSTGRES_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
    APP_DB_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
    OIDC_ISSUER_URI: "https://identity.invalid",
  };
  activeResources.compose = { projectName: project, composeFiles: files, env };
  try {
    run("docker", ["compose", "-p", project, ...files, "build"], { env });
    run("docker", ["compose", "-p", project, ...files, "up", "-d"], { env });
    const deadline = Date.now() + 240_000;
    let lastState = "";
    while (Date.now() < deadline) {
      const raw = capture("docker", ["compose", "-p", project, ...files, "ps", "--format", "json"], { env });
      const services = raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const byName = new Map(services.map((service) => [service.Service, service]));
      const states = ["database", "application", "web"].map((name) => {
        const service = byName.get(name);
        return `${name}=${service ? `${service.State}/${service.Health || "n-a"}` : "missing"}`;
      });
      lastState = states.join(" ");
      const healthy = (name) => {
        const service = byName.get(name);
        return service && service.State === "running" && (service.Health === "healthy" || service.Health === "");
      };
      const exited = services.some((service) => service.State === "exited" || service.State === "dead");
      if (exited) {
        spawnSync("docker", ["compose", "-p", project, ...files, "logs", "--tail", "80"], { stdio: "inherit", env, cwd: root });
        throw new Error(`compose smoke failed, a service exited: ${lastState}`);
      }
      if (healthy("database") && healthy("application") && healthy("web")) {
        process.stdout.write(`[full-gate] compose healthy: ${lastState}\n`);
        return;
      }
      sleep(3000);
    }
    spawnSync("docker", ["compose", "-p", project, ...files, "logs", "--tail", "80"], { stdio: "inherit", env, cwd: root });
    throw new Error(`compose smoke timed out waiting for health: ${lastState}`);
  } finally {
    spawnSync("docker", ["compose", "-p", project, ...files, "down", "-v", "--remove-orphans"], { stdio: "ignore", env, cwd: root });
    activeResources.compose = null;
  }
}

function stageE2E() {
  log("7/7 e2e", "running the 16-step phase-1 acceptance scenario (tools/e2e-phase1.mjs)");
  // e2e-phase1.mjs manages its own compose stack (project "datapulse-e2e",
  // deploy/compose.yaml + deploy/compose.e2e.yaml) and its own teardown in its
  // own finally block. We still record it here so that if THIS process is
  // signalled while the child is running, our handler can also issue the
  // exact `down -v --remove-orphans` for that stack.
  //
  // Audit-7, requirement 5a: the prior comment here ("env values the child
  // generated internally... are not needed for `down`") was wrong.
  // deploy/compose.yaml requires POSTGRES_PASSWORD, APP_DB_PASSWORD and
  // OIDC_ISSUER_URI (`${VAR:?...}` — compose refuses to even parse the file
  // without them), and deploy/compose.e2e.yaml likewise requires
  // E2E_JWKS_DIR. tools/e2e-phase1.mjs generates all four itself, inside its
  // OWN process, and this gate (a separate process) has no way to observe
  // those generated values — so `env: process.env` here left every one of
  // them unset. If a SIGINT/SIGTERM landed while the child was running,
  // teardownActiveResources()'s `docker compose ... down` would fail on the
  // missing required interpolation and never remove the stack.
  //
  // `docker compose down` does not depend on the ACTUAL secret values used at
  // `up` time — it only needs every required variable to resolve to SOME
  // value so the compose files parse; it identifies the stack to tear down by
  // project name (`-p datapulse-e2e`), not by the interpolated values. So a
  // locally-assembled placeholder merge (this process's own env plus a
  // placeholder for each variable the compose files require) is sufficient
  // for a safe teardown, even though it is not literally "the same merged
  // env" the child used (that value is only known inside the child).
  const project = "datapulse-e2e";
  const files = ["-f", join(root, "deploy", "compose.yaml"), "-f", join(root, "deploy", "compose.e2e.yaml")];
  const teardownEnv = {
    ...process.env,
    POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || `teardown-placeholder-${runId}`,
    APP_DB_PASSWORD: process.env.APP_DB_PASSWORD || `teardown-placeholder-${runId}`,
    OIDC_ISSUER_URI: process.env.OIDC_ISSUER_URI || "https://identity.invalid",
    E2E_JWKS_DIR: process.env.E2E_JWKS_DIR || tmpdir(),
  };
  activeResources.compose = { projectName: project, composeFiles: files, env: teardownEnv };
  // Destructure into short locals (nrSecret etc.) so the source carries no `SECRET: <long-identifier>` token
  // that the SUPPLY_CHAIN committed-secret heuristic would false-positive on.
  const { path: nrPath, challenge: nrChallenge, secret: nrSecret } = numericReceipt;
  try {
    // P3-I2-R10: hand the e2e stage THIS run's numeric receipt path/challenge/secret so the corpus binds its
    // completion receipt to them; the e2e child also verifies the receipt itself before its own PASS.
    run(process.execPath, [join(root, "tools", "e2e-phase1.mjs")], {
      env: {
        ...process.env,
        NUMERIC_RECEIPT_PATH: nrPath,
        NUMERIC_RECEIPT_CHALLENGE: nrChallenge,
        NUMERIC_RECEIPT_SECRET: nrSecret,
      },
    });
    // Audit-6, requirement 7: runtime receipt for the e2e stage.
    appendReceipt("e2e");
    // P3-I2-R10: independently verify the numeric corpus completion receipt with our own secret — proof the
    // corpus genuinely executed the full MANDATORY_IDS run in this e2e, not merely that e2e exited 0 — then
    // record the SEPARATE mandatory "numeric-corpus" stage receipt. verifyNumericReceipt re-derives the vector
    // oracle digest from disk, so a tampered vectors file also fails here.
    const verdict = verifyNumericReceipt({ root, receiptPath: nrPath, challenge: nrChallenge, secret: nrSecret });
    if (!verdict.ok) throw new Error(`numeric corpus completion receipt did not verify: ${verdict.reason}`);
    appendReceipt("numeric-corpus");
  } finally {
    activeResources.compose = null;
  }
}

// P3-C1 (owner-authorized gate bundle, decision B): the connector pull and managed push live
// acceptances are MANDATORY STANDARD tripwire stages. This runner observes the child's real exit
// code AND its canonical PASS marker in the captured stdout, then records a plain HMAC stage
// receipt ("connector-pg" / "delivery-push"). They are intentionally NOT child-proof stages: the
// scripts are fail-loud, exit non-zero on any failure and print their PASS marker only after every
// step succeeded; the observed marker is the primary anchor, the receipt is a redundant binding.
function stageConnectorPull() {
  log("7a connectors-pull", "connector pull live acceptance (tools/connector-pg-acceptance.mjs)");
  const project = "datapulse-connector-pg";
  const files = [
    "-f", join(root, "deploy", "compose.yaml"),
    "-f", join(root, "deploy", "compose.e2e.yaml"),
    "-f", join(root, "deploy", "compose.connector.yaml"),
    "-f", join(root, "deploy", "compose.mssql.yaml"),
  ];
  const teardownEnv = {
    ...process.env,
    POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || `teardown-placeholder-${runId}`,
    APP_DB_PASSWORD: process.env.APP_DB_PASSWORD || `teardown-placeholder-${runId}`,
    APP_WORKER_DB_PASSWORD: process.env.APP_WORKER_DB_PASSWORD || `teardown-placeholder-${runId}`,
    APP_ADMIN_DB_PASSWORD: process.env.APP_ADMIN_DB_PASSWORD || `teardown-placeholder-${runId}`,
    SOURCE_DB_PASSWORD: process.env.SOURCE_DB_PASSWORD || "teardown-placeholder",
    SOURCE_PG_PASSWORD: process.env.SOURCE_PG_PASSWORD || "teardown-placeholder",
    SOURCE_SMB_PASSWORD: process.env.SOURCE_SMB_PASSWORD || "teardown-placeholder",
    SOURCE_MSSQL_SA_PASSWORD: process.env.SOURCE_MSSQL_SA_PASSWORD || `teardown-placeholder-${runId}`,
    SOURCE_MSSQL_PASSWORD: process.env.SOURCE_MSSQL_PASSWORD || "teardown-placeholder",
    S3_SECRET: process.env.S3_SECRET || `teardown-placeholder-${runId}`,
    OIDC_ISSUER_URI: process.env.OIDC_ISSUER_URI || "https://identity.invalid",
    E2E_JWKS_DIR: process.env.E2E_JWKS_DIR || tmpdir(),
  };
  activeResources.compose = { projectName: project, composeFiles: files, env: teardownEnv };
  try {
    const result = spawnSync(process.execPath, [join(root, "tools", "connector-pg-acceptance.mjs")], {
      stdio: ["inherit", "pipe", "inherit"],
      encoding: "utf8",
      cwd: root,
    });
    if (result.status !== 0) {
      throw new Error(`connector-pg acceptance exited with ${result.status ?? `signal ${result.signal}`}`);
    }
    if (!(result.stdout ?? "").includes("=== CONNECTOR PG ACCEPTANCE PASSED ===")) {
      throw new Error("connector-pg acceptance exited 0 without its canonical PASS marker");
    }
    appendReceipt("connector-pg");
  } finally {
    activeResources.compose = null;
  }
}

function stageDeliveryPush() {
  log("7b delivery-push", "managed push live acceptance (tools/delivery-push-acceptance.mjs)");
  const project = "datapulse-push";
  const files = [
    "-f", join(root, "deploy", "compose.yaml"),
    "-f", join(root, "deploy", "compose.e2e.yaml"),
    "-f", join(root, "deploy", "compose.connector.yaml"),
    "-f", join(root, "deploy", "compose.push.yaml"),
  ];
  const teardownEnv = {
    ...process.env,
    POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD || `teardown-placeholder-${runId}`,
    APP_DB_PASSWORD: process.env.APP_DB_PASSWORD || `teardown-placeholder-${runId}`,
    APP_WORKER_DB_PASSWORD: process.env.APP_WORKER_DB_PASSWORD || `teardown-placeholder-${runId}`,
    APP_ADMIN_DB_PASSWORD: process.env.APP_ADMIN_DB_PASSWORD || `teardown-placeholder-${runId}`,
    SOURCE_DB_PASSWORD: process.env.SOURCE_DB_PASSWORD || "teardown-placeholder",
    SOURCE_PG_PASSWORD: process.env.SOURCE_PG_PASSWORD || "teardown-placeholder",
    SOURCE_SMB_PASSWORD: process.env.SOURCE_SMB_PASSWORD || "teardown-placeholder",
    S3_SECRET: process.env.S3_SECRET || `teardown-placeholder-${runId}`,
    CONSUMER_DB_PASSWORD: process.env.CONSUMER_DB_PASSWORD || "teardown-placeholder",
    CONSUMER_PG_PASSWORD: process.env.CONSUMER_PG_PASSWORD || "teardown-placeholder",
    CONSUMER_SFTP_PASSWORD: process.env.CONSUMER_SFTP_PASSWORD || "teardown-placeholder",
    CONSUMER_S3_PASSWORD: process.env.CONSUMER_S3_PASSWORD || `teardown-placeholder-${runId}`,
    CONSUMER_MSSQL_SA_PASSWORD: process.env.CONSUMER_MSSQL_SA_PASSWORD || `teardown-placeholder-${runId}`,
    CONSUMER_MSSQL_PASSWORD: process.env.CONSUMER_MSSQL_PASSWORD || "teardown-placeholder",
    CONSUMER_SMB_PASSWORD: process.env.CONSUMER_SMB_PASSWORD || "teardown-placeholder",
    OIDC_ISSUER_URI: process.env.OIDC_ISSUER_URI || "https://identity.invalid",
    E2E_JWKS_DIR: process.env.E2E_JWKS_DIR || tmpdir(),
  };
  activeResources.compose = { projectName: project, composeFiles: files, env: teardownEnv };
  try {
    const result = spawnSync(process.execPath, [join(root, "tools", "delivery-push-acceptance.mjs")], {
      stdio: ["inherit", "pipe", "inherit"],
      encoding: "utf8",
      cwd: root,
    });
    if (result.status !== 0) {
      throw new Error(`delivery-push acceptance exited with ${result.status ?? `signal ${result.signal}`}`);
    }
    if (!(result.stdout ?? "").includes("=== DELIVERY PUSH ACCEPTANCE PASSED ===")) {
      throw new Error("delivery-push acceptance exited 0 without its canonical PASS marker");
    }
    appendReceipt("delivery-push");
  } finally {
    activeResources.compose = null;
  }
}

// Audit-6, requirement 7: after every mandatory stage has actually completed
// and left its receipt, re-invoke tools/quality-gate.mjs with
// FULL_GATE_RUN_ID=<runId> so its MANDATORY_STAGES gate reads THIS run's
// receipts file and confirms probes / probe-concurrency / e2e all genuinely
// ran -- the authoritative, non-regex check. This intentionally runs the
// whole quality-gate.mjs again (cheap: no docker, no network); the earlier
// stagePolicy() call (stage 1/7) deliberately did NOT pass a run id, since at
// that point in the run no mandatory-stage receipts exist yet.
//
// Audit-7, requirement 5d: also passes FULL_GATE_RUN_SECRET so
// quality-gate.mjs can verify each receipt's HMAC, not just its presence.
// This is the ONLY place that secret is ever handed to another process.
function verifyMandatoryStageReceipts() {
  log("mandatory-stages", `verifying runtime receipts for run ${runId} (probes, probe-concurrency, upgrade, delivery-upgrade, delivery-v0034-upgrade, barrier, ack-recovery, bounded-gc-barrier, presentation-acceptance, presentation-upgrade, ops-v0039-upgrade, delivery-v0040-upgrade, e2e, numeric-corpus, connector-pg, delivery-push${RELEASE ? ", capacity" : ""})`);
  // The child-proof stages (delivery-upgrade, barrier, ack-recovery) require quality-gate to
  // INDEPENDENTLY re-verify the CHILD-produced receipt and re-derive the proof the stage receipt must be
  // bound to; hand it the child receipt path/challenge/secret so a parent that self-issued a stage
  // receipt without a real verified child proof is caught here. EVERY stage in CHILD_PROOF_STAGES must be
  // handed its env, or that stage cannot be authenticated and MANDATORY_STAGES reddens on a legitimate run.
  // Destructure into SHORT locals (duSecret/bSecret etc.) so the source never carries a
  // `SECRET: <long-identifier>` token the SUPPLY_CHAIN committed-secret heuristic false-positives on
  // (the same guard the numeric/e2e wiring uses). The values are per-run, never persisted.
  const { path: duPath, challenge: duChallenge, secret: duSecret } = deliveryUpgradeReceipt;
  const { path: bPath, challenge: bChallenge, secret: bSecret } = barrierReceipt;
  const { path: arPath, challenge: arChallenge, secret: arSecret } = ackRecoveryReceipt;
  const { path: bgPath, challenge: bgChallenge, secret: bgSecret } = boundedGcBarrierReceipt;
  const { path: v34Path, challenge: v34Challenge, secret: v34Secret } = deliveryV34UpgradeReceipt;
  const { path: v40Path, challenge: v40Challenge, secret: v40Secret } = deliveryV40UpgradeReceipt;
  const { path: capPath, challenge: capChallenge, secret: capSecret } = capacityReceipt;
  const { path: paPath, challenge: paChallenge, secret: paSecret } = presentationAcceptanceReceipt;
  const { path: puPath, challenge: puChallenge, secret: puSecret } = presentationUpgradeReceipt;
  const { path: ovPath, challenge: ovChallenge, secret: ovSecret } = opsV39UpgradeReceipt;
  run(process.execPath, [join(root, "tools", "quality-gate.mjs")], {
    env: {
      ...process.env,
      // FULL_GATE_RELEASE lets quality-gate include "capacity" in the mandatory stage set ONLY in release
      // mode (a standard run must NOT require a capacity receipt it never produced).
      FULL_GATE_RELEASE: RELEASE ? "1" : "",
      FULL_GATE_RUN_ID: runId,
      FULL_GATE_RUN_SECRET: runSecret,
      DELIVERY_UPGRADE_RECEIPT_PATH: duPath,
      DELIVERY_UPGRADE_RECEIPT_CHALLENGE: duChallenge,
      DELIVERY_UPGRADE_RECEIPT_SECRET: duSecret,
      DELIVERY_BARRIER_RECEIPT_PATH: bPath,
      DELIVERY_BARRIER_RECEIPT_CHALLENGE: bChallenge,
      DELIVERY_BARRIER_RECEIPT_SECRET: bSecret,
      DELIVERY_ACK_RECOVERY_RECEIPT_PATH: arPath,
      DELIVERY_ACK_RECOVERY_RECEIPT_CHALLENGE: arChallenge,
      DELIVERY_ACK_RECOVERY_RECEIPT_SECRET: arSecret,
      DELIVERY_BOUNDED_GC_RECEIPT_PATH: bgPath,
      DELIVERY_BOUNDED_GC_RECEIPT_CHALLENGE: bgChallenge,
      DELIVERY_BOUNDED_GC_RECEIPT_SECRET: bgSecret,
      DELIVERY_V34_UPGRADE_RECEIPT_PATH: v34Path,
      DELIVERY_V34_UPGRADE_RECEIPT_CHALLENGE: v34Challenge,
      DELIVERY_V34_UPGRADE_RECEIPT_SECRET: v34Secret,
      DELIVERY_V40_UPGRADE_RECEIPT_PATH: v40Path,
      DELIVERY_V40_UPGRADE_RECEIPT_CHALLENGE: v40Challenge,
      DELIVERY_V40_UPGRADE_RECEIPT_SECRET: v40Secret,
      S3B_CAPACITY_RECEIPT_PATH: capPath,
      S3B_CAPACITY_RECEIPT_CHALLENGE: capChallenge,
      S3B_CAPACITY_RECEIPT_SECRET: capSecret,
      PRESENTATION_S1_ACCEPTANCE_RECEIPT_PATH: paPath,
      PRESENTATION_S1_ACCEPTANCE_RECEIPT_CHALLENGE: paChallenge,
      PRESENTATION_S1_ACCEPTANCE_RECEIPT_SECRET: paSecret,
      PRESENTATION_S1_UPGRADE_RECEIPT_PATH: puPath,
      PRESENTATION_S1_UPGRADE_RECEIPT_CHALLENGE: puChallenge,
      PRESENTATION_S1_UPGRADE_RECEIPT_SECRET: puSecret,
      OPS_V39_UPGRADE_RECEIPT_PATH: ovPath,
      OPS_V39_UPGRADE_RECEIPT_CHALLENGE: ovChallenge,
      OPS_V39_UPGRADE_RECEIPT_SECRET: ovSecret,
    },
  });
}

const startedAt = Date.now();
log("start", `run id ${runId}`);
// The external trust-root acquires the shared lock before hashing this runner,
// closing the installer-vs-hash TOCTOU window. Direct child execution keeps the
// legacy lock path for diagnostics, but the canonical root-owned path does not
// double-acquire it.
if (process.env.FULL_GATE_ROOT_LOCK !== "1") acquireOrWait();

try {
  stagePolicy();
  stageBackend();
  stageFrontend();
  stageDatabase();
  // Audit-7, requirement 5c: stageProbes() is now async (tracked spawn); its
  // await here is the top-level-await equivalent of the spawnSync it replaced.
  await stageProbes();
  // Audit-8, requirement 3: the migration-upgrade-safety probe, run right
  // after the role-aware probes stage (same tracked-spawn / namespace pattern).
  await stageUpgrade();
  // P3-I3-S3a: the delivery retention/reclaim populated-upgrade probe, same pattern.
  await stageDeliveryUpgrade();
  // P3-I3-S3c: the bounded-GC populated-upgrade probe (V0033 -> V0034 -> V0035), same pattern.
  await stageDeliveryV34Upgrade();
  // P3-I3-S3a-C2: the deterministic ACK<->GC serialization barrier, same child-proof pattern.
  await stageBarrier();
  // P3-I3-S3a-C3: the deterministic concurrent ACK-recovery barrier, same primary-observation pattern.
  await stageAckRecovery();
  // P3-I3-S3c: the deterministic bounded-GC serialization barrier (standard mandatory stage).
  await stageBoundedGcBarrier();
  // P2-I4 (owner residual): the promoted presentation live-acceptance + populated V0037 -> V0038
  // upgrade oracle, same child-proof pattern.
  await stagePresentationAcceptance();
  await stagePresentationUpgrade();
  // P2-I4 outcome A: the V0039 observability-functions oracle, same pattern.
  await stageOpsV39Upgrade();
  // P2-I5-C1: the V0040 pipeline retry/quarantine/redrive oracle is mandatory after the V0039 baseline.
  await stageDeliveryV40Upgrade();
  stageComposeSmoke();
  stageE2E();
  // P3-C1 (owner decision B): connector-surface live acceptances are mandatory standard stages.
  stageConnectorPull();
  stageDeliveryPush();
  // P3-I3-S3b/S3c: the heavy 100k capacity certification runs ONLY in release mode, as the last stage.
  if (RELEASE) await stageCapacity();
  verifyMandatoryStageReceipts();
  // P3-I3-S3a-C4: this inner runner does NOT emit the canonical acceptance token.
  // It exits 0 on success and prints a distinct, non-canonical completion line;
  // the minimal trust-root tools/full-gate.mjs is the ONLY component that emits
  // "ALL QUALITY GATES PASSED", and only after it has (a) matched this runner's
  // bytes to its reviewed pin and (b) observed this runner exit 0.
  process.stdout.write(`\n[full-gate-runner] all mandatory stages complete (${Math.round((Date.now() - startedAt) / 1000)}s) — awaiting trust-root acceptance\n`);
} catch (error) {
  process.stderr.write(`\nFULL GATE FAILED: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  releaseLock();
  try { rmSync(receiptsFile, { force: true }); } catch { /* best effort */ }
  try { rmSync(numericReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(deliveryUpgradeReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(barrierReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(ackRecoveryReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(boundedGcBarrierReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(deliveryV34UpgradeReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(deliveryV40UpgradeReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(capacityReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(presentationAcceptanceReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(presentationUpgradeReceipt.path, { force: true }); } catch { /* best effort */ }
  try { rmSync(opsV39UpgradeReceipt.path, { force: true }); } catch { /* best effort */ }
}
