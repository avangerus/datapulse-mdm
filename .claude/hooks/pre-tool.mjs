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

// Frozen poka-yoke artifacts: neither Edit/Write nor Bash may modify or delete
// them. Changes require an out-of-band human edit outside Claude Code.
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
  const PROTECTED_NAMES = "(?:quality-gate\\.mjs|full-gate\\.mjs|render-contracts\\.mjs|pre-tool\\.mjs|stop-gate\\.mjs|settings\\.json|checksums\\.json)";
  const blocked = [
    /git\s+push\s+.*(?:--force|-f)(?:\s|$)/i,
    /git\s+(?:commit|push)\s+.*--no-verify/i,
    /git\s+reset\s+--hard/i,
    /docker\s+compose\s+down\s+.*-v/i,
    /npm\s+audit\s+fix\s+--force/i,
    /(?:psql|sqlcmd).*\b(?:DROP|TRUNCATE)\b/i,
    /database[\\/]migrations[\\/]V\d{4}__.+\.sql.*(?:>|Set-Content|Add-Content|sed\s+-i)/i,
    new RegExp(`(?:>>?|\\btee\\b)\\s*\\S*${PROTECTED_NAMES}`, "i"),
    new RegExp(`${PROTECTED_NAMES}\\s+\\S*\\s*>>?`, "i"),
    new RegExp(`sed\\s+-i[^\\n]*${PROTECTED_NAMES}`, "i"),
    new RegExp(`(?:Set-Content|Add-Content|Out-File|Clear-Content)[^\\n]*${PROTECTED_NAMES}`, "i"),
    new RegExp(`\\b(?:cp|mv|copy|move|Copy-Item|Move-Item|install)\\b[^\\n]*${PROTECTED_NAMES}`, "i"),
    new RegExp(`\\b(?:rm|del|erase|unlink|Remove-Item|ri)\\b[^\\n]*${PROTECTED_NAMES}`, "i"),
    new RegExp(`(?:writeFileSync|appendFileSync|createWriteStream|truncateSync?)[^\\n]*${PROTECTED_NAMES}`, "i"),
    new RegExp(`${PROTECTED_NAMES}[^\\n]*(?:writeFileSync|appendFileSync|createWriteStream)`, "i"),
    new RegExp(`git\\s+(?:checkout|restore|clean)\\b[^\\n]*(?:${PROTECTED_NAMES}|\\.claude|tools[\\\\/])`, "i"),
    new RegExp(`\\bfrontend[\\\\/]src[\\\\/]generated\\b[^\\n]*(?:>>?|Set-Content|Add-Content|sed\\s+-i|\\brm\\b|Remove-Item)`, "i"),
    new RegExp(`(?:>>?|\\brm\\b|Remove-Item|Set-Content|Add-Content|sed\\s+-i)[^\\n]*frontend[\\\\/]src[\\\\/]generated`, "i"),
  ];
  if (blocked.some((rule) => rule.test(command))) {
    deny("Destructive, protected-artifact or quality-gate bypass command blocked by project policy.");
  }
}
