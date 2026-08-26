// R1.0/P3 — upgrade rehearsal: populated baseline V0001..V0071, then any V0072+
// migrations are applied and the schema/row surface is compared. With no new
// migrations pending the run is a verified no-op PASS.
//
// Run: node tools/upgrade-rehearsal.mjs
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const project = `datapulse-upgrade-${randomUUID().slice(0, 8)}`;
const migrationsDir = join(root, "database", "migrations");
const allMigrations = readdirSync(migrationsDir)
  .filter((name) => /^V\d{4}__.+\.sql$/.test(name))
  .sort();
const baseline = allMigrations.filter((name) => /^V00(0[1-9]|[1-6][0-9]|70|71)__/.test(name));
const pending = allMigrations.filter((name) => !baseline.includes(name));

const env = {
  ...process.env,
  POSTGRES_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
  APP_DB_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
  APP_WORKER_DB_PASSWORD: `example_worker_${randomUUID().replaceAll("-", "")}`,
  APP_ADMIN_DB_PASSWORD: `example_${randomUUID().replaceAll("-", "")}`,
  OIDC_ISSUER_URI: "https://identity.invalid",
  E2E_JWKS_DIR: tmpdir(),
};

function run(args) {
  const result = spawnSync("docker", args, { stdio: "inherit", cwd: root, env });
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")} exited with ${result.status}`);
}

function capture(args) {
  const result = spawnSync("docker", args, { encoding: "utf8", cwd: root, env });
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")} exited with ${result.status}: ${result.stderr}`);
  return result.stdout.trim();
}

function fingerprint(composeArgs) {
  return capture([
    ...composeArgs, "exec", "-T", "database",
    "psql", "-U", "postgres", "-d", "datapulse", "-Atc",
    "SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('mdm_control','mdm_data','mdm_audit','mdm_delivery','mdm_security')"
      + " UNION ALL SELECT count(*) FROM mdm_audit.audit_event;",
  ]);
}

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), "datapulse-upgrade-"));
  const baselineDir = join(scratch, "migrations");
  mkdirSync(baselineDir, { recursive: true });
  for (const name of baseline) copyFileSync(join(migrationsDir, name), join(baselineDir, name));
  const override = join(scratch, "compose.rehearsal.yaml");
  writeFileSync(override,
    `services:\n  database:\n    volumes:\n      - ${baselineDir.replace(/\\/g, "/")}:/docker-entrypoint-initdb.d:ro\n`);
  const composeArgs = ["compose", "-p", project, "-f", join(root, "deploy", "compose.yaml"), "-f", override];
  try {
    run([...composeArgs, "up", "-d", "database"]);
    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      const raw = capture([...composeArgs, "ps", "--format", "json"]);
      const services = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const database = services.find((service) => service.Service === "database");
      if (database?.Health === "healthy") break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    const before = fingerprint(composeArgs);
    process.stdout.write(`[upgrade-rehearsal] baseline V0001..V0071 applied; pending migrations: ${pending.length}\n`);
    if (pending.length === 0) {
      process.stdout.write(`[upgrade-rehearsal] PASS (no-op): surface=${before}\n`);
      return;
    }
    for (const name of pending) {
      const apply = spawnSync("docker", [...composeArgs, "exec", "-T", "database",
        "psql", "-U", "postgres", "-d", "datapulse", "-v", "ON_ERROR_STOP=1", "-f", "-"],
        { input: readFileSync(join(migrationsDir, name), "utf8"), encoding: "utf8", cwd: root, env });
      if (apply.status !== 0) throw new Error(`migration ${name} failed: ${apply.stderr}`);
    }
    const after = fingerprint(composeArgs);
    if (before !== after) throw new Error(`upgrade changed surface unexpectedly: ${before} -> ${after}`);
    process.stdout.write(`[upgrade-rehearsal] PASS: ${pending.length} migrations applied, surface identical (${after})\n`);
  } finally {
    run([...composeArgs, "down", "-v", "--remove-orphans"]);
  }
}

main().catch((error) => {
  process.stderr.write(`UPGRADE REHEARSAL FAILED: ${error.stack ?? error}\n`);
  process.exit(1);
});
