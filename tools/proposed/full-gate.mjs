// PROPOSED replacement for tools/full-gate.mjs — the MINIMAL EXTERNAL TRUST ROOT
// (frozen; requires a manual, out-of-band copy by a human: the agent cannot
// modify its own poka-yoke).
//
// P3-I3-S3a-C4. This file is the canonical `node tools/full-gate.mjs` entrypoint
// that the Stop hook, a human and the Bash allowlist invoke. It is deliberately
// TINY and does exactly four things, in order, and NOTHING else:
//
//   1. read the EXACT bytes of the inner runner tools/full-gate-runner.mjs;
//   2. sha256 those bytes and compare to RUNNER_SHA256 — a reviewed pin baked
//      into THESE reviewed, frozen, manifest-hashed root bytes (not a sidecar,
//      env var, or the runner's own output);
//   3. spawn that SAME file (verify-path ≡ exec-path — the bytes hashed are the
//      bytes run, same path, no substitution window inside this process) ONLY
//      when the hash matches;
//   4. emit the single canonical acceptance token "ALL QUALITY GATES PASSED"
//      IFF the hash matched AND that spawn exited 0.
//
// Why the split (the C4 blocker). The inner runner is the OBSERVER of the
// child-proof stages. When the observer was ALSO the invoked entrypoint, a
// mutated observer could dead-code its own stdout capture, fabricate the
// observation line and forge the child receipt in-process, and still self-accept
// — verify-capability and forge-capability lived in the same mutable process, so
// the structural tripwires and the symmetric-MAC receipt were not a boundary.
// Splitting the entrypoint from the observer restores the boundary: ANY byte
// change to the runner (including a dead-code/fabrication mutant that would still
// satisfy every structural regex) changes its hash, so THIS root refuses to run
// it — the faking logic never executes. The runner cannot forge acceptance
// because it cannot emit this token, and it cannot silence this root because it
// cannot rewrite the root's pinned bytes.
//
// This root is an explicitly named TRUST ANCHOR. It does NOT try to prove its own
// honesty and runs no gate/stage/observation of its own — there is nothing here
// to trick. Its authority is external and honestly bounded:
//   * inner runner / quality-gate / a child probe changed  -> the hash mismatch
//     below (or quality-gate's runtime observation) goes RED;
//   * this root changed BEFORE install                     -> verify-bundle
//     MANIFEST mismatch (this file is hashed there) RED;
//   * this root changed AFTER install by an agent tool      -> the live pre-tool
//     hook DENYs the Edit/Write/Bash write (this path is frozen);
//   * a user with OS access who can rewrite this root, the pre-tool hook AND the
//     installer simultaneously is OUTSIDE the in-repo threat model — no in-repo
//     artifact can anchor against its own filesystem owner.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const RUNNER_REL = "tools/full-gate-runner.mjs";
const RUNNER_PATH = join(root, "tools", "full-gate-runner.mjs");

// Reviewed sha256 of the exact inner-runner bytes this root is permitted to run.
// Pinned in these reviewed root bytes; regenerated (and re-reviewed) only when the
// runner itself is intentionally changed and re-reviewed. quality-gate re-derives
// the runner's actual sha256 and asserts it equals THIS pin; verify-bundle's
// MANIFEST independently records the same runner sha for the pre-install check.
const RUNNER_SHA256 = "4846103ebfb6cabf5ee329807f1e064be7adc6f43a2159ec7cd1afd618af4b62";

const startedAt = Date.now();

// (1)+(2): read the exact bytes we will run and gate on the reviewed pin. There is
// no self-attestation and no fallback — an unreadable or mismatched runner is RED.
let runnerBytes;
try {
  runnerBytes = readFileSync(RUNNER_PATH);
} catch (error) {
  process.stderr.write(`\nFULL GATE ROOT: cannot read the inner runner ${RUNNER_REL} (${error.message}); refusing to run.\n`);
  process.exit(1);
}
const actualSha = createHash("sha256").update(runnerBytes).digest("hex");
if (actualSha !== RUNNER_SHA256) {
  process.stderr.write(`\nFULL GATE ROOT: inner runner ${RUNNER_REL} does not match the reviewed pin; refusing to run.\n`);
  process.stderr.write(`       expected sha256 ${RUNNER_SHA256}\n`);
  process.stderr.write(`       actual   sha256 ${actualSha}\n`);
  process.exit(1);
}
process.stdout.write(`[full-gate] trust-root: inner runner ${RUNNER_REL} matches the reviewed pin (sha256=${actualSha}); spawning it.\n`);

// (3): spawn the SAME file whose bytes were just verified. This is the only
// component permitted to run the runner on a canonical path.
const result = spawnSync(process.execPath, [RUNNER_PATH], { stdio: "inherit", cwd: root });
if (result.error) {
  process.stderr.write(`\nFULL GATE ROOT: inner runner failed to start (${result.error.message}).\n`);
  process.exit(1);
}
if (result.status !== 0) {
  process.stderr.write(`\nFULL GATE ROOT: inner runner exited ${result.status ?? `(signal ${result.signal})`}; NOT emitting the canonical acceptance.\n`);
  process.exit(result.status === 0 ? 1 : (result.status ?? 1));
}

// (4): both conditions held (reviewed-pin match AND this exact spawn exited 0), so
// this root — and only this root — emits the single canonical acceptance token.
process.stdout.write(`\nALL QUALITY GATES PASSED (${Math.round((Date.now() - startedAt) / 1000)}s)\n`);
// P3-I3-S3b/S3c: in release mode (FULL_GATE_RELEASE=1) the runner also ran the MANDATORY 100k capacity
// stage; since that stage's child-proof receipt was verified before the runner exited 0, this root emits
// an ADDITIONAL, machine-distinguishable release token. A standard run never prints it, so a standard PASS
// is never mistaken for a release certification.
if (process.env.FULL_GATE_RELEASE === "1") {
  process.stdout.write(`RELEASE CAPACITY CERTIFIED (100k envelope + bounded-GC retention)\n`);
}
