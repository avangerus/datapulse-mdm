import { spawnSync } from "node:child_process";

const result = spawnSync(process.execPath, ["tools/quality-gate.mjs"], { encoding: "utf8" });
if (result.status !== 0) {
  process.stderr.write(`Cannot finish while architectural gates are broken.\n${result.stdout}${result.stderr}`);
  process.exit(2);
}

