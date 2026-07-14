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
//     post-verify, or a SIGINT/SIGTERM — it performs an idempotent rollback: every target is restored from its
//     backup (quality-gate LAST, so the guard stays red until the very end) and each restored file's sha256 is
//     checked against the recorded original. Only if every file is byte-identical to its original are the journal
//     and backups removed and the tree declared unchanged.
//   * If a restore fails or a restored hash does not match, the journal and backups are KEPT, the phase is set to
//     recovery-required, and it prints RECOVERY_REQUIRED and exits non-zero — it never prints "rollback complete"
//     and refuses to start a new install until recovery succeeds.
//   * A subsequent run first detects a leftover journal (from an abrupt kill) and recovers from it before doing
//     anything else, so the outcome is always either fully-original or an explicit RECOVERY_REQUIRED — never a
//     mixed/half-installed tree reported as success.
//
// Run by a human, OUTSIDE Claude Code. Usage:
//
//   node tools/proposed/install-bundle.mjs <reviewed-HEAD-sha>
//
import { copyFileSync, existsSync, mkdirSync, openSync, fsyncSync, closeSync, writeFileSync, readFileSync, renameSync, rmSync, statSync, chmodSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve, dirname, basename } from "node:path";
import { spawnSync } from "node:child_process";

const proposedDir = resolve(import.meta.dirname);
const root = resolve(proposedDir, "..", "..");
const gitDir = join(root, ".git");

// Test-only deterministic fault injection (unset in normal use). INSTALL_FAULT=crash-after-copy-<n> simulates an
// abrupt kill (process.exit, no signal handler, no rollback) right after the n-th file copy, leaving an open
// journal so a subsequent run must recover the original state. This is the cross-platform stand-in for a
// SIGKILL/SIGTERM mid-transaction (Windows cannot deliver POSIX signals to a JS handler reliably).
const FAULT = process.env.INSTALL_FAULT ?? "";
const JOURNAL_PATH = join(gitDir, "datapulse-bundle-install.journal.json");

// proposed source file (in tools/proposed/) -> active target (repo-relative). ORDER MATTERS: quality-gate.mjs is
// installed FIRST (so its INSTALL_JOURNAL guard is live for the rest of the transaction) and, in rollback,
// restored LAST (so the guard stays red until every other file is back to its original bytes).
const FILES = [
  ["quality-gate.mjs", "tools/quality-gate.mjs"],
  ["settings.json", ".claude/settings.json"],
  ["pre-tool.mjs", ".claude/hooks/pre-tool.mjs"],
  ["full-gate.mjs", "tools/full-gate.mjs"],
  ["e2e-phase1.mjs", "tools/e2e-phase1.mjs"],
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function die(message, code = 1) {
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

function readJournal() {
  try { return JSON.parse(readFileSync(JOURNAL_PATH, "utf8")); } catch { return null; }
}

// Idempotent restore of every file recorded in a journal to its original bytes. quality-gate.mjs is restored
// LAST (FILES order reversed). Returns { ok: true } if every file is byte-identical to its recorded original, or
// { ok: false, failures: [...] } otherwise. Never deletes anything on failure.
function restoreFromJournal(journal, contextLabel) {
  console.error(`\ninstall-bundle: RESTORING original state (${contextLabel}) from ${journal.backupDir}`);
  const ordered = [...journal.files].sort((a, b) => {
    // restore quality-gate.mjs last
    const qg = "tools/quality-gate.mjs";
    if (a.target === qg) return 1;
    if (b.target === qg) return -1;
    return 0;
  });
  const failures = [];
  for (const file of ordered) {
    const destAbs = join(root, file.target);
    try {
      const backup = readFileSync(file.backup);
      if (sha256(backup) !== file.originalSha256) {
        failures.push(`${file.target}: BACKUP is corrupt (sha mismatch); refusing to restore from it`);
        continue;
      }
      atomicWrite(destAbs, backup);
      try { chmodSync(destAbs, file.originalMode); } catch { /* mode restore best effort (win32) */ }
      const after = sha256(readFileSync(destAbs));
      if (after !== file.originalSha256) failures.push(`${file.target}: restored bytes do not match the recorded original`);
      else console.error(`  restored ${file.target}`);
    } catch (error) {
      failures.push(`${file.target}: ${error.message}`);
    }
  }
  return failures.length ? { ok: false, failures } : { ok: true };
}

function finalizeRolledBack(journal) {
  // Every file verified byte-identical to its original: safe to drop the journal and backups.
  try { rmSync(journal.backupDir, { recursive: true, force: true }); } catch { /* best effort */ }
  try { rmSync(JOURNAL_PATH, { force: true }); } catch { /* best effort */ }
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

// ---- startup: recover any leftover journal from a previous, abruptly-killed run BEFORE anything else ----
const leftover = readJournal();
if (leftover) {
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
if (!existsSync(gitDir)) die(".git directory not found; run this from a git working tree (the journal/backups live under .git).");

// Step 1 — verify. No file is touched unless this passes.
console.log("install-bundle: [1/5] verifying bundle (reviewed commit, clean tree, manifest)...");
const verify = spawnSync(process.execPath, [join(proposedDir, "verify-bundle.mjs"), reviewedSha], { stdio: "inherit", cwd: root });
if (verify.status !== 0) die("verify-bundle failed; nothing was installed. Resolve the failures above and retry.");

// Step 2 — capture originals + backups + journal, all under .git, BEFORE the first write.
const nonce = randomBytes(24).toString("hex");
const backupDir = join(gitDir, `datapulse-bundle-backups-${nonce}`);
mkdirSync(backupDir, { recursive: true });
console.log(`install-bundle: [2/5] journaling originals + backups under ${backupDir}`);
const journalFiles = [];
for (const [, target] of FILES) {
  const abs = join(root, target);
  const original = readFileSync(abs);
  const stat = statSync(abs);
  const backup = join(backupDir, basename(target));
  atomicWrite(backup, original);
  journalFiles.push({ target, backup, originalSha256: sha256(original), originalMode: stat.mode, installed: false });
}
const journal = { nonce, phase: "installing", backupDir, startedAt: new Date().toISOString(), files: journalFiles };
writeJournal(journal); // durable point-of-no-partial: from here, any exit path restores from this journal

// Signal handlers: idempotent rollback of THIS transaction.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.error(`\ninstall-bundle: ${signal} received — rolling back the open transaction`);
    rollback(readJournal() ?? journal, `${signal} during install`);
  });
}

// Step 3 — atomically install each proposed file over its active target (quality-gate FIRST).
try {
  console.log("install-bundle: [3/5] atomically installing 5 files (quality-gate first)...");
  for (let i = 0; i < FILES.length; i++) {
    const [src, target] = FILES[i];
    atomicWrite(join(root, target), readFileSync(join(proposedDir, src)));
    journal.files[i].installed = true;
    writeJournal(journal);
    console.log(`  installed ${src} -> ${target}`);
    if (FAULT === `crash-after-copy-${i}`) {
      console.error(`install-bundle: [TEST] simulating abrupt termination after copying ${target} (leaving an open journal)`);
      process.exit(137);
    }
  }
} catch (error) {
  rollback(readJournal() ?? journal, `copy failed: ${error.message}`);
}

// Step 4 — post-verify with the transaction nonce (the only invocation allowed to pass while the journal is open).
console.log("install-bundle: [4/5] post-verify: running the freshly-installed tools/quality-gate.mjs (with transaction nonce)...");
writeJournal({ ...journal, phase: "verifying" });
const gate = spawnSync(process.execPath, [join(root, "tools", "quality-gate.mjs")], {
  stdio: "inherit",
  cwd: root,
  env: { ...process.env, INSTALL_TX_NONCE: nonce },
});
if (gate.status !== 0) rollback(readJournal() ?? journal, "post-install quality-gate.mjs was not green");

// Step 5 — commit: drop the journal + backups.
finalizeRolledBack(journal); // (same cleanup: remove journal + backups now that the transaction is committed)
console.log(`\ninstall-bundle: [5/5] SUCCESS — bundle installed atomically and quality-gate is green.`);
console.log("Next: run `node tools/full-gate.mjs` for the full mandatory-stage proof (probes, upgrade, e2e + numeric-corpus receipt), then commit the installed files.");
