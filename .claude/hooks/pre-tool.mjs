import { existsSync } from "node:fs";
import { resolve } from "node:path";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let input;
try {
  input = JSON.parse(raw.replace(/^\uFEFF/, "") || "{}");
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

if (tool === "Edit" || tool === "Write") {
  const path = String(toolInput.file_path ?? "").replaceAll("\\", "/");
  if (path.includes("/frontend/src/generated/") || path.startsWith("frontend/src/generated/")) {
    deny("Generated contracts are derived artifacts; change contracts/openapi or contracts/asyncapi instead.");
  }
  if (/database\/migrations\/V\d{4}__.+\.sql$/.test(path) && existsSync(resolve(path))) {
    deny("Applied migrations are immutable; create the next numbered migration.");
  }
}

if (tool === "Bash") {
  const command = String(toolInput.command ?? "");
  const blocked = [
    /git\s+push\s+.*(?:--force|-f)(?:\s|$)/i,
    /git\s+(?:commit|push)\s+.*--no-verify/i,
    /git\s+reset\s+--hard/i,
    /docker\s+compose\s+down\s+.*-v/i,
    /npm\s+audit\s+fix\s+--force/i,
    /(?:psql|sqlcmd).*\b(?:DROP|TRUNCATE)\b/i,
    /database[\\/]migrations[\\/]V\d{4}__.+\.sql.*(?:>|Set-Content|Add-Content|sed\s+-i)/i,
  ];
  if (blocked.some((rule) => rule.test(command))) deny("Destructive or quality-gate bypass command blocked by project policy.");
}
