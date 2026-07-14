// P3-I2-R9: ONE verifiable, fail-closed human-install operation for the frozen poka-yoke bundle.
//
// A sequence of `copy` commands is NOT atomic: an interruption after copying some files leaves the active gate
// in a half-installed, inconsistent state. This installer makes the operation all-or-nothing:
//
//   1. verify: runs tools/proposed/verify-bundle.mjs <reviewed-HEAD-sha> (reviewed-commit == HEAD, clean tree,
//      manifest sha match). If it fails, NOTHING is touched.
//   2. backup: copies every active target file to a fresh backup directory.
//   3. install: copies all five proposed files over their active targets.
//   4. post-verify: runs the freshly-installed tools/quality-gate.mjs. It must exit 0 (all gates green,
//      including HOOK_INTEGRITY, MANDATORY_STAGES and NUMERIC_BOUNDARY).
//   5. rollback: if install or post-verify fails (or anything throws), every target is restored from its
//      backup, so a failed or interrupted install never leaves a partially-installed gate.
//
// Run by a human, OUTSIDE Claude Code (the agent cannot write the frozen targets; this script is not itself a
// frozen file, but it writes them). Usage:
//
//   node tools/proposed/install-bundle.mjs <reviewed-HEAD-sha>
//
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const proposedDir = resolve(import.meta.dirname);
const root = resolve(proposedDir, "..", "..");

// proposed source file (in tools/proposed/) -> active target (repo-relative).
const FILES = [
  ["settings.json", ".claude/settings.json"],
  ["pre-tool.mjs", ".claude/hooks/pre-tool.mjs"],
  ["full-gate.mjs", "tools/full-gate.mjs"],
  ["quality-gate.mjs", "tools/quality-gate.mjs"],
  ["e2e-phase1.mjs", "tools/e2e-phase1.mjs"],
];

function die(message) {
  console.error(`\ninstall-bundle: ${message}`);
  process.exit(1);
}

const reviewedSha = process.argv[2];
if (!reviewedSha) {
  die("usage: node tools/proposed/install-bundle.mjs <reviewed-HEAD-sha>  (the exact commit a human reviewed out-of-band)");
}

// Step 1 — verify. No file is touched unless this passes.
console.log("install-bundle: [1/4] verifying bundle (reviewed commit, clean tree, manifest)...");
const verify = spawnSync(process.execPath, [join(proposedDir, "verify-bundle.mjs"), reviewedSha], { stdio: "inherit", cwd: root });
if (verify.status !== 0) {
  die("verify-bundle failed; nothing was installed. Resolve the failures above and retry.");
}

// Step 2 — backup every active target.
const backupDir = mkdtempSync(join(tmpdir(), "datapulse-bundle-backup-"));
console.log(`install-bundle: [2/4] backing up active targets to ${backupDir}`);
const backups = [];
for (const [, target] of FILES) {
  const abs = join(root, target);
  const backup = join(backupDir, basename(target) + "." + backups.length);
  copyFileSync(abs, backup);
  backups.push([backup, abs]);
}

function rollback(reason) {
  console.error(`\ninstall-bundle: ROLLBACK (${reason}) — restoring active targets from ${backupDir}`);
  for (const [backup, abs] of backups) {
    try { copyFileSync(backup, abs); } catch (error) { console.error(`  failed to restore ${abs}: ${error.message}`); }
  }
  console.error("install-bundle: rollback complete; the active gate is unchanged from before this run.");
  process.exit(1);
}

// Step 3 — install all five, then step 4 — post-verify. Any failure rolls the WHOLE set back.
try {
  console.log("install-bundle: [3/4] installing 5 files...");
  for (const [src, target] of FILES) {
    copyFileSync(join(proposedDir, src), join(root, target));
    console.log(`  installed ${src} -> ${target}`);
  }
} catch (error) {
  rollback(`copy failed: ${error.message}`);
}

console.log("install-bundle: [4/4] post-verify: running the freshly-installed tools/quality-gate.mjs...");
const gate = spawnSync(process.execPath, [join(root, "tools", "quality-gate.mjs")], { stdio: "inherit", cwd: root });
if (gate.status !== 0) {
  rollback("post-install quality-gate.mjs was not green");
}

console.log(`\ninstall-bundle: SUCCESS — bundle installed and quality-gate is green. Backups kept at ${backupDir}`);
console.log("Next: run `node tools/full-gate.mjs` for the full mandatory-stage proof, then commit the installed files.");
