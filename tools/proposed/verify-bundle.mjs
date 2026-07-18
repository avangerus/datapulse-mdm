// Pre-install integrity check for a human installing the audit-6 poka-yoke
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
//  3. (Audit-6, requirement 8) `git rev-parse HEAD` equals an EXPECTED
//     reviewed commit SHA passed as argv[2]. A human review happens
//     out-of-band (outside this repo/tooling); that review is only meaningful
//     if the bundle is installed at the EXACT commit that was reviewed — not
//     "whatever HEAD happens to be right now". Without a valid 40-hex-char
//     SHA argument, or with one that does not match HEAD, this refuses to
//     proceed. This is intentionally independent of check 1 (git-clean): a
//     clean tree at the WRONG commit is still not what was reviewed.
//
// This file cannot literally embed the sha256 of its OWN bytes (a value that
// changes the bytes whose hash it records is not a fixed point). Its own
// manifest entry is instead the hash of its source with that one entry's
// value canonicalised to a fixed placeholder before hashing — computed the
// same way here at verify time as it was when the manifest was generated, so
// the check is still a real integrity check of everything else in this file
// (including the MANIFEST's structure, the other eight hashes, and all the
// logic below), just not of the literal digest string itself.
//
// Usage: node tools/proposed/verify-bundle.mjs <expected-HEAD-sha>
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
  "full-gate.mjs": "e975f6959e5dd3aefefa94e6cb4535117f6b0aae2b5c7bdf2e0ef62de9e79df6",
  "full-gate-runner.mjs": "f11eed7dffb1b0fb034951d97ad77bc930e8e57e62634e56a270303f874ce0ee",
  "quality-gate.mjs": "e90150383bb8e1a4a1e74074793242d34fa09c74ace0d37531fa4de1891dbc36",
  "pre-tool.mjs": "780f74dd311133acadf04db963c9f2fff33243683179b6bdf6334ea01df8ad41",
  "settings.json": "b5e65b7cb8c4231d00324bfac35200fbc5f85ef7d6a255ab96381c5248d6f183",
  "README.md": "b9c3baf052ffec425860c9ffd4b45609cb0ee660aaf95d294832372f70eb44b1",
  "e2e-phase1.mjs": "fcb07d95e5212999cf36371e1fcf088a9b302985a3a25554357d42c6beab90e9",
  "install-bundle.mjs": "046428f386f8a2fc3c765f8ea0ea0003f854b827039556d1e289dfa033ecb829",
  [SELF_NAME]: "adb2835cf6222e11c7f45b1ab2b28e73adde86150cd25758c12f2f7d380aa65c",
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

// Audit-6, requirement 8: the human installer must pass the reviewed commit
// SHA (out-of-band reviewed, e.g. approved in a PR or a signed-off note) and
// this must equal `git rev-parse HEAD` right now. This is deliberately a
// separate, mandatory check from checkGitClean(): a clean tree sitting on a
// commit that was never reviewed is not safe to install from either.
function checkReviewedCommit() {
  const expected = process.argv[2];
  if (!expected) {
    console.error("FAIL reviewed-commit: no reviewed commit SHA supplied.");
    console.error("       Usage: node tools/proposed/verify-bundle.mjs <expected-HEAD-sha>");
    console.error("       <expected-HEAD-sha> must be the exact commit a human reviewed out-of-band.");
    failed = true;
    return;
  }
  if (!/^[0-9a-f]{40}$/i.test(expected)) {
    console.error(`FAIL reviewed-commit: "${expected}" is not a full 40-hex-character git commit SHA.`);
    failed = true;
    return;
  }
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  if (result.error || result.status !== 0) {
    console.error(`FAIL reviewed-commit: could not run "git rev-parse HEAD" (${result.error?.message ?? result.stderr})`);
    failed = true;
    return;
  }
  const actual = result.stdout.trim();
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    console.error("FAIL reviewed-commit: HEAD does not match the reviewed commit; refusing to install.");
    console.error(`       reviewed (expected) : ${expected}`);
    console.error(`       HEAD (actual)       : ${actual}`);
    failed = true;
  } else {
    console.log(`PASS reviewed-commit: HEAD matches the reviewed commit ${actual}`);
  }
}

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

checkReviewedCommit();
checkGitClean();
checkManifest();

if (failed) {
  console.error("\nverify-bundle: FAILED — do NOT install this bundle; resolve the failures above first.");
  process.exit(1);
}
console.log("\nverify-bundle: all checks passed. Safe to install — see tools/proposed/README.md for the copy steps.");
