// PROPOSED replacement for .claude/hooks/pre-tool.mjs (frozen; requires a manual,
// out-of-band copy by a human: the agent cannot modify its own poka-yoke).
//
// Installed location is .claude/hooks/pre-tool.mjs, so the repo root is derived
// from import.meta.dirname (NOT the process cwd) and every path decision is made
// against that root — an Edit issued with cwd=frontend can no longer dodge the
// migration / frozen-artifact checks.
//
// Frozen P0 set (Edit/Write denied; Bash write/exec denied): the Claude hooks and
// settings, the quality/full gate, the E2E scenario, verify-invariants, the
// checksum tool, the audit-5 role-aware probes, the generated contracts and the
// CI gate. checksums.json is append-only, proven by simulating the edit and
// diffing the parsed entries.
//
// Audit-5 hardening on top of the prior proposed version:
//  - Canonical path resolution: every candidate path is resolved with
//    fs.realpathSync when it exists (defeats a symlink/junction/`..` pointed at
//    a protected file) and case-folded on win32 (NTFS/ReFS are case-insensitive,
//    so `Tools\\Full-Gate.MJS` must not dodge the check).
//  - A relative path argument is checked against the protected set resolved from
//    BOTH the repo root and the hook's reported cwd, so neither basis alone can
//    be used to slip a relative path past the check.
//  - The Bash allowlist no longer special-cases ANY read-only form (cat, type,
//    head, tail, grep, rg, git diff/status/log/show, ...) for a command that
//    names a protected artifact: reading a protected file must go through the
//    Read tool. Only the EXEC form for the gate tools themselves survives
//    (quality-gate/full-gate/render-contracts/migration-checksum/probe-runner/
//    probe-concurrency), because the gate must still be runnable.
//  - tools/probes-v14.sql, tools/probe-runner.mjs and tools/probe-concurrency.mjs
//    are added to the protected set (Edit/Write) and to PROTECTED_NAME_PATTERN
//    (Bash), which routes any command mentioning them through the same
//    allowlist-or-deny logic that already protects the other gate tools.
//
// Audit-6 hardening on top of the above:
//  - tools/full-gate.mjs's cross-process lock file (a fixed, distinctive name,
//    `datapulse-full-gate.lock`, under the OS temp dir) is now protected too:
//    Edit/Write targeting its resolved OS-temp path is denied exactly like the
//    other frozen artifacts, and its filename is folded into
//    PROTECTED_NAME_PATTERN so any Bash command naming it (`>`, `tee`, `rm`,
//    `sed -i`, `cp`, `mv`, Set-Content, Remove-Item, ...) is denied unless it
//    is the allowlisted single-line gate-tool exec form (which never mentions
//    the lock file). The lock must be managed only by full-gate.mjs's own
//    acquire/release, never hand-edited or hand-deleted.
//
// Audit-7 hardening on top of the above:
//  - tools/probes-v15.sql and tools/probes-v16.sql (the successors to
//    tools/probes-v14.sql) are added to PROTECTED_PATHS and
//    PROTECTED_NAME_PATTERN, closing the gap where only v14 was frozen and a
//    newer probes file could be edited/replaced freely.
//  - canonicalize() now walks up to the NEAREST EXISTING ANCESTOR and
//    realpathSync's THAT when the exact target does not exist yet, then
//    re-appends the remaining path segments. The prior version fell back to
//    the syntactic resolve() output whenever the target itself didn't exist,
//    which meant a symlinked/junction ancestor directory was never resolved
//    for a not-yet-existing child path (e.g. `Write` creating a new file
//    inside a junction that points at a protected directory).
//  - Hardlink defense: for every protected file that currently exists, its
//    {dev, ino} identity is captured via statSync. isProtectedPath now also
//    treats a candidate path as protected when its OWN {dev, ino} matches one
//    of those captured identities, even though its canonical path string and
//    name are entirely unrelated to any PROTECTED_PATHS entry -- a hardlink
//    alias shares the same inode as the file it aliases, so a path-string
//    comparison alone cannot catch it.
//
// Audit-8 hardening on top of the above:
//  - tools/upgrade-probe.mjs (the migration-UPGRADE FROZEN ORACLE that proves a
//    populated V0015 database upgrades to V0016+V0017 safely) is added to
//    PROTECTED_PATHS and PROTECTED_NAME_PATTERN, exactly like the other
//    role-aware probe scripts.
//
// P3-I2-R8 hardening on top of the above:
//  - tools/numeric-boundary-corpus.mjs (the HTTP->Jackson->PostgreSQL numeric
//    fidelity corpus, made mandatory by being called from tools/e2e-phase1.mjs)
//    and tools/numeric-golden-vectors.json (its independent golden vectors) are
//    added to PROTECTED_PATHS and PROTECTED_NAME_PATTERN. Once the numeric gate
//    depends on them, neither the runner nor its vectors may be edited, weakened
//    or deleted by the agent — only an out-of-band human edit.
//
// P3-I3-S3a hardening on top of the above:
//  - tools/delivery-v0030-upgrade.mjs (the delivery retention/reclaim
//    populated-upgrade FROZEN ORACLE, a mandatory full-gate stage) and
//    tools/delivery-reference-consumer.mjs (the reference consumer whose
//    fail-closed byte-level/structural/start-window verification is
//    load-bearing delivery evidence — the S3a mutation battery proves each
//    check distinguishing) are added to PROTECTED_PATHS and
//    PROTECTED_NAME_PATTERN. Their canonical single-line `node tools/<name>.mjs`
//    execution forms join the Bash allowlist, exactly like probe-runner /
//    probe-concurrency. The staging-only S3a suites (delivery-s3a-acceptance,
//    delivery-s3a-mutation-battery) are deliberately NOT frozen and NOT
//    mandatory: they need a live Keycloak staging stack CI does not provide —
//    the same boundary the S1/S2 acceptance suites already sit on.
//
// P3-I3-S3a-C4 hardening on top of the above:
//  - tools/full-gate-runner.mjs (the inner runner that now carries the full-gate
//    orchestration + child-proof OBSERVER logic, spawned ONLY by the minimal
//    trust-root tools/full-gate.mjs) is added to PROTECTED_PATHS and
//    PROTECTED_NAME_PATTERN so the agent cannot Edit/Write/Bash-write it. It is
//    DELIBERATELY NOT added to the Bash exec allowlist: unlike the gate tools, the
//    runner is a child of the root, never a canonical human/CI/Stop entrypoint, so
//    any Bash command naming it fails closed. Only `node tools/full-gate.mjs` (the
//    root) stays runnable; the root spawns the runner via child_process, which no
//    textual hook sees.
//
// Honest limit (unfixable inside a textual hook): a command that never names the
// protected path (runtime string building, a self-written helper script) still
// bypasses it. Durable enforcement needs managed permissions / a protected branch
// with required CI + CODEOWNERS. Backups of frozen files must live OUTSIDE the repo.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let input;
try {
  input = JSON.parse(raw.replace(/^﻿/, "") || "{}");
} catch {
  process.stderr.write("Malformed hook input; failing closed.\n");
  process.exit(2);
}
const tool = input.tool_name ?? "";
const toolInput = input.tool_input ?? {};
const HOOK_ROOT = resolve(import.meta.dirname, "..", "..");
const cwd = input.cwd ?? process.cwd();
const IS_WINDOWS = process.platform === "win32";

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
}

// Frozen P0 artifacts. Every entry is resolved against HOOK_ROOT, so the check is
// independent of the process cwd.
const PROTECTED_PATHS = [
  "tools/quality-gate.mjs",
  "tools/full-gate.mjs",
  "tools/full-gate-runner.mjs",
  "tools/render-contracts.mjs",
  "tools/migration-checksum.mjs",
  "tools/e2e-phase1.mjs",
  "tools/probes-v14.sql",
  "tools/probes-v15.sql",
  "tools/probes-v16.sql",
  "tools/probe-runner.mjs",
  "tools/probe-concurrency.mjs",
  "tools/upgrade-probe.mjs",
  "tools/delivery-v0030-upgrade.mjs",
  "tools/delivery-v0034-upgrade.mjs",
  "tools/delivery-v0040-upgrade.mjs",
  "tools/delivery-reference-consumer.mjs",
  "tools/delivery-ack-gc-barrier.mjs",
  "tools/delivery-ack-recovery-barrier.mjs",
  "tools/delivery-bounded-gc-barrier.mjs",
  "tools/delivery-s3b-capacity.mjs",
  "tools/delivery-gate-proof-mutation-battery.mjs",
  "tools/numeric-boundary-corpus.mjs",
  "tools/numeric-golden-vectors.json",
  "database/verify-invariants.sql",
  ".github/workflows/quality-gates.yml",
  ".claude/settings.json",
  ".claude/hooks/pre-tool.mjs",
  ".claude/hooks/stop-gate.mjs",
  // P2-I4: promoted presentation/observability mandatory-stage oracles + the protected
  // operational scripts whose integrity the release/DR gate stands on (backup encryption,
  // fail-closed restore, fire->clear observability acceptance, populated DR oracle).
  "tools/presentation-s1-acceptance.mjs",
  "tools/presentation-s1-upgrade.mjs",
  "tools/ops-v0039-upgrade.mjs",
  "tools/backup.mjs",
  "tools/restore.mjs",
  "tools/ops-observability-acceptance.mjs",
  "tools/dr-restore-acceptance.mjs",
  "tools/release-dr-gate.mjs",
];
const PROTECTED_DIR_PREFIXES = [".claude/hooks/", "frontend/src/generated/"];
const CHECKSUMS_PATH = "database/migrations/checksums.json";
// Audit-6: the full-gate cross-process lock file's fixed, distinctive name.
// It lives under the OS temp dir (outside the repo), so it cannot be listed
// in PROTECTED_PATHS (which are resolved against HOOK_ROOT); it is instead
// resolved directly against tmpdir() below and folded into the Bash name
// pattern like every other frozen artifact.
const LOCK_FILE_NAME = "datapulse-full-gate.lock";
const PROTECTED_NAME_PATTERN = /(?:full-gate-runner\.mjs|quality-gate\.mjs|full-gate\.mjs|render-contracts\.mjs|migration-checksum\.mjs|e2e-phase1\.mjs|probe-runner\.mjs|probe-concurrency\.mjs|upgrade-probe\.mjs|delivery-v0030-upgrade\.mjs|delivery-v0034-upgrade\.mjs|delivery-v0040-upgrade\.mjs|delivery-reference-consumer\.mjs|delivery-ack-gc-barrier\.mjs|delivery-ack-recovery-barrier\.mjs|delivery-bounded-gc-barrier\.mjs|delivery-s3b-capacity\.mjs|delivery-gate-proof-mutation-battery\.mjs|numeric-boundary-corpus\.mjs|numeric-golden-vectors\.json|probes-v(?:14|15|16)\.sql|pre-tool\.mjs|stop-gate\.mjs|verify-invariants\.sql|quality-gates\.yml|settings\.json|checksums\.json|datapulse-full-gate\.lock|presentation-s1-acceptance\.mjs|presentation-s1-upgrade\.mjs|ops-v0039-upgrade\.mjs|backup\.mjs|restore\.mjs|ops-observability-acceptance\.mjs|dr-restore-acceptance\.mjs|release-dr-gate\.mjs)|\.claude[\\/]|frontend[\\/]src[\\/]generated/i;

// Normalise to forward slashes AFTER resolve() — on win32 resolve() emits
// backslashes, which would defeat the forward-slash path checks below.
const norm = (p) => p.replaceAll("\\", "/");

// Audit-7: when the exact target does not exist yet, walk up to the NEAREST
// EXISTING ANCESTOR, realpathSync THAT (resolving any symlink/junction on the
// ancestor itself), then re-append the remaining, not-yet-existing path
// segments. Without this, a symlinked/junction ancestor directory was never
// resolved for a not-yet-existing child (e.g. `Write` creating a brand-new
// file inside a junction that points at a protected directory) — the prior
// version fell all the way back to the syntactic resolve() output the moment
// the exact target was missing, which skipped realpath entirely.
function nearestExistingAncestorRealpath(absPath) {
  let current = absPath;
  const suffixParts = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return absPath; // reached the filesystem root; nothing exists
    suffixParts.unshift(basename(current));
    current = parent;
  }
  try {
    const real = realpathSync(current);
    return suffixParts.length ? join(real, ...suffixParts) : real;
  } catch {
    return absPath;
  }
}

// Canonicalise one absolute path: resolve symlinks/junctions/`..` when the
// target exists (fs.realpathSync) — or, when it does not, resolve the
// nearest existing ancestor instead (see nearestExistingAncestorRealpath) —
// then case-fold on win32 so a same-file path that only differs in case
// cannot dodge the protected-path check.
function canonicalize(absPath) {
  let resolved;
  try {
    resolved = realpathSync(absPath);
  } catch {
    resolved = nearestExistingAncestorRealpath(absPath);
  }
  let out = norm(resolved);
  if (IS_WINDOWS) out = out.toLowerCase();
  return out;
}

// Audit-7: hardlink defense. A hardlink is an independent directory entry
// that shares the SAME inode as the file it aliases — realpathSync on a
// hardlink returns the hardlink's own path (there is no symlink to resolve),
// so the canonical-string comparison in isProtectedPath cannot detect it. Any
// path whose {dev, ino} matches a protected file's captured identity must
// still be treated as protected, regardless of its own name or path.
function statIdentity(absPath) {
  try {
    const stats = statSync(absPath);
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return null; // does not exist (yet); nothing to alias
  }
}

// A relative path argument is ambiguous: it could be meant relative to the
// repo root or relative to whatever cwd the tool call carries. Resolve BOTH
// and canonicalise both, so neither basis alone can be used to slip a
// relative path past the protected-path check.
function canonicalCandidates(rawPath) {
  const value = String(rawPath ?? "");
  const bases = value === "" ? [HOOK_ROOT] : [HOOK_ROOT, cwd];
  const absoluteForms = new Set(bases.map((base) => resolve(base, value)));
  return [...absoluteForms].map(canonicalize);
}

const protectedAbs = PROTECTED_PATHS.map((p) => canonicalize(resolve(HOOK_ROOT, p)));
const protectedPrefixAbs = PROTECTED_DIR_PREFIXES.map((p) => canonicalize(resolve(HOOK_ROOT, p)));
const checksumsAbs = canonicalize(resolve(HOOK_ROOT, CHECKSUMS_PATH));
// Audit-6: the lock file's real, canonical OS-temp location (NOT relative to
// HOOK_ROOT — it deliberately lives outside the repo).
const lockFileAbs = canonicalize(join(tmpdir(), LOCK_FILE_NAME));
// Audit-7: {dev, ino} identity of every protected file that currently exists,
// captured once at hook startup, for the hardlink-alias defense below.
const protectedIdentities = PROTECTED_PATHS
  .map((p) => statIdentity(resolve(HOOK_ROOT, p)))
  .filter((identity) => identity !== null);

function isProtectedPath(rawPath) {
  const candidates = canonicalCandidates(rawPath);
  if (candidates.some((candidate) =>
    protectedAbs.includes(candidate) ||
    candidate === lockFileAbs ||
    protectedPrefixAbs.some((prefix) => candidate === prefix || candidate.startsWith(`${prefix}/`)))) {
    return true;
  }
  // Audit-7: hardlink alias check. Even though none of the candidate's own
  // canonical path strings match a protected entry, its {dev, ino} might
  // still be the SAME file as a protected one via a hardlink under a
  // different name.
  return candidates.some((candidate) => {
    const identity = statIdentity(candidate);
    return identity !== null && protectedIdentities.some((p) => p.dev === identity.dev && p.ino === identity.ino);
  });
}

function isChecksumsFile(rawPath) {
  return canonicalCandidates(rawPath).includes(checksumsAbs);
}

function migrationPairs(parsed) {
  const map = new Map();
  const migrations = parsed && typeof parsed === "object" ? parsed.migrations : null;
  if (migrations && typeof migrations === "object") {
    for (const [key, value] of Object.entries(migrations)) map.set(key, value);
  }
  return map;
}

if (tool === "Edit" || tool === "Write") {
  const rawFilePath = toolInput.file_path ?? "";
  if (isChecksumsFile(rawFilePath)) {
    if (tool === "Write") {
      deny("checksums.json is append-only; use Edit that preserves every existing migration entry.");
    }
    const oldString = String(toolInput.old_string ?? "");
    const newString = String(toolInput.new_string ?? "");
    let before = "";
    try { before = readFileSync(resolve(cwd, String(rawFilePath)), "utf8"); } catch { deny("checksums.json is unreadable; refusing the edit."); }
    // Simulate the edit and prove no existing (migration -> hash) pair changed.
    const index = before.indexOf(oldString);
    const after = index < 0 ? before : before.slice(0, index) + newString + before.slice(index + oldString.length);
    let beforePairs;
    let afterPairs;
    try {
      beforePairs = migrationPairs(JSON.parse(before));
      afterPairs = migrationPairs(JSON.parse(after));
    } catch {
      deny("Edit would leave checksums.json as invalid JSON; refusing.");
    }
    for (const [key, value] of beforePairs) {
      if (afterPairs.get(key) !== value) {
        deny(`Edit would alter or drop the checksum entry for ${key}; migration checksums are append-only.`);
      }
    }
  } else if (isProtectedPath(rawFilePath)) {
    deny(`${rawFilePath} is a frozen poka-yoke artifact; changes require an out-of-band human edit.`);
  }
  if (canonicalCandidates(rawFilePath).some((candidate) => /\/database\/migrations\/v\d{4}__.+\.sql$/i.test(candidate))) {
    const existsAtAnyCandidate = [HOOK_ROOT, cwd].some((base) => existsSync(resolve(base, String(rawFilePath))));
    if (existsAtAnyCandidate) {
      deny("Applied migrations are immutable; create the next numbered migration.");
    }
  }
}

if (tool === "Bash") {
  const command = String(toolInput.command ?? "");

  // Only migration-checksum.mjs may legitimately name a migration path as an argument.
  const checksumToolForm = /^\s*node\s+(?:\.\/)?tools[\\/]migration-checksum\.mjs\s+[\w.\\/:"-]+\s*$/i;
  if (/\b(?:python[0-9.]*|perl|ruby|node|pwsh|powershell)\b[^\r\n]*database[\\/]migrations[\\/]V\d{4}__/i.test(command)
      && !checksumToolForm.test(command)) {
    deny("An interpreter that names a migration path is blocked; migrations are append-only.");
  }

  const generallyBlocked = [
    /git\s+push\s+.*(?:--force|-f)(?:\s|$)/i,
    /git\s+(?:commit|push)\s+.*--no-verify/i,
    /git\s+reset\s+--hard/i,
    /docker\s+compose\s+down\s+.*-v/i,
    /npm\s+audit\s+fix\s+--force/i,
    /(?:psql|sqlcmd).*\b(?:DROP|TRUNCATE)\b/i,
    /database[\\/]migrations[\\/]V\d{4}__.+\.sql.*(?:>|Set-Content|Add-Content|Out-File|Clear-Content|sed\s+-i)/i,
    /\b(?:tee|dd|install|cp|mv|Copy-Item|Move-Item)\b[^\r\n]*database[\\/]migrations[\\/]V\d{4}__/i,
    /\[\s*(?:System\.)?IO\.File\s*\]\s*::\s*(?:WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText)/i,
  ];
  if (generallyBlocked.some((rule) => rule.test(command))) {
    deny("Destructive, migration-immutability or quality-gate bypass command blocked by project policy.");
  }

  if (PROTECTED_NAME_PATTERN.test(command)) {
    if (/[\r\n]/.test(command)) {
      deny("A command that references a frozen poka-yoke artifact must be a single line; failing closed on the newline.");
    }
    // Flags that turn a read-only tool into a writer or arbitrary executor.
    if (/(?:^|\s)(?:--out(?:put)?(?:=|\s|$)|-o(?:=|\s|$)|-O(?:=|\s|$)|--ext-diff\b|--textconv\b|--pre(?:-glob)?(?:=|\s|$))/.test(command)) {
      deny("A write/exec flag (--out/--output/-o/-O/--ext-diff/--textconv/--pre) is not allowed on a command that references a frozen artifact.");
    }
    // Process substitution (even after an allowlisted cat/git/rg) runs a hidden process.
    if (/[<>]\(/.test(command)) {
      deny("Process substitution is not allowed on a command that references a frozen artifact.");
    }
    // Reading a protected/frozen artifact must go through the Read tool, not
    // Bash: no cat/type/head/tail/grep/git-diff/etc. allowlist survives here.
    // The ONLY surviving form is executing one of the gate's own tools by its
    // exact node invocation, which the gate itself (and a human) must still
    // be able to run.
    const ALLOWED = [
      /^node\s+(?:\.\/)?tools[\\/](?:quality-gate|full-gate|render-contracts|migration-checksum|probe-runner|probe-concurrency|delivery-v0030-upgrade|delivery-v0034-upgrade|delivery-v0040-upgrade|delivery-reference-consumer|delivery-ack-gc-barrier|delivery-ack-recovery-barrier|delivery-bounded-gc-barrier|delivery-s3b-capacity|delivery-gate-proof-mutation-battery|presentation-s1-acceptance|presentation-s1-upgrade|ops-v0039-upgrade|backup|restore|ops-observability-acceptance|dr-restore-acceptance|release-dr-gate)\.mjs(?:\s+[\w.\\/:"-]+)*\s*$/i,
    ];
    const singleCommand = !/[;&|\r\n]|\$\(|`|[<>]\(/.test(command.replace(/\|\|/g, ";"));
    if (!(singleCommand && ALLOWED.some((rule) => rule.test(command.trim())))) {
      deny("Command references a frozen poka-yoke artifact and is not the allowlisted single-line gate-tool execution form; reading protected files must use the Read tool. Failing closed.");
    }
  }
}
