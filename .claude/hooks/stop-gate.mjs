import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const fullGate = resolve(import.meta.dirname, "..", "..", "tools", "full-gate.mjs");
const result = spawnSync(process.execPath, [fullGate], { stdio: "inherit" });
if (result.status !== 0) {
  process.stderr.write("Cannot finish while the full quality gate is failing.\n");
  process.exit(2);
}
