// P2-I5 — the HEAVY release NFR & security gate, separate from the standard full-gate by the same
// frozen owner decision that split the release/DR gate out: fast mandatory checks stay in
// tools/full-gate.mjs, and the multi-hour certification lives here.
//
// It orchestrates, in an order chosen so a cheap failure stops the expensive work:
//
//   1. supply-chain      — inventory, licenses, vulnerabilities, container posture, secrets (no stack)
//   2. fixture verify    — the scaled multi-domain corpus is present and internally consistent
//   3. security matrix   — the live attack matrix with zero side effects
//   4. concurrency       — hot concurrent writes of the real product
//   5. workload load     — mixed production-path load inside the declared envelope
//   6. browser envelope  — technical measurements of the workplace on the scaled corpus
//   7. chaos             — saturation and dependency faults with real alert delivery
//   8. workload soak     — sustained phase, last because it is the longest
//
// Preconditions are CHECKED, never assumed: docker available, the certification stack up, and a
// corpus already built. Preparation (deliberately not done here, because rebuilding a corpus inside
// a gate would hide hours of work behind a single verdict):
//
//   node tools/nfr-stack.mjs up
//   node tools/nfr-stack.mjs cadence seed
//   node tools/nfr-fixture.mjs build
//   node tools/nfr-stack.mjs cadence measured
//
// Usage: node tools/release-nfr-gate.mjs [--skip-soak]
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { PROJECT, ROOT, profileSummary } from "./nfr/profile.mjs";
import { writeEvidence } from "./nfr/measure.mjs";

const SKIP_SOAK = process.argv.includes("--skip-soak");

function die(message) { process.stderr.write(`[release-nfr-gate] ERROR: ${message}\n`); process.exit(1); }
function log(message) { process.stdout.write(`[release-nfr-gate] ${message}\n`); }

const docker = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
if (docker.status !== 0) die("docker недоступен");

const running = spawnSync("docker", ["ps", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", "{{.Names}}"], { encoding: "utf8" });
const containers = (running.stdout ?? "").trim().split("\n").filter(Boolean);
if (!containers.some((n) => n.includes("-application-"))) {
  die(`сертификационный стенд ${PROJECT} не поднят — сначала: node tools/nfr-stack.mjs up`);
}

const suites = [
  { name: "supply-chain", path: "tools/nfr-supply-chain.mjs", args: [] },
  { name: "fixture-verify", path: "tools/nfr-fixture.mjs", args: ["verify"] },
  { name: "security-matrix", path: "tools/nfr-security-matrix.mjs", args: [] },
  { name: "concurrency", path: "tools/nfr-concurrency.mjs", args: [] },
  { name: "workload-load", path: "tools/nfr-workload.mjs", args: ["load"] },
  { name: "browser-envelope", path: "tools/nfr-browser-envelope.mjs", args: [] },
  // Soak before chaos: the soak is non-destructive and must be measured on an undisturbed stack,
  // and running the destructive suite last means a chaos failure still leaves a complete set of
  // measurements behind instead of cutting the longest one off.
  ...(SKIP_SOAK ? [] : [{ name: "workload-soak", path: "tools/nfr-workload.mjs", args: ["soak"] }]),
  { name: "chaos", path: "tools/nfr-chaos.mjs", args: [] },
];

const startedAt = Date.now();
const results = [];
for (const suite of suites) {
  log(`==== ${suite.name} ====`);
  const t0 = Date.now();
  const run = spawnSync(process.execPath, [join(ROOT, suite.path), ...suite.args], { cwd: ROOT, stdio: "inherit" });
  const durationS = Math.round((Date.now() - t0) / 1000);
  const passed = run.status === 0;
  results.push({ suite: suite.name, passed, durationS, exit: run.status });
  log(`==== ${suite.name}: ${passed ? "PASS" : `FAIL (exit ${run.status})`} за ${durationS}s ====`);
  // A red cheap suite makes the expensive ones meaningless; stopping keeps the verdict honest and
  // the evidence small enough to read.
  if (!passed) break;
}

const allPassed = results.length === suites.length && results.every((r) => r.passed);
const evidence = {
  verdict: allPassed ? "PASS" : "FAIL",
  startedAt: new Date(startedAt).toISOString(),
  totalSeconds: Math.round((Date.now() - startedAt) / 1000),
  skipSoak: SKIP_SOAK,
  profile: profileSummary(),
  results,
};
const path = writeEvidence("release-nfr-gate", evidence);
log(`evidence: ${path}`);
process.stdout.write(`\nRELEASE-NFR GATE: ${allPassed ? "ALL PASS" : "FAIL"} (${evidence.totalSeconds}s, ${results.filter((r) => r.passed).length}/${suites.length} суит)\n`);
process.exitCode = allPassed ? 0 : 1;
