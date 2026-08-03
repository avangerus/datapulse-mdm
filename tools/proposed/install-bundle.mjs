// P3-I2-R10: a JOURNALED, crash-recoverable human-install operation for the frozen poka-yoke bundle.
//
// R9 shipped a verify -> backup -> copy -> post-verify -> rollback installer, but a sequence of in-place copies
// is still not crash-safe: a SIGKILL between two copies, or between a copy and its bookkeeping, can leave the
// active gate half-swapped with no record of what to undo. This installer is a durable transaction:
//
//   * Before the FIRST target write, it captures each target's original bytes (sha256) and mode into a backup
//     directory and a journal file, BOTH under .git/ (durable, outside the working tree, survive process death).
//   * Each target is replaced atomically: the new bytes are written to a same-directory temp file, fsync'd, then
//     rename()'d over the target (an atomic replace on POSIX and win32). No reader ever sees a half-written file.
//   * tools/quality-gate.mjs is installed FIRST. The R10 quality-gate refuses to pass (INSTALL_JOURNAL gate) while
//     an unfinished journal exists, UNLESS invoked with the transaction nonce — so from the first swap until the
//     transaction commits, any ordinary `node tools/quality-gate.mjs` (and thus full-gate / the Stop hook) is RED.
//   * Post-verify runs the freshly-installed quality-gate WITH the transaction nonce (INSTALL_TX_NONCE) — the only
//     invocation allowed to pass while the journal is open.
//   * On success the journal + backups are removed (commit). On ANY failure — a copy error, a non-green
//     post-verify, or a SIGINT/SIGTERM — it performs an idempotent rollback behind a COMMIT BARRIER
//     (P3-I2-R10 continuation): (0) before the FIRST restore every backup must exist and hash-match its recorded
//     original, else NOTHING is restored and the journal-aware quality-gate stays in place; (1) every NON-GATE
//     target is restored and hash-verified, stopping at the first failure, with the old quality-gate NOT
//     restored on any failure; (2) the old (journal-unaware) quality-gate is restored LAST, only after every
//     other original hash verified; (3) the FULL original set is re-verified, and only after a complete match
//     are the journal and backups removed and "rollback complete" printed.
//   * If any barrier phase fails, the journal and backups are KEPT, the phase is set to recovery-required, and
//     it prints RECOVERY_REQUIRED and exits non-zero — it never prints "rollback complete" on any failure path
//     and refuses to start a new install until recovery succeeds. Because the journal-aware quality-gate is the
//     one left active in every failure state, an ordinary `node tools/quality-gate.mjs` stays red
//     (INSTALL_JOURNAL) over any mixed tree.
//   * A subsequent run first detects a leftover journal (from an abrupt kill) and recovers from it before doing
//     anything else, so the outcome is always either fully-original or an explicit RECOVERY_REQUIRED — never a
//     mixed/half-installed tree reported as success.
//
// Run by a human, OUTSIDE Claude Code. Usage:
//
//   node tools/proposed/install-bundle.mjs <reviewed-HEAD-sha>
//
import { existsSync, mkdirSync, openSync, fsyncSync, closeSync, writeFileSync, readFileSync, renameSync, rmSync, statSync, chmodSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename, relative, isAbsolute } from "node:path";
import { spawnSync } from "node:child_process";
import { MANIFEST, verifyBundle } from "./verify-bundle.mjs";

const proposedDir = resolve(import.meta.dirname);
const root = resolve(proposedDir, "..", "..");
const gitDir = join(root, ".git");
// The installer and the proposed full-gate share one serialization lock. A bundle
// swap while a full-gate is between its policy stage and its child probes would
// otherwise produce evidence for no coherent byte set.
const FULL_GATE_LOCK_PATH = join(tmpdir(), "datapulse-full-gate.lock");
const LOCK_MAX_AGE_MS = 45 * 60_000;
const installLockToken = { pid: process.pid, uuid: randomBytes(24).toString("hex"), createdAt: Date.now(), purpose: "bundle-install" };
let holdsInstallLock = false;

// Test-only deterministic fault injection (unset in normal use). INSTALL_FAULT=crash-after-copy-<n> simulates an
// abrupt kill (process.exit, no signal handler, no rollback) right after the n-th file copy, leaving an open
// journal so a subsequent run must recover the original state. This is the cross-platform stand-in for a
// SIGKILL/SIGTERM mid-transaction (Windows cannot deliver POSIX signals to a JS handler reliably).
// P3-I2-R10 (continuation) adds two rollback-barrier knobs: INSTALL_FAULT=fail-restore-<basename> injects a
// deterministic failure at the moment that target would be restored (probing the stop-barrier for each non-gate
// target and for the quality-gate itself), and INSTALL_FAULT=crash-before-gate-restore simulates an abrupt kill
// after the non-gate restores but before the quality-gate restore (probing repeatable recovery).
const FAULT = process.env.INSTALL_FAULT ?? "";
const JOURNAL_PATH = join(gitDir, "datapulse-bundle-install.journal.json");
let verifiedSnapshotDir = null;

function readSharedLock() {
  try { return JSON.parse(readFileSync(FULL_GATE_LOCK_PATH, "utf8")); } catch { return null; }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function sharedLockIsStale(token) {
  return !processAlive(token?.pid)
    || typeof token.createdAt !== "number"
    || Date.now() - token.createdAt > LOCK_MAX_AGE_MS;
}

function releaseSharedLock() {
  if (!holdsInstallLock) return;
  const token = readSharedLock();
  if (token?.uuid === installLockToken.uuid) {
    try { rmSync(FULL_GATE_LOCK_PATH, { force: true }); } catch { /* best effort on process exit */ }
  }
  holdsInstallLock = false;
}

function acquireSharedLock() {
  try {
    writeFileSync(FULL_GATE_LOCK_PATH, JSON.stringify(installLockToken), { flag: "wx" });
    holdsInstallLock = true;
    return;
  } catch (error) {
    if (error.code !== "EEXIST") die(`cannot create shared full-gate lock: ${error.message}`);
  }
  const token = readSharedLock();
  if (token === null) die("shared full-gate lock is unreadable or partially written; refusing to guess ownership");
  if (!sharedLockIsStale(token)) {
    die(`a live full-gate or bundle install already owns ${FULL_GATE_LOCK_PATH}; wait for it to finish`);
  }
  die(`shared full-gate lock is stale; inspect the owner and remove ${FULL_GATE_LOCK_PATH} manually before retrying`);
}

// sealed proposed source file (under .git) -> active target (repo-relative). ORDER MATTERS: quality-gate.mjs is
// installed FIRST (so its INSTALL_JOURNAL guard is live for the rest of the transaction) and, in rollback,
// restored LAST (so the guard stays red until every other file is back to its original bytes).
const FILES = [
  ["quality-gate.mjs", "tools/quality-gate.mjs"],
  ["settings.json", ".claude/settings.json"],
  ["pre-tool.mjs", ".claude/hooks/pre-tool.mjs"],
  ["full-gate.mjs", "tools/full-gate.mjs"],
  // P3-I3-S3a-C4: the inner runner is a full transaction participant (journaled,
  // atomically installed, rolled back, post-verified). It is a BRAND-NEW target
  // (no pre-existing active counterpart), so it is journaled with preexisting:false
  // — its "original state" is ABSENT, and rollback REMOVES it rather than restoring
  // bytes. As a NON-GATE file it is rolled back in phase 1 (before the journal-aware
  // quality-gate is restored last), so ordinary gate runs stay red over any mixed
  // tree until recovery completes.
  ["full-gate-runner.mjs", "tools/full-gate-runner.mjs"],
  ["e2e-phase1.mjs", "tools/e2e-phase1.mjs"],
  // The proposed runner/quality gate import these child-proof upgrade oracles by
  // relative path. Install the reviewed byte-identical copies transactionally so
  // the bundle never relies on an unmanifested active dependency.
  ["delivery-v0030-upgrade.mjs", "tools/delivery-v0030-upgrade.mjs"],
  // P2-I5-C1: the bounded-GC upgrade oracle. Its schema check pinned an ABSOLUTE mdm_delivery
  // relation count measured after a FULL install, which asserted "this schema never grows again"
  // instead of the claim in its own name, and so reddened on V0040. The replacement measures the
  // delta across exactly V0034+V0035. quality-gate.mjs re-pins its sha in the same transaction, so
  // the two MUST be installed together or the pin check fails closed.
  ["delivery-v0034-upgrade.mjs", "tools/delivery-v0034-upgrade.mjs"],
  // The V0039 populated oracle must run before V0040+ in its upgrade phase. Install the
  // corrected self-contained copy transactionally; the active frozen script remains untouched
  // until a human installs this whole bundle.
  ["ops-v0039-upgrade.mjs", "tools/ops-v0039-upgrade.mjs"],
  // P2-I5-C1: V0040 bounded retry/quarantine/redrive oracle, frozen with the
  // runner/quality pin that requires its observed child proof.
  ["delivery-v0040-upgrade.mjs", "tools/delivery-v0040-upgrade.mjs"],
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function die(message, code = 1) {
  releaseSharedLock();
  console.error(`\ninstall-bundle: ${message}`);
  process.exit(code);
}

function fsyncPath(path) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Durable, atomic write: same-directory temp -> fsync -> rename over the destination.
function atomicWrite(destAbs, buf) {
  const tmp = join(dirname(destAbs), `.${basename(destAbs)}.install-${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, buf);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, destAbs);
}

function writeJournal(state) {
  const buf = Buffer.from(JSON.stringify(state, null, 2), "utf8");
  atomicWrite(JOURNAL_PATH, buf);
  try { fsyncPath(JOURNAL_PATH); } catch { /* best effort */ }
}

function under(parent, candidate) {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function validateJournal(journal) {
  if (!journal || typeof journal !== "object" || Array.isArray(journal)) return "journal must be an object";
  if (typeof journal.nonce !== "string" || !/^[0-9a-f]{48}$/i.test(journal.nonce)) return "journal nonce is missing or malformed";
  if (!["installing", "verifying", "recovery-required"].includes(journal.phase)) return `journal phase is invalid (${journal.phase})`;
  if (typeof journal.backupDir !== "string" || !under(gitDir, journal.backupDir)) return "journal backup directory is outside .git";
  if (journal.verifiedSnapshotDir !== undefined && (typeof journal.verifiedSnapshotDir !== "string" || !under(gitDir, journal.verifiedSnapshotDir))) return "journal verified snapshot directory is outside .git";
  if (!Array.isArray(journal.files) || journal.files.length !== FILES.length) return "journal file set is missing or has the wrong size";
  for (let i = 0; i < FILES.length; i += 1) {
    const entry = journal.files[i];
    const [, target] = FILES[i];
    if (!entry || typeof entry !== "object" || entry.target !== target || typeof entry.preexisting !== "boolean" || typeof entry.installed !== "boolean") return `journal entry ${i} is invalid`;
    if (entry.preexisting) {
      if (typeof entry.backup !== "string" || !under(journal.backupDir, entry.backup) || !/^[0-9a-f]{64}$/i.test(entry.originalSha256 ?? "") || !Number.isInteger(entry.originalMode)) return `journal entry ${target} has invalid original backup metadata`;
    } else if (entry.backup !== null || entry.originalSha256 !== null || entry.originalMode !== null) {
      return `journal entry ${target} does not faithfully represent an absent original target`;
    }
  }
  return null;
}

function readJournalState() {
  if (!existsSync(JOURNAL_PATH)) return { kind: "absent" };
  try {
    const journal = JSON.parse(readFileSync(JOURNAL_PATH, "utf8"));
    const invalid = validateJournal(journal);
    return invalid ? { kind: "invalid", reason: invalid } : { kind: "valid", journal };
  } catch (error) {
    return { kind: "invalid", reason: `unparseable (${error.message})` };
  }
}

function currentJournalOr(fallback) {
  const state = readJournalState();
  if (state.kind === "valid") return state.journal;
  if (state.kind === "absent") return fallback;
  die(`existing install journal is corrupt: ${state.reason}; refusing recovery or a new install until a human restores/verifies the active files and removes ${JOURNAL_PATH}`, 2);
}

function removeVerifiedSnapshot() {
  if (!verifiedSnapshotDir) return;
  try { rmSync(verifiedSnapshotDir, { recursive: true, force: true }); } catch { /* best effort after transaction completion */ }
  verifiedSnapshotDir = null;
}

// P3-I2-R10 (continuation): rollback COMMIT BARRIER. A failed install must never half-restore itself into a
// state an ordinary gate run reports green. The old quality-gate is journal-UNAWARE: restoring it while any
// other target is still swapped (or unverifiable) would let a plain `node tools/quality-gate.mjs` come up green
// over a mixed tree. Therefore:
//   phase 0 — before the FIRST restore, EVERY backup must exist and hash-match its recorded original; if any is
//             missing or corrupt, NOTHING is restored — in particular the journal-aware quality-gate installed
//             first stays in place, so with the kept journal every ordinary gate run stays red;
//   phase 1 — every NON-GATE target is restored and hash-verified, stopping at the FIRST failure; the old
//             quality-gate is NOT restored on any failure;
//   phase 2 — the old quality-gate is restored LAST, only after every other original hash verified;
//   phase 3 — the FULL original target set is re-verified; only after a complete match may the caller drop the
//             journal/backups and print "rollback complete".
// Returns { ok: true } or { ok: false, failures: [...] }. Never deletes anything on failure.
function restoreFromJournal(journal, contextLabel) {
  console.error(`\ninstall-bundle: RESTORING original state (${contextLabel}) from ${journal.backupDir}`);
  const GATE_TARGET = "tools/quality-gate.mjs";
  // phase 0 — validate every backup BEFORE touching anything.
  const preFailures = [];
  for (const file of journal.files) {
    if (!file.preexisting) continue; // new target: no backup to validate (its original state is "absent")
    try {
      if (sha256(readFileSync(file.backup)) !== file.originalSha256) {
        preFailures.push(`${file.target}: backup is corrupt (sha mismatch)`);
      }
    } catch (error) {
      preFailures.push(`${file.target}: backup missing/unreadable (${error.message})`);
    }
  }
  if (preFailures.length) {
    console.error("install-bundle: pre-restore backup validation FAILED — restoring NOTHING; the journal-aware quality-gate stays in place, so ordinary gate runs remain red:");
    for (const failure of preFailures) console.error(`    ${failure}`);
    return { ok: false, failures: preFailures };
  }
  const restoreOne = (file) => {
    if (FAULT === `fail-restore-${basename(file.target)}`) {
      throw new Error(`injected restore failure (INSTALL_FAULT=${FAULT})`);
    }
    const destAbs = join(root, file.target);
    if (!file.preexisting) {
      // new target: its original state is ABSENT -> remove the newly-created file to restore it.
      rmSync(destAbs, { force: true });
      if (existsSync(destAbs)) throw new Error("could not remove the newly-created target to restore the original (absent) state");
      console.error(`  restored ${file.target} (removed newly-created file)`);
      return;
    }
    atomicWrite(destAbs, readFileSync(file.backup));
    try { chmodSync(destAbs, file.originalMode); } catch { /* mode restore best effort (win32) */ }
    if (sha256(readFileSync(destAbs)) !== file.originalSha256) {
      throw new Error("restored bytes do not match the recorded original");
    }
    console.error(`  restored ${file.target}`);
  };
  // phase 1 — non-gate targets, stopping at the FIRST failure; the gate is never touched on a failure.
  for (const file of journal.files.filter((entry) => entry.target !== GATE_TARGET)) {
    try {
      restoreOne(file);
    } catch (error) {
      console.error(`install-bundle: restore STOPPED at ${file.target} (${error.message}); the old quality-gate is NOT restored, so ordinary gate runs stay red`);
      return { ok: false, failures: [`${file.target}: ${error.message}`] };
    }
  }
  if (FAULT === "crash-before-gate-restore") {
    console.error("install-bundle: [TEST] simulating abrupt termination after the non-gate restores, before the quality-gate restore");
    process.exit(137);
  }
  // phase 2 — the old quality-gate, last, only now that every other original hash verified.
  const gateEntry = journal.files.find((entry) => entry.target === GATE_TARGET);
  if (gateEntry) {
    try {
      restoreOne(gateEntry);
    } catch (error) {
      console.error(`install-bundle: quality-gate restore FAILED (${error.message}); the journal is kept and ordinary gate runs stay red`);
      return { ok: false, failures: [`${gateEntry.target}: ${error.message}`] };
    }
  }
  // phase 3 — the whole original set must verify before the journal may be dropped.
  const postFailures = [];
  for (const file of journal.files) {
    if (!file.preexisting) {
      if (existsSync(join(root, file.target))) postFailures.push(`${file.target}: newly-created target is still present after restore (original state was absent)`);
      continue;
    }
    try {
      if (sha256(readFileSync(join(root, file.target))) !== file.originalSha256) {
        postFailures.push(`${file.target}: final hash does not match the recorded original`);
      }
    } catch (error) {
      postFailures.push(`${file.target}: unreadable after restore (${error.message})`);
    }
  }
  return postFailures.length ? { ok: false, failures: postFailures } : { ok: true };
}

function finalizeRolledBack(journal) {
  // Every file verified byte-identical to its original: safe to drop the journal and backups.
  try { rmSync(journal.backupDir, { recursive: true, force: true }); } catch { /* best effort */ }
  if (journal.verifiedSnapshotDir && under(gitDir, journal.verifiedSnapshotDir)) {
    try { rmSync(journal.verifiedSnapshotDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  try { rmSync(JOURNAL_PATH, { force: true }); } catch { /* best effort */ }
  removeVerifiedSnapshot();
}

function markRecoveryRequired(journal, failures) {
  writeJournal({ ...journal, phase: "recovery-required", restoreFailures: failures });
  console.error("\ninstall-bundle: RECOVERY_REQUIRED — could not restore every file to its original bytes:");
  for (const f of failures) console.error(`    ${f}`);
  console.error(`install-bundle: the journal and backups are kept at ${journal.backupDir} and ${JOURNAL_PATH}.`);
  console.error("install-bundle: a human must restore these files from the backups manually; a new install is refused until this is cleared.");
  process.exit(2);
}

// Rollback an OPEN transaction (our own, or one recovered at startup). Idempotent: safe to call from a signal
// handler and again from the catch path.
let rollingBack = false;
function rollback(journal, reason) {
  if (rollingBack) return;
  rollingBack = true;
  const result = restoreFromJournal(journal, reason);
  if (result.ok) {
    finalizeRolledBack(journal);
    console.error("install-bundle: rollback complete; the active gate is byte-identical to before this run.");
    process.exit(1);
  }
  markRecoveryRequired(journal, result.failures);
}

if (!existsSync(gitDir)) die(".git directory not found; run this from a git working tree (the journal/backups live under .git).");
// Acquire before leftover-journal recovery as well: recovery itself restores active
// gate bytes and must not overlap a running full-gate.
acquireSharedLock();
process.on("exit", releaseSharedLock);

// ---- startup: recover any leftover journal from a previous, abruptly-killed run BEFORE anything else ----
const leftoverState = readJournalState();
if (leftoverState.kind === "invalid") {
  die(`existing install journal is corrupt: ${leftoverState.reason}; refusing recovery or a new install until a human restores/verifies the active files and removes ${JOURNAL_PATH}`, 2);
}
if (leftoverState.kind === "valid") {
  const leftover = leftoverState.journal;
  if (leftover.phase === "recovery-required") {
    die(`a previous install needs manual recovery (RECOVERY_REQUIRED). Restore the files under ${leftover.backupDir} and remove ${JOURNAL_PATH} before retrying.`, 2);
  }
  console.error("install-bundle: a leftover install journal was found (previous run was interrupted); recovering original state first.");
  const result = restoreFromJournal(leftover, "leftover-journal recovery");
  if (!result.ok) markRecoveryRequired(leftover, result.failures);
  finalizeRolledBack(leftover);
  die("recovered the original state from a leftover journal. Re-run install-bundle to install the bundle.", 0);
}

const reviewedSha = process.argv[2];
if (!reviewedSha) {
  die("usage: node tools/proposed/install-bundle.mjs <reviewed-HEAD-sha>  (the exact commit a human reviewed out-of-band)");
}

// Step 1 — verify and seal the exact checked source buffers under .git. No active
// file is touched unless the shared verifier accepts the reviewed commit, clean tree
// and manifest, and each later copy re-hashes its snapshot buffer against MANIFEST.
const nonce = randomBytes(24).toString("hex");
verifiedSnapshotDir = join(gitDir, `datapulse-bundle-verified-${nonce}`);
console.log("install-bundle: [1/5] verifying bundle and sealing checked source bytes...");
if (!verifyBundle({ reviewedSha, snapshotDir: verifiedSnapshotDir }).ok) {
  verifiedSnapshotDir = null; // verifier removed its failed snapshot itself
  die("verify-bundle failed; nothing was installed. Resolve the failures above and retry.");
}

// Step 2 — capture originals + backups + journal, all under .git, BEFORE the first write.
const backupDir = join(gitDir, `datapulse-bundle-backups-${nonce}`);
mkdirSync(backupDir, { recursive: true });
console.log(`install-bundle: [2/5] journaling originals + backups under ${backupDir}`);
const journalFiles = [];
for (const [, target] of FILES) {
  const abs = join(root, target);
  // P3-I3-S3a-C4: a target may be BRAND NEW (the inner runner tools/full-gate-runner.mjs has no
  // pre-existing active counterpart). A new target has no original bytes to back up; its "original
  // state" is ABSENT, so on rollback it is REMOVED (not restored). preexisting:false records that.
  if (existsSync(abs)) {
    const original = readFileSync(abs);
    const stat = statSync(abs);
    const backup = join(backupDir, basename(target));
    atomicWrite(backup, original);
    journalFiles.push({ target, backup, preexisting: true, originalSha256: sha256(original), originalMode: stat.mode, installed: false });
  } else {
    journalFiles.push({ target, backup: null, preexisting: false, originalSha256: null, originalMode: null, installed: false });
  }
}
const journal = { nonce, phase: "installing", backupDir, verifiedSnapshotDir, startedAt: new Date().toISOString(), files: journalFiles };
writeJournal(journal); // durable point-of-no-partial: from here, any exit path restores from this journal

// Signal handlers: idempotent rollback of THIS transaction.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.error(`\ninstall-bundle: ${signal} received — rolling back the open transaction`);
    rollback(currentJournalOr(journal), `${signal} during install`);
  });
}

// Step 3 — atomically install each proposed file over its active target (quality-gate FIRST).
try {
  console.log(`install-bundle: [3/5] atomically installing ${FILES.length} files (quality-gate first)...`);
  for (let i = 0; i < FILES.length; i++) {
    const [src, target] = FILES[i];
    const sealed = readFileSync(join(verifiedSnapshotDir, src));
    if (sha256(sealed) !== MANIFEST[src]) throw new Error(`${src}: verified snapshot no longer matches the checked manifest bytes`);
    atomicWrite(join(root, target), sealed);
    journal.files[i].installed = true;
    writeJournal(journal);
    console.log(`  installed ${src} -> ${target}`);
    if (FAULT === `crash-after-copy-${i}`) {
      console.error(`install-bundle: [TEST] simulating abrupt termination after copying ${target} (leaving an open journal)`);
      process.exit(137);
    }
  }
} catch (error) {
  rollback(currentJournalOr(journal), `copy failed: ${error.message}`);
}

// Step 4 — post-verify with the transaction nonce (the only invocation allowed to pass while the journal is open).
console.log("install-bundle: [4/5] post-verify: running the freshly-installed tools/quality-gate.mjs (with transaction nonce)...");
writeJournal({ ...journal, phase: "verifying" });
const gate = spawnSync(process.execPath, [join(root, "tools", "quality-gate.mjs")], {
  stdio: "inherit",
  cwd: root,
  env: { ...process.env, INSTALL_TX_NONCE: nonce },
});
if (gate.status !== 0) rollback(currentJournalOr(journal), "post-install quality-gate.mjs was not green");

// Step 5 — commit: drop the journal + backups.
finalizeRolledBack(journal); // (same cleanup: remove journal + backups now that the transaction is committed)
console.log(`\ninstall-bundle: [5/5] SUCCESS — bundle installed atomically and quality-gate is green.`);
console.log("Next: run `node tools/full-gate.mjs` for the full mandatory-stage proof (probes, upgrade, e2e + numeric-corpus receipt), then commit the installed files.");
