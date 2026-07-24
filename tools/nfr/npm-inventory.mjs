// P2-I5 — frontend component inventory, executed INSIDE the pinned node container against a
// freshly installed node_modules tree (so what is inventoried is exactly what `npm ci` resolves
// from the committed lockfile, not whatever a developer machine happens to have).
//
// Emits one JSON object on stdout: { components: [{name, version, license, path, integrity}] }.
// A package whose license cannot be read is emitted with license === null; the caller records it
// as UNKNOWN and treats it as an open item, never as "no license problem".
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "/workspace/frontend";
const modulesDir = join(root, "node_modules");

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function normaliseLicense(pkg) {
  if (!pkg) return null;
  if (typeof pkg.license === "string") return pkg.license;
  if (pkg.license && typeof pkg.license === "object" && pkg.license.type) return pkg.license.type;
  if (Array.isArray(pkg.licenses)) {
    const names = pkg.licenses.map((l) => (typeof l === "string" ? l : l?.type)).filter(Boolean);
    if (names.length) return names.join(" OR ");
  }
  return null;
}

function collect(dir, prefix = "") {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name === ".bin" || entry.name === ".package-lock.json") continue;
    if (entry.name.startsWith("@") && !prefix) {
      out.push(...collect(join(dir, entry.name), `${entry.name}/`));
      continue;
    }
    const pkgPath = join(dir, entry.name, "package.json");
    const pkg = readJson(pkgPath);
    if (!pkg || !pkg.name) continue;
    out.push({
      name: pkg.name,
      version: pkg.version ?? null,
      license: normaliseLicense(pkg),
      path: `node_modules/${prefix}${entry.name}`,
    });
    // Nested trees exist when npm cannot hoist a conflicting version; they ship too.
    out.push(...collect(join(dir, entry.name, "node_modules")));
  }
  return out;
}

const lock = readJson(join(root, "package-lock.json"));
const integrityByPath = new Map();
for (const [path, meta] of Object.entries(lock?.packages ?? {})) {
  if (meta?.integrity) integrityByPath.set(path, meta.integrity);
}

const components = collect(modulesDir).map((c) => ({ ...c, integrity: integrityByPath.get(c.path) ?? null }));
const seen = new Map();
for (const c of components) seen.set(`${c.name}@${c.version}`, c);

process.stdout.write(JSON.stringify({ components: [...seen.values()] }) + "\n");
