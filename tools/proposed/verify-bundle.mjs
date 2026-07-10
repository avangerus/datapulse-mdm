// Pre-install integrity check for a human installing the audit-5 poka-yoke
// bundle from tools/proposed/. Run this BEFORE copying any proposed file over
// its active counterpart (see tools/proposed/README.md for the copy steps).
//
// Checks:
//  1. `git status --porcelain` at HEAD is empty (no uncommitted changes) —
//     installing over a dirty tree makes the install unauditable and
//     unreversible (you couldn't tell "pre-install local edits" apart from
//     "the bundle itself" in a later `git diff`).
//  2. Every file in tools/proposed/ that this bundle covers has a sha256 that
//     matches the MANIFEST embedded below, computed and pinned at the moment
//     this bundle was finalised and reviewed. A mismatch means a proposed
//     file was edited after review/hashing — the bundle must be re-reviewed
//     (and this manifest regenerated) before installing.
//
// This file cannot literally embed the sha256 of its OWN bytes (a value that
// changes the bytes whose hash it records is not a fixed point). Its own
// manifest entry is instead the hash of its source with that one entry's
// value canonicalised to a fixed placeholder before hashing — computed the
// same way here at verify time as it was when the manifest was generated, so
// the check is still a real integrity check of everything else in this file
// (including the MANIFEST's structure, the other five hashes, and all the
// logic below), just not of the literal digest string itself.
//
// Usage: node tools/proposed/verify-bundle.mjs
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..", "..");
const proposedDir = resolve(import.meta.dirname);
const SELF_NAME = "verify-bundle.mjs";

// sha256 of each proposed file this bundle covers, computed when the bundle
// was finalised. Regenerate whenever ANY proposed file changes by re-running
// this script's sibling generator inline (see "regenerate" note below) —
// there is no separate generator script; the values below were computed with
// the same sha256Of/selfHash functions this file uses to verify them.
const MANIFEST = {
  "full-gate.mjs": "cb267685ae4d72d46862b86676052e83034672823c0a64d2243a20744497f2fe",
  "quality-gate.mjs": "e426dbf22f60cca1c531a064677aebb1c8a16d622e008367e19f6415a9e64e1f",
  "pre-tool.mjs": "a4400dd4ab373dd0837fad68d593984d6e260b57b086f342a7138c3da435a27d",
  "settings.json": "b5e65b7cb8c4231d00324bfac35200fbc5f85ef7d6a255ab96381c5248d6f183",
  "README.md": "e6de6ffa65985db1949497e319e7a336cb17c1afb0a5a0979298cb1661126268",
  [SELF_NAME]: "0c41ac646b612591acc9fac7157008c26fcff4bdf35dc829785ddca937ec132a",
};

function sha256Of(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// Canonicalise this file's own source by blanking out its own manifest entry
// (whatever value currently sits there) to a fixed placeholder, so hashing
// the result is a stable fixed point regardless of what digest is embedded.
function selfHash() {
  const raw = readFileSync(join(proposedDir, SELF_NAME), "utf8");
  const canonical = raw.replace(
    new RegExp(`(\\[SELF_NAME\\]:\\s*)"[0-9a-f]{64}"`),
    `$1"__SELF__"`,
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

let failed = false;

function checkGitClean() {
  const result = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  if (result.error || result.status !== 0) {
    console.error(`FAIL git-clean: could not run "git status --porcelain" (${result.error?.message ?? result.stderr})`);
    failed = true;
    return;
  }
  const dirty = result.stdout.trim();
  if (dirty) {
    console.error("FAIL git-clean: working tree is NOT clean at HEAD; commit or stash before installing:");
    for (const line of dirty.split("\n")) console.error(`    ${line}`);
    failed = true;
  } else {
    console.log("PASS git-clean: working tree is clean at HEAD");
  }
}

function checkManifest() {
  const entries = Object.entries(MANIFEST);
  console.log(`\nBundle checklist (${entries.length} files):`);
  for (const [name, expected] of entries) {
    let actual;
    try {
      actual = name === SELF_NAME ? selfHash() : sha256Of(join(proposedDir, name));
    } catch (error) {
      console.error(`  [FAIL] ${name}: unreadable (${error.message})`);
      failed = true;
      continue;
    }
    if (actual !== expected) {
      console.error(`  [FAIL] ${name}`);
      console.error(`         expected sha256 ${expected}`);
      console.error(`         actual   sha256 ${actual}`);
      failed = true;
    } else {
      console.log(`  [OK]   ${name}  sha256=${actual}`);
    }
  }
}

checkGitClean();
checkManifest();

if (failed) {
  console.error("\nverify-bundle: FAILED — do NOT install this bundle; resolve the failures above first.");
  process.exit(1);
}
console.log("\nverify-bundle: all checks passed. Safe to install — see tools/proposed/README.md for the copy steps.");
