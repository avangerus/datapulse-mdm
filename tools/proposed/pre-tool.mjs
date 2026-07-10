// PROPOSED replacement for .claude/hooks/pre-tool.mjs (frozen; requires a manual,
// out-of-band copy by a human: the agent cannot modify its own poka-yoke).
//
// Changes vs the active version. Bash commands that MENTION any protected
// artifact are governed by an ALLOWLIST instead of a write-pattern denylist, and
// the audit-3 bypasses of the first proposal are closed:
//   * multi-line commands touching a protected artifact fail closed (a second
//     process on a new line can no longer ride an allowed first line);
//   * flag-driven writes/exec are denied even inside allowed read forms
//     (`git --output=`, `git -o`, `rg --pre`, `rg --pre-glob`);
//   * writing an *existing* migration through an interpreter (python/perl/ruby/
//     node/tee/dd/cp/mv) is denied, not just shell redirection or sed -i;
//   * a checksums.json Edit that touches any existing hash or migration key —
//     even a partial substring — is denied unless the whole pair is preserved.
//
// Honest limit (cannot be fixed inside the repo): a command that never mentions
// the protected name (string concatenation, a self-written helper script that
// writes the path) still bypasses a textual hook. Durable protection requires
// externally managed permissions (deny Bash writes outside a sandbox) and/or a
// protected branch with required CI + CODEOWNERS as the merge gate.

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

const PROTECTED_PATHS = [
  "tools/quality-gate.mjs",
  "tools/full-gate.mjs",
  "tools/render-contracts.mjs",
  ".claude/settings.json",
  ".claude/hooks/pre-tool.mjs",
  ".claude/hooks/stop-gate.mjs",
];
const PROTECTED_DIR_PREFIXES = [".claude/hooks/", "frontend/src/generated/"];
const CHECKSUMS_PATH = "database/migrations/checksums.json";
const PROTECTED_NAME_PATTERN = /(?:quality-gate\.mjs|full-gate\.mjs|render-contracts\.mjs|pre-tool\.mjs|stop-gate\.mjs|settings\.json|checksums\.json)|\.claude[\\/]|frontend[\\/]src[\\/]generated/i;

const normalizePath = (value) => String(value).replaceAll("\\", "/");

if (tool === "Edit" || tool === "Write") {
  const path = normalizePath(toolInput.file_path ?? "");
  if (path.endsWith(CHECKSUMS_PATH)) {
    if (tool === "Write") {
      deny("checksums.json is append-only; use Edit that keeps every existing migration entry intact.");
    }
    const oldString = String(toolInput.old_string ?? "");
    const newString = String(toolInput.new_string ?? "");
    let onDisk = "";
    try { onDisk = readFileSync(resolve(path), "utf8"); } catch { /* first write handled above */ }
    // Deny an Edit that touches any existing entry — the full pair, the 64-hex
    // hash, or the quoted migration key — unless the whole pair survives verbatim.
    // A partial-substring edit of a hash can no longer slip through.
    for (const match of onDisk.matchAll(/"(database\/migrations\/V\d{4}__[^"]+\.sql)"\s*:\s*"([a-f0-9]{64})"/g)) {
      const [fullPair, key, hash] = match;
      const touches = oldString.includes(fullPair) || oldString.includes(hash) || oldString.includes(`"${key}"`);
      if (touches && !newString.includes(fullPair)) {
        deny(`Edit would alter or drop the migration checksum entry for ${key}; migration checksums are append-only.`);
      }
    }
  } else if (
    PROTECTED_PATHS.some((protectedPath) => path.endsWith(protectedPath)) ||
    PROTECTED_DIR_PREFIXES.some((prefix) => path.includes(prefix))
  ) {
    deny(`${path} is a frozen poka-yoke artifact; changes require an out-of-band human edit.`);
  }
  if (/database\/migrations\/V\d{4}__.+\.sql$/.test(path) && existsSync(resolve(path))) {
    deny("Applied migrations are immutable; create the next numbered migration.");
  }
}

if (tool === "Bash") {
  const command = String(toolInput.command ?? "");

  const generallyBlocked = [
    /git\s+push\s+.*(?:--force|-f)(?:\s|$)/i,
    /git\s+(?:commit|push)\s+.*--no-verify/i,
    /git\s+reset\s+--hard/i,
    /docker\s+compose\s+down\s+.*-v/i,
    /npm\s+audit\s+fix\s+--force/i,
    /(?:psql|sqlcmd).*\b(?:DROP|TRUNCATE)\b/i,
    // Writing an existing migration by ANY mechanism — redirection, sed -i, a
    // copy/tee onto the path, or an inline interpreter eval that names the path —
    // is blocked (migrations are append-only). Passing a migration path as an
    // argument to a read-only script (e.g. migration-checksum.mjs) is allowed.
    /database[\\/]migrations[\\/]V\d{4}__.+\.sql.*(?:>|Set-Content|Add-Content|Out-File|sed\s+-i)/i,
    /\b(?:tee|dd|install|cp|mv|Copy-Item|Move-Item)\b[^\r\n]*database[\\/]migrations[\\/]V\d{4}__/i,
    /\b(?:python[0-9.]*\s+-c|perl\s+-\S*e|ruby\s+-e|node\s+(?:-e|--eval|-p|--print))\b[^\r\n]*database[\\/]migrations[\\/]V\d{4}__/i,
  ];
  if (generallyBlocked.some((rule) => rule.test(command))) {
    deny("Destructive, migration-immutability or quality-gate bypass command blocked by project policy.");
  }

  if (PROTECTED_NAME_PATTERN.test(command)) {
    // A command that touches a protected artifact must be a single line: a second
    // process on a new line can no longer piggy-back on an allowed first line.
    if (/[\r\n]/.test(command)) {
      deny("A command that references a frozen poka-yoke artifact must be a single line; failing closed on the newline.");
    }
    // Flags that turn an otherwise read-only tool into a writer or arbitrary
    // executor are denied outright when a protected artifact is in scope.
    if (/(?:^|\s)(?:--output(?:=|\s|$)|-o(?:=|\s|$)|-O(?:=|\s|$)|--pre(?:=|\s|$)|--pre-glob(?:=|\s|$))/.test(command)) {
      deny("Write/exec flag (--output/-o/-O/--pre) is not allowed on a command that references a frozen artifact.");
    }
    // Allowlist: the ONLY permitted forms that may mention a protected artifact.
    // Char classes exclude newlines so no separator can hide a second command.
    const ALLOWED = [
      /^node\s+(?:\.\/)?tools[\\/](?:quality-gate|full-gate|render-contracts|migration-checksum)\.mjs(?:\s+[\w.\\/:"-]+)*\s*$/i,
      /^(?:cat|type|head|tail|grep|rg|wc|ls|dir|stat|sha256sum|git\s+diff|git\s+status|git\s+log|git\s+show)\b[^;&|>\r\n]*$/i,
    ];
    const singleCommand = !/[;&|\r\n]|\$\(|`/.test(command.replace(/\|\|/g, ";"));
    if (!(singleCommand && ALLOWED.some((rule) => rule.test(command.trim())))) {
      deny("Command references a frozen poka-yoke artifact and is not an allowlisted single-line read/execute form; failing closed.");
    }
  }
}
