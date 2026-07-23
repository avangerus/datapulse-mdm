// P2-I4 — the HEAVY release/DR gate (separate from the standard full-gate by design: frozen
// owner decision splits "fast mandatory checks" from "heavy clean-host restore + operational
// drill"). Runs, sequentially and fail-fast-visible:
//
//   1. tools/ops-observability-acceptance.mjs — disposable full stack; every operational
//      signal proven with a distinguishing fault and a REAL webhook FIRING -> RESOLVED cycle;
//   2. tools/dr-restore-acceptance.mjs — encrypted backup of the populated staging source,
//      fail-closed negatives, clean-host + same-host restores with a byte-identical inventory
//      oracle and measured RPO/RTO.
//
// Preconditions (checked, not assumed): docker up, the staging stack running, the staging env
// present. Both suites are self-contained (own projects/volumes/secrets) and tear themselves
// down; this gate only orchestrates and records the combined verdict + durations as evidence.
//
// Usage: node tools/release-dr-gate.mjs        (expect ~60-75 minutes)
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { ENV_FILE } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");

function die(message) { process.stderr.write(`[release-dr-gate] ERROR: ${message}\n`); process.exit(1); }
function log(message) { process.stdout.write(`[release-dr-gate] ${message}\n`); }

if (!existsSync(ENV_FILE)) die(`staging env ${ENV_FILE} missing — the DR drill needs the populated staging source`);
const stagingUp = spawnSync("docker", ["ps", "--filter", "name=datapulse-staging-database-1", "--format", "{{.Status}}"], { encoding: "utf8" });
if (!/Up/.test(stagingUp.stdout ?? "")) die("the staging stack is not running — bring it up first (node tools/staging.mjs up)");

const suites = [
  { name: "ops-observability-acceptance", path: "tools/ops-observability-acceptance.mjs" },
  { name: "dr-restore-acceptance", path: "tools/dr-restore-acceptance.mjs" },
];

const startedAt = Date.now();
const results = [];
for (const suite of suites) {
  log(`==== ${suite.name} ====`);
  const t0 = Date.now();
  const run = spawnSync(process.execPath, [join(ROOT, suite.path)], { cwd: ROOT, stdio: "inherit" });
  const durationS = Math.round((Date.now() - t0) / 1000);
  const passed = run.status === 0;
  results.push({ suite: suite.name, passed, durationS });
  log(`==== ${suite.name}: ${passed ? "PASS" : `FAIL (exit ${run.status})`} in ${durationS}s ====`);
  if (!passed) break; // the second heavy suite is pointless on a red first one
}

const allPassed = results.length === suites.length && results.every((r) => r.passed);
const evidenceDir = join(homedir(), ".datapulse", "release-dr-evidence");
mkdirSync(evidenceDir, { recursive: true });
const evidence = {
  verdict: allPassed ? "PASS" : "FAIL",
  startedAt: new Date(startedAt).toISOString(),
  totalSeconds: Math.round((Date.now() - startedAt) / 1000),
  results,
};
const evidencePath = join(evidenceDir, `release-dr-gate-${new Date(startedAt).toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + "\n", "utf8");
log(`evidence written: ${evidencePath}`);
process.stdout.write(`\nRELEASE-DR GATE: ${allPassed ? "ALL PASS" : "FAIL"} (${evidence.totalSeconds}s)\n`);
process.exitCode = allPassed ? 0 : 1;
