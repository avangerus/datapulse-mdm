// Pre-install integrity check for a human installing the proposed poka-yoke
// bundle from tools/proposed/. The installer imports verifyBundle() so the
// verifier can seal a byte-checked source snapshot before any active target is
// written; it never verifies one read of a proposed source and later copies a
// second read of that mutable path.
//
// Usage: node tools/proposed/verify-bundle.mjs <expected-HEAD-sha>
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..", "..");
const proposedDir = resolve(import.meta.dirname);
const gitDir = join(root, ".git");
const SELF_NAME = "verify-bundle.mjs";

// sha256 of each proposed file this bundle covers, computed when the bundle
// was finalised. Regenerate all entries whenever any proposed bundle file
// changes. SELF_NAME is hashed after canonicalising only its own manifest value.
export const MANIFEST = {
  "full-gate.mjs": "9bded8f5848d3abc684cdd216aacdd832de7a82570af7e17b7d71887c8174c09",
  "full-gate-runner.mjs": "01347f59ed1332fe5666a3994bf46c7b6f67b5fb4414e9be05820210fb6fea55",
  "quality-gate.mjs": "1ef7cd6e0ea49f18e27fe4be61eacac9a747068f0941bc607a69b425d3d72b5b",
  "delivery-v0030-upgrade.mjs": "d0e327f9f7b9fddabc52447fedf281b23b607f40a42ba3e7137bd52c5a6ef490",
  "delivery-v0034-upgrade.mjs": "a73fe05ec02493b2343df9b8934923dc53702924aedb268df87fa615ba8ece87",
  "delivery-v0040-upgrade.mjs": "73b7b1f40d1b9dd456de21d58b381e33159e5cf85fda62561eb47fc6cd90050a",
  "ops-v0039-upgrade.mjs": "e98680a03617b9ef0d9c22106a53c116cf6b61ec2dfc9f32fa596abc66345269",
  "pre-tool.mjs": "0af0d45566bcf69a1240b92a1994edaef9c443b6bd59a3e5c083eb82ab4f2e09",
  "settings.json": "b5e65b7cb8c4231d00324bfac35200fbc5f85ef7d6a255ab96381c5248d6f183",
  "README.md": "fd08b1856c17f2e28683eabcc7bf43d3cd4720efccff4d41fa7d99d9abd2ce19",
  "e2e-phase1.mjs": "fcb07d95e5212999cf36371e1fcf088a9b302985a3a25554357d42c6beab90e9",
  "install-bundle.mjs": "abe939a3940fd42cf34979572fdcedb0506ccb02458200ee4b07bded7c698089",
  [SELF_NAME]: "8a2d500c4652cbda432e5162b0678b03ceaf86b98175cccb01e3ff6bec220776",
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function selfHash() {
  const raw = readFileSync(join(proposedDir, SELF_NAME), "utf8");
  const canonical = raw.replace(
    new RegExp(`(\\[SELF_NAME\\]:\\s*)"[0-9a-f]{64}"`),
    `$1"__SELF__"`,
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function checkReviewedCommit(expected) {
  if (!expected) return "no reviewed commit SHA supplied";
  if (!/^[0-9a-f]{40}$/i.test(expected)) return `"${expected}" is not a full 40-hex-character git commit SHA`;
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  if (result.error || result.status !== 0) return `could not run \"git rev-parse HEAD\" (${result.error?.message ?? result.stderr})`;
  const actual = result.stdout.trim();
  if (actual.toLowerCase() !== expected.toLowerCase()) return `HEAD does not match reviewed commit (reviewed=${expected}, actual=${actual})`;
  console.log(`PASS reviewed-commit: HEAD matches the reviewed commit ${actual}`);
  return null;
}

function checkGitClean() {
  const result = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  if (result.error || result.status !== 0) return `could not run \"git status --porcelain\" (${result.error?.message ?? result.stderr})`;
  const dirty = result.stdout.trim();
  if (dirty) return `working tree is NOT clean at HEAD:\n${dirty.split("\n").map((line) => `    ${line}`).join("\n")}`;
  console.log("PASS git-clean: working tree is clean at HEAD");
  return null;
}

function assertSnapshotPath(snapshotDir) {
  const absolute = resolve(snapshotDir);
  const rel = relative(gitDir, absolute);
  if (!rel || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || existsSync(absolute)) {
    throw new Error("snapshot directory must be a new, non-.git-root directory under .git");
  }
  return absolute;
}

function writeSnapshotFile(snapshotDir, name, bytes, expected) {
  const dest = join(snapshotDir, name);
  const fd = openSync(dest, "wx");
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const copied = readFileSync(dest);
  if (sha256(copied) !== expected) throw new Error(`${name}: sealed snapshot bytes do not match the checked manifest hash`);
}

// Verifies each source read and, when snapshotDir is supplied, seals THAT exact
// buffer under .git. install-bundle then re-hashes the snapshot buffer immediately
// before atomicWrite, so the copied bytes equal the checked manifest bytes even if
// tools/proposed changes after this function returns.
export function verifyBundle({ reviewedSha, snapshotDir } = {}) {
  let failed = false;
  const reviewedFailure = checkReviewedCommit(reviewedSha);
  if (reviewedFailure) { console.error(`FAIL reviewed-commit: ${reviewedFailure}`); failed = true; }
  const cleanFailure = checkGitClean();
  if (cleanFailure) { console.error(`FAIL git-clean: ${cleanFailure}`); failed = true; }

  let sealedDir;
  if (snapshotDir) {
    try {
      sealedDir = assertSnapshotPath(snapshotDir);
      mkdirSync(sealedDir);
    } catch (error) {
      console.error(`FAIL source-snapshot: ${error.message}`);
      failed = true;
    }
  }

  const entries = Object.entries(MANIFEST);
  console.log(`\nBundle checklist (${entries.length} files):`);
  for (const [name, expected] of entries) {
    try {
      const bytes = readFileSync(join(proposedDir, name));
      const actual = name === SELF_NAME ? selfHash() : sha256(bytes);
      if (actual !== expected) {
        console.error(`  [FAIL] ${name}\n         expected sha256 ${expected}\n         actual   sha256 ${actual}`);
        failed = true;
        continue;
      }
      // SELF_NAME's manifest value deliberately hashes a canonicalised source,
      // while the snapshot preserves its literal bytes for audit. It is never an
      // installed target; every installed source uses the literal manifest hash.
      if (sealedDir) writeSnapshotFile(sealedDir, name, bytes, name === SELF_NAME ? sha256(bytes) : expected);
      console.log(`  [OK]   ${name}  sha256=${actual}`);
    } catch (error) {
      console.error(`  [FAIL] ${name}: unreadable or unsealable (${error.message})`);
      failed = true;
    }
  }

  if (failed) {
    if (sealedDir) rmSync(sealedDir, { recursive: true, force: true });
    console.error("\nverify-bundle: FAILED — do NOT install this bundle; resolve the failures above first.");
    return { ok: false };
  }
  if (sealedDir) console.log(`\nPASS source-snapshot: sealed checked source bytes at ${sealedDir}`);
  console.log("\nverify-bundle: all checks passed. Safe to install — see tools/proposed/README.md for the transaction.");
  return { ok: true, snapshotDir: sealedDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!verifyBundle({ reviewedSha: process.argv[2] }).ok) process.exit(1);
}
