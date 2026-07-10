import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
const json = (path) => JSON.parse(read(path));

function renderGeneratedContracts() {
  const api = json("contracts/openapi/mdm.v1.json");
  const events = json("contracts/asyncapi/mdm-events.v1.json");
  const operations = [];
  for (const [path, item] of Object.entries(api.paths ?? {})) {
    for (const [method, op] of Object.entries(item)) {
      if (op.operationId) operations.push(`  ${JSON.stringify(op.operationId)}: { method: ${JSON.stringify(method.toUpperCase())}, path: ${JSON.stringify(path)} },`);
    }
  }
  const eventNames = Object.keys(events.components?.messages ?? {}).sort().map((name) => JSON.stringify(name)).join(" | ") || "never";
  return `// GENERATED. Changes are overwritten by contracts.\nexport const operations = {\n${operations.sort().join("\n")}\n} as const;\n\nexport type OperationId = keyof typeof operations;\nexport type EventType = ${eventNames};\n`;
}

writeFileSync(join(root, "frontend/src/generated/contracts.ts"), renderGeneratedContracts(), "utf8");
process.stdout.write("frontend/src/generated/contracts.ts regenerated.\n");
