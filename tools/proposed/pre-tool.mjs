// PROPOSED replacement for .claude/hooks/pre-tool.mjs (frozen; requires a manual,
// out-of-band copy by a human: the agent cannot modify its own poka-yoke).
//
// Change vs the active version: Bash commands that MENTION any protected artifact
// are governed by an ALLOWLIST instead of a write-pattern denylist. Anything that
// references a protected name and is not an explicitly allowed read/execute form
// is denied — closing the python/perl/PowerShell-WriteAllText/git-apply bypasses.
//
// Honest limit (cannot be fixed inside the repo): a command that never mentions
// the protected name (string concatenation, self-written scripts) still bypasses
// textual hooks. Durable protection requires externally managed permissions
// (deny Bash writes outside a sandbox) and/or a protected branch with required
// CI + CODEOWNERS as the merge gate.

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
    try { onDisk = readFileSync(resolve(path), "utf8"); } catch {}
    const existingPairs = onDisk.match(/"database\/migrations\/V\d{4}__[^"]+\.sql"\s*:\s*"[a-f0-9]{64}"/g) ?? [];
    for (const pair of existingPairs) {
      if (oldString.includes(pair) && !newString.includes(pair)) {
        deny(`Edit would alter or drop an existing migration checksum entry (${pair.slice(0, 60)}...). Migrations are append-only.`);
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
    /database[\\/]migrations[\\/]V\d{4}__.+\.sql.*(?:>|Set-Content|Add-Content|sed\s+-i)/i,
  ];
  if (generallyBlocked.some((rule) => rule.test(command))) {
    deny("Destructive or quality-gate bypass command blocked by project policy.");
  }

  if (PROTECTED_NAME_PATTERN.test(command)) {
    // Allowlist: the ONLY permitted forms that may mention a protected artifact.
    const ALLOWED = [
      /^node\s+(?:\.\/)?tools[\\/](?:quality-gate|full-gate|render-contracts|migration-checksum)\.mjs(?:\s+[\w.\\/:"-]+)*\s*$/i,
      /^(?:cat|type|head|tail|grep|rg|wc|ls|dir|stat|sha256sum|git\s+diff|git\s+status|git\s+log)\b[^;&|>]*$/i,
    ];
    const singleCommand = !/[;&|]|\$\(|`/.test(command.replace(/\|\|/g, ";"));
    if (!(singleCommand && ALLOWED.some((rule) => rule.test(command.trim())))) {
      deny("Command references a frozen poka-yoke artifact and is not an allowlisted read/execute form; failing closed.");
    }
  }
}
