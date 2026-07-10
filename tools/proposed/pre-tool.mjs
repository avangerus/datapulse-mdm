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
// checksum tool, the generated contracts and the CI gate. checksums.json is
// append-only, proven by simulating the edit and diffing the parsed entries.
//
// Honest limit (unfixable inside a textual hook): a command that never names the
// protected path (runtime string building, a self-written helper script) still
// bypasses it. Durable enforcement needs managed permissions / a protected branch
// with required CI + CODEOWNERS. Backups of frozen files must live OUTSIDE the repo.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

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
  "tools/render-contracts.mjs",
  "tools/migration-checksum.mjs",
  "tools/e2e-phase1.mjs",
  "database/verify-invariants.sql",
  ".github/workflows/quality-gates.yml",
  ".claude/settings.json",
  ".claude/hooks/pre-tool.mjs",
  ".claude/hooks/stop-gate.mjs",
];
const PROTECTED_DIR_PREFIXES = [".claude/hooks/", "frontend/src/generated/"];
const CHECKSUMS_PATH = "database/migrations/checksums.json";
const PROTECTED_NAME_PATTERN = /(?:quality-gate\.mjs|full-gate\.mjs|render-contracts\.mjs|migration-checksum\.mjs|e2e-phase1\.mjs|pre-tool\.mjs|stop-gate\.mjs|verify-invariants\.sql|quality-gates\.yml|settings\.json|checksums\.json)|\.claude[\\/]|frontend[\\/]src[\\/]generated/i;

// Normalise to forward slashes AFTER resolve() — on win32 resolve() emits
// backslashes, which would defeat the forward-slash path checks below.
const norm = (p) => p.replaceAll("\\", "/");
const absOf = (value) => norm(resolve(cwd, String(value)));
const protectedAbs = PROTECTED_PATHS.map((p) => norm(resolve(HOOK_ROOT, p)));
const protectedPrefixAbs = PROTECTED_DIR_PREFIXES.map((p) => norm(resolve(HOOK_ROOT, p)));
const checksumsAbs = norm(resolve(HOOK_ROOT, CHECKSUMS_PATH));

function migrationPairs(parsed) {
  const map = new Map();
  const migrations = parsed && typeof parsed === "object" ? parsed.migrations : null;
  if (migrations && typeof migrations === "object") {
    for (const [key, value] of Object.entries(migrations)) map.set(key, value);
  }
  return map;
}

if (tool === "Edit" || tool === "Write") {
  const abs = absOf(toolInput.file_path ?? "");
  if (abs === checksumsAbs) {
    if (tool === "Write") {
      deny("checksums.json is append-only; use Edit that preserves every existing migration entry.");
    }
    const oldString = String(toolInput.old_string ?? "");
    const newString = String(toolInput.new_string ?? "");
    let before = "";
    try { before = readFileSync(abs, "utf8"); } catch { deny("checksums.json is unreadable; refusing the edit."); }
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
  } else if (protectedAbs.includes(abs) || protectedPrefixAbs.some((prefix) => abs.startsWith(prefix))) {
    deny(`${toolInput.file_path} is a frozen poka-yoke artifact; changes require an out-of-band human edit.`);
  }
  if (/database\/migrations\/V\d{4}__.+\.sql$/.test(abs) && existsSync(abs)) {
    deny("Applied migrations are immutable; create the next numbered migration.");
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
    const ALLOWED = [
      /^node\s+(?:\.\/)?tools[\\/](?:quality-gate|full-gate|render-contracts|migration-checksum)\.mjs(?:\s+[\w.\\/:"-]+)*\s*$/i,
      /^(?:cat|type|head|tail|grep|rg|wc|ls|dir|stat|sha256sum|git\s+diff|git\s+status|git\s+log|git\s+show)\b[^;&|><`$\r\n]*$/i,
    ];
    const singleCommand = !/[;&|\r\n]|\$\(|`|[<>]\(/.test(command.replace(/\|\|/g, ";"));
    if (!(singleCommand && ALLOWED.some((rule) => rule.test(command.trim())))) {
      deny("Command references a frozen poka-yoke artifact and is not an allowlisted single-line read/execute form; failing closed.");
    }
  }
}
