import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  process.stderr.write("Usage: node tools/migration-checksum.mjs <migration.sql>\n");
  process.exit(1);
}
const normalized = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
process.stdout.write(createHash("sha256").update(normalized).digest("hex") + "\n");
