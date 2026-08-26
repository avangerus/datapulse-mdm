// P2-I4 outcome B — operator restore CLI (same-host and clean-host recovery).
//
//   node tools/restore.mjs verify <backupDir>
//   node tools/restore.mjs restore <backupDir> --project <name> --confirm <name>
//        [--rehearsal] [--allow-commit-mismatch] [--env-out <path>]
//
// FAIL-CLOSED CONTRACT: restore refuses BEFORE touching the target instance when the backup is
// corrupt, a database component or the config bundle is missing, decryption fails, the
// migration-chain digest does not match the repository, the realm template diverged, the
// commit policy is violated, or the manifest is incomplete. Only after every check passes is
// the target project destroyed and rebuilt.
//
// RESTORE ORDERING (frozen owner decision): decrypt secrets/config -> EMPTY volumes + the
// frozen migration chain via initdb (schema + roles, V0001..V0039 + Z999) -> data-only load of
// the application dump -> Keycloak realm re-import from the in-repo template rendered with the
// restored secrets (identity-as-code; ad-hoc Admin-UI identity state is NOT restored by
// design) -> full stack up -> live invariant verification. The append-only/RLS model is not
// weakened: triggers are bypassed only inside the superuser data load (pg_restore
// --disable-triggers), exactly like the initial dump was taken.
//
// This command is DESTRUCTIVE for the target project and is a HUMAN action (go/no-go per
// runbook): it requires --confirm to repeat the exact project name.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decryptBuffer, verifyBackup, PASSPHRASE_FILE } from "./backup.mjs";

const ROOT = resolve(import.meta.dirname, "..");

function die(message) { process.stderr.write(`[restore] ERROR: ${message}\n`); process.exit(1); }
function log(message) { process.stdout.write(`[restore] ${message}\n`); }

function loadPassphrase() {
  if (!existsSync(PASSPHRASE_FILE)) die(`missing passphrase file ${PASSPHRASE_FILE}`);
  return readFileSync(PASSPHRASE_FILE, "utf8").trim();
}

function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return out;
}

const REALM_PLACEHOLDERS = {
  __INGEST_USER_PASSWORD__: "INGEST_USER_PASSWORD",
  __REVIEWER_USER_PASSWORD__: "REVIEWER_USER_PASSWORD",
  __EXECUTOR_USER_PASSWORD__: "EXECUTOR_USER_PASSWORD",
  __TENANT2_USER_PASSWORD__: "TENANT2_USER_PASSWORD",
  __INTEGRATION_USER_PASSWORD__: "INTEGRATION_USER_PASSWORD",
  __DELIVERY_ADMIN_USER_PASSWORD__: "DELIVERY_ADMIN_USER_PASSWORD",
  __CONSUMER_A_CLIENT_SECRET__: "CONSUMER_A_CLIENT_SECRET",
  __CONSUMER_B_CLIENT_SECRET__: "CONSUMER_B_CLIENT_SECRET",
  __CONSUMER_T2_CLIENT_SECRET__: "CONSUMER_T2_CLIENT_SECRET",
  __DELIVERY_ADMIN_CLIENT_SECRET__: "DELIVERY_ADMIN_CLIENT_SECRET",
};

function renderRealm(env, targetDir) {
  let realm = readFileSync(join(ROOT, "deploy", "staging", "keycloak", "datapulse-realm.template.json"), "utf8");
  for (const [placeholder, varName] of Object.entries(REALM_PLACEHOLDERS)) {
    realm = realm.split(placeholder).join(env[varName] ?? "");
  }
  if (/__[A-Z_]+__/.test(realm)) die("realm template still has unreplaced placeholders — the restored config bundle is incomplete");
  mkdirSync(targetDir, { recursive: true });
  const target = join(targetDir, "datapulse-realm.json");
  writeFileSync(target, realm, "utf8");
  try { chmodSync(target, 0o600); } catch { /* windows best-effort */ }
}

function restore(argv) {
  const startedAt = Date.now();
  const dir = argv.find((a) => !a.startsWith("--"));
  const project = argv.includes("--project") ? argv[argv.indexOf("--project") + 1] : null;
  const confirm = argv.includes("--confirm") ? argv[argv.indexOf("--confirm") + 1] : null;
  const rehearsal = argv.includes("--rehearsal");
  const allowCommitMismatch = argv.includes("--allow-commit-mismatch");
  const envOut = argv.includes("--env-out") ? argv[argv.indexOf("--env-out") + 1] : null;
  if (!dir || !project) die("usage: node tools/restore.mjs restore <backupDir> --project <name> --confirm <name> [--rehearsal] [--allow-commit-mismatch] [--env-out <path>]");
  if (confirm !== project) die(`refusing: --confirm must repeat the exact target project name (${project}). Restore DESTROYS that project's data.`);
  if (project === "datapulse-mdm" && rehearsal) die("refusing: --rehearsal must not target the production project name");

  const backupDir = resolve(dir);
  const passphrase = loadPassphrase();

  // ---------- fail-closed verification BEFORE anything is touched ----------
  log(`verifying ${backupDir} (fail-closed, target untouched)`);
  const problems = verifyBackup(backupDir, { passphrase, requireCommitMatch: !allowCommitMismatch });
  if (problems.length) die(`verification failed with ${problems.length} problem(s) — target instance was NOT touched`);
  const manifest = JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8"));
  const verifiedAt = Date.now();

  // ---------- decrypt payload ----------
  const appDump = decryptBuffer(readFileSync(join(backupDir, "datapulse.dump.enc")), passphrase);
  const envText = decryptBuffer(readFileSync(join(backupDir, "config.env.enc")), passphrase).toString("utf8");
  const env = parseEnv(envText);
  const scratch = join(tmpdir(), `datapulse-restore-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(scratch, { recursive: true });
  // The rehearsal realm render lives under the SAME gitignored repo directory the staging
  // render uses (a proven Docker Desktop bind source; a fresh %TEMP% directory intermittently
  // presents as EMPTY to a new container's bind on Windows, which silently skips the realm
  // import). Project-scoped subdirectory; removed in finally.
  const realmDir = rehearsal
    ? join(ROOT, "deploy", "staging", ".rendered", `rehearsal-${project}`, "keycloak-import")
    : join(ROOT, "deploy", "staging", ".rendered", "keycloak-import");
  renderRealm(env, realmDir);
  if (envOut) {
    if (existsSync(envOut) && createHash("sha256").update(readFileSync(envOut)).digest("hex") !== manifest.envFileSha256) {
      die(`--env-out ${envOut} exists with DIFFERENT content — move it away first (never silently overwrite secrets)`);
    }
    writeFileSync(envOut, envText, { encoding: "utf8", mode: 0o600 });
    log(`restored config bundle written to ${envOut}`);
  }

  const composeFiles = [
    "-f", join(ROOT, "deploy", "compose.yaml"),
    "-f", join(ROOT, "deploy", "compose.staging.yaml"),
    ...(rehearsal ? ["-f", join(ROOT, "deploy", "compose.rehearsal.yaml")] : []),
  ];
  const composeEnv = {
    ...process.env, ...env,
    OIDC_ISSUER_URI: "http://localhost:8081/realms/datapulse",
    ...(rehearsal ? { REHEARSAL_REALM_DIR: realmDir } : {}),
    MSYS_NO_PATHCONV: "1",
  };
  const compose = (args, opts = {}) => spawnSync("docker", ["compose", "-p", project, ...composeFiles, ...args],
    { cwd: ROOT, env: composeEnv, encoding: "utf8", ...opts });
  const composeOk = (args, what, opts = {}) => {
    const result = compose(args, { stdio: "inherit", encoding: undefined, ...opts });
    if (result.status !== 0) die(`${what} failed`);
  };

  try {
    // ---------- destroy target and rebuild from empty volumes + frozen migrations ----------
    log(`destroying target project ${project} (containers AND volumes) — confirmed by --confirm`);
    composeOk(["down", "-v", "--remove-orphans"], "target teardown");
    log("bringing up empty databases (initdb applies the frozen migration chain + role bootstrap)...");
    composeOk(["up", "-d", "--wait", "--wait-timeout", "300", "database", "keycloak-db"], "database bring-up");
    const schemaReadyAt = Date.now();

    // ---------- data-only load ----------
    log(`loading application data (${appDump.length} bytes, custom-format, triggers bypassed as superuser)...`);
    const tables = compose(["exec", "-T", "database", "psql", "-tAX", "-U", "postgres", "-d", "datapulse", "-c",
      "SELECT string_agg(format('%I.%I', schemaname, tablename), ', ') FROM pg_tables WHERE schemaname LIKE 'mdm_%';"]);
    if (tables.status !== 0 || !(tables.stdout ?? "").trim()) die("cannot enumerate mdm_% tables on the fresh schema");
    const truncate = compose(["exec", "-T", "database", "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-c",
      `SET session_replication_role=replica; TRUNCATE ${(tables.stdout ?? "").trim()} CASCADE;`]);
    if (truncate.status !== 0) die(`pre-load truncate of seeded rows failed: ${(truncate.stdout ?? "") + (truncate.stderr ?? "")}`);
    const load = spawnSync("docker", ["compose", "-p", project, ...composeFiles, "exec", "-T", "database",
      "pg_restore", "-U", "postgres", "-d", "datapulse", "--data-only", "--disable-triggers", "--exit-on-error"],
      { cwd: ROOT, env: composeEnv, input: appDump, maxBuffer: 64 * 1024 * 1024 });
    if (load.status !== 0) die(`pg_restore data load failed: ${(load.stderr ?? Buffer.alloc(0)).toString("utf8").slice(0, 600)}`);
    const dataLoadedAt = Date.now();

    // ---------- identity as code + full stack ----------
    // Docker Desktop (Windows) file-sharing can lag a freshly created bind-source directory:
    // a container created within seconds of the render sees an EMPTY mount, Keycloak "imports"
    // nothing, and login silently breaks. Fail-closed guard: poll a throwaway container's view
    // of the rendered dir until the realm file is REALLY visible through the bind layer.
    log("verifying the rendered realm is visible through the container bind layer...");
    const versions = JSON.parse(readFileSync(join(ROOT, "versions.json"), "utf8"));
    const probeImage = `postgres:${versions.postgres}-alpine${versions.alpine}`;
    let bindVisible = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const probe = spawnSync("docker", ["run", "--rm", "-v", `${realmDir}:/bindprobe:ro`, "--entrypoint", "ls", probeImage, "/bindprobe"],
        { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
      if ((probe.stdout ?? "").includes("datapulse-realm.json")) { bindVisible = true; break; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
    if (!bindVisible) die("the rendered realm never became visible to a container bind — refusing to start Keycloak against an empty import (login would silently break)");
    log("starting Keycloak (realm re-import from the in-repo template + restored secrets) and the full stack...");
    composeOk(["up", "-d", "--build", "--wait", "--wait-timeout", "420"], "full stack bring-up");
    // Post-condition, fail-closed: the realm must ACTUALLY exist in Keycloak (an empty import
    // still reports success). Polled: the main HTTP port can transiently answer 503 while
    // Keycloak finishes bootstrapping even after the management readiness probe went UP.
    let realmStatus = "";
    for (let attempt = 0; attempt < 30; attempt++) {
      const realmCheck = compose(["exec", "-T", "keycloak", "bash", "-c",
        "exec 3<>/dev/tcp/localhost/8080; printf 'GET /realms/datapulse/.well-known/openid-configuration HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3; head -1 <&3"]);
      realmStatus = (realmCheck.stdout ?? "").trim();
      if (/ 200 /.test(realmStatus + " ")) break;
      if (/ 404 /.test(realmStatus + " ") && attempt >= 5) break; // realm truly absent
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    }
    if (!/ 200 /.test(realmStatus + " ")) {
      die(`the datapulse realm is NOT present after the import (${realmStatus || "no response"}) — identity restore failed; do not hand this instance to users`);
    }
    log("identity restore verified: the datapulse realm answers inside the instance");
    const stackUpAt = Date.now();

    // ---------- live post-checks ----------
    const invariants = spawnSync("docker", ["compose", "-p", project, ...composeFiles, "exec", "-T", "database",
      "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", "postgres", "-d", "datapulse"],
      { cwd: ROOT, env: composeEnv, input: readFileSync(join(ROOT, "database", "verify-invariants.sql")), encoding: "utf8" });
    if (invariants.status !== 0) die(`post-restore invariant verification FAILED: ${(invariants.stdout ?? "") + (invariants.stderr ?? "")}`.slice(0, 800));
    log("post-restore invariant verification passed (database/verify-invariants.sql)");

    const seconds = (from, to) => ((to - from) / 1000).toFixed(1);
    log(`RESTORE COMPLETE into project ${project} in ${seconds(startedAt, stackUpAt)}s total ` +
      `(verify ${seconds(startedAt, verifiedAt)}s, schema ${seconds(verifiedAt, schemaReadyAt)}s, ` +
      `data ${seconds(schemaReadyAt, dataLoadedAt)}s, stack ${seconds(dataLoadedAt, stackUpAt)}s; ` +
      `backup ${manifest.name}, commit ${(manifest.commit ?? "").slice(0, 12)})`);
    log(rehearsal
      ? `rehearsal endpoints: UI http://localhost:${process.env.REHEARSAL_WEB_PORT ?? 28080} | Keycloak http://localhost:${process.env.REHEARSAL_KC_PORT ?? 28081}`
      : "production endpoints: UI http://localhost:8080 | Keycloak http://localhost:8081");
  } finally {
    if (rehearsal) {
      // The rendered realm (contains secrets) is transient for rehearsals.
      rmSync(scratch, { recursive: true, force: true });
      rmSync(join(ROOT, "deploy", "staging", ".rendered", `rehearsal-${project}`), { recursive: true, force: true });
    }
  }
}

function verifyCli(argv) {
  const dir = argv.find((a) => !a.startsWith("--"));
  if (!dir) die("usage: node tools/restore.mjs verify <backupDir> [--allow-commit-mismatch]");
  const passphrase = loadPassphrase();
  const problems = verifyBackup(resolve(dir), { passphrase, requireCommitMatch: !argv.includes("--allow-commit-mismatch") });
  if (problems.length) die(`VERIFY FAILED: ${problems.length} problem(s)`);
  log("VERIFY PASSED");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "verify": verifyCli(rest); break;
    case "restore": restore(rest); break;
    default:
      process.stdout.write("usage: node tools/restore.mjs <verify <dir>|restore <dir> --project <name> --confirm <name> [--rehearsal] [--allow-commit-mismatch] [--env-out <path>]>\n");
      process.exit(cmd ? 1 : 0);
  }
}
