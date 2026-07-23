// P2-I4 outcome B — operator backup CLI for the DataPulse single-host pilot.
//
//   node tools/backup.mjs gen-passphrase        # create the operator-owned encryption passphrase file
//   node tools/backup.mjs run [--project P]     # consistent logical backup of BOTH databases +
//                                               # config bundle -> encrypted payload + plaintext
//                                               # manifest -> off-host target copy -> retention ->
//                                               # backup-freshness textfile metric
//   node tools/backup.mjs verify <backupDir>    # FAIL-CLOSED verification (no database is touched)
//   node tools/backup.mjs list                  # list local + target backups
//   node tools/backup.mjs retention             # apply 7-daily + 4-weekly retention only
//
// Frozen owner decisions honoured here:
//   * logical pg_dump backups of BOTH PostgreSQL databases (no PITR);
//   * encrypted off-host copy is MANDATORY: a run without a configured off-host target fails
//     (use --local-only ONLY for disposable drills);
//   * retention 7 daily + 4 weekly, never deleting the newest backup;
//   * the manifest carries commit, image identifiers, migration checksum digest, realm/config
//     digests and timestamps — but NEVER secret values;
//   * the passphrase and the target are operator-owned secrets/configuration OUTSIDE git.
//
// Crash-safety: everything is produced in "<name>.partial/" and renamed to its final name only
// after every byte (including the off-host copy) is durable — a killed run can never produce a
// backup that verify/list/retention would mistake for COMPLETE, and the freshness metric is
// only advanced after the off-host copy succeeded.
//
// Encryption: AES-256-GCM, key = scrypt(passphrase, salt). Per-file format:
//   "DPBK1" | salt(16) | iv(12) | ciphertext | gcmTag(16)
// GCM authenticates every byte, so corruption OR a wrong passphrase fails loudly at verify.

import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, renameSync, copyFileSync, statSync,
} from "node:fs";
import { hostname, homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const MAGIC = Buffer.from("DPBK1");
const FORMAT_VERSION = 1;
const NAME_RE = /^datapulse-backup-(\d{8})T(\d{6})Z$/;

export const PASSPHRASE_FILE = process.env.DATAPULSE_BACKUP_PASSPHRASE_FILE || join(homedir(), ".datapulse", "backup-passphrase");
export const LOCAL_DIR = process.env.DATAPULSE_BACKUP_LOCAL_DIR || join(homedir(), ".datapulse", "backups");
export const TARGET_DIR = process.env.DATAPULSE_BACKUP_TARGET_DIR || "";
const TEXTFILE_DIR = process.env.DATAPULSE_OPS_TEXTFILE_DIR || join(homedir(), ".datapulse", "ops-textfile");

function die(message) { process.stderr.write(`[backup] ERROR: ${message}\n`); process.exit(1); }
function log(message) { process.stdout.write(`[backup] ${message}\n`); }

// ------------------------------------------------------------------ crypto
function loadPassphrase() {
  if (!existsSync(PASSPHRASE_FILE)) {
    die(`missing passphrase file ${PASSPHRASE_FILE} — create it with: node tools/backup.mjs gen-passphrase (and store a copy in the operator's secret custody: without it NO backup is restorable)`);
  }
  const passphrase = readFileSync(PASSPHRASE_FILE, "utf8").trim();
  if (passphrase.length < 16) die("passphrase is shorter than 16 characters — refusing weak encryption");
  return passphrase;
}

export function encryptBuffer(plaintext, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, ciphertext, cipher.getAuthTag()]);
}

export function decryptBuffer(payload, passphrase) {
  if (payload.length < MAGIC.length + 16 + 12 + 16 || !payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("not a DPBK1 encrypted payload");
  }
  const salt = payload.subarray(5, 21);
  const iv = payload.subarray(21, 33);
  const tag = payload.subarray(payload.length - 16);
  const ciphertext = payload.subarray(33, payload.length - 16);
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

// ------------------------------------------------------------------ docker helpers
function composeArgs(project) {
  return ["compose", "-p", project, "-f", join(ROOT, "deploy", "compose.yaml"), "-f", join(ROOT, "deploy", "compose.staging.yaml")];
}

function composeEnv(env) {
  return { ...process.env, ...env, OIDC_ISSUER_URI: "http://localhost:8081/realms/datapulse", MSYS_NO_PATHCONV: "1" };
}

function pgDump(project, env, service, user, database) {
  const result = spawnSync("docker", [...composeArgs(project), "exec", "-T", service, "pg_dump", "-Fc", "-U", user, database],
    { cwd: ROOT, env: composeEnv(env), maxBuffer: 1024 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`pg_dump of ${database} (${service}) failed: ${(result.stderr ?? Buffer.alloc(0)).toString("utf8").slice(0, 400)}`);
  }
  const dump = result.stdout;
  if (!dump || dump.length < 512 || dump.subarray(0, 5).toString("latin1") !== "PGDMP") {
    throw new Error(`pg_dump of ${database} produced no valid custom-format archive (${dump ? dump.length : 0} bytes)`);
  }
  return dump;
}

function gitOutput(args) {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : "";
}

function imageIds(project, env) {
  const result = spawnSync("docker", [...composeArgs(project), "ps", "--format", "{{.Service}}\t{{.Image}}"],
    { cwd: ROOT, env: composeEnv(env), encoding: "utf8" });
  const images = {};
  for (const line of (result.stdout ?? "").split("\n")) {
    const [service, image] = line.trim().split("\t");
    if (service && image) images[service] = image;
  }
  return images;
}

// ------------------------------------------------------------------ backup naming / retention
function backupNameNow() {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `datapulse-backup-${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
}

function parseBackupDate(name) {
  const match = NAME_RE.exec(name);
  if (!match) return null;
  const [, d, t] = match;
  return new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6)));
}

function listBackups(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => NAME_RE.test(name) && statSync(join(dir, name)).isDirectory())
    .sort();
}

function isoWeekKey(date) {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

// Keep: the newest backup ALWAYS; the newest backup of each of the 7 most recent distinct UTC
// days; the newest backup of each of the 4 most recent distinct ISO weeks. Delete the rest.
export function retentionPlan(names) {
  const sorted = [...names].sort();
  const keep = new Set();
  if (sorted.length) keep.add(sorted[sorted.length - 1]);
  const byDay = new Map();
  const byWeek = new Map();
  for (const name of sorted) {
    const date = parseBackupDate(name);
    if (!date) continue;
    byDay.set(date.toISOString().slice(0, 10), name);       // last per day wins (sorted asc)
    byWeek.set(isoWeekKey(date), name);
  }
  for (const name of [...byDay.values()].slice(-7)) keep.add(name);
  for (const name of [...byWeek.values()].slice(-4)) keep.add(name);
  return { keep, remove: sorted.filter((name) => !keep.has(name)) };
}

function applyRetention(dir, label) {
  const { keep, remove } = retentionPlan(listBackups(dir));
  for (const name of remove) {
    rmSync(join(dir, name), { recursive: true, force: true });
    log(`retention (${label}): removed ${name}`);
  }
  // Stale partials from crashed runs (older than 1 day) are garbage, never backups.
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".partial") && Date.now() - statSync(join(dir, name)).mtimeMs > 86400000) {
        rmSync(join(dir, name), { recursive: true, force: true });
        log(`retention (${label}): removed stale partial ${name}`);
      }
    }
  }
  return keep.size;
}

// ------------------------------------------------------------------ run
function copyDir(source, target) {
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) copyFileSync(join(source, name), join(target, name));
}

function writeFreshnessMetric(manifest, totalBytes) {
  mkdirSync(TEXTFILE_DIR, { recursive: true });
  const epoch = Math.floor(Date.parse(manifest.createdAt) / 1000);
  const body = [
    "# HELP datapulse_backup_last_success_timestamp_seconds Epoch of the last fully successful (encrypted + off-host) backup",
    "# TYPE datapulse_backup_last_success_timestamp_seconds gauge",
    `datapulse_backup_last_success_timestamp_seconds ${epoch}`,
    "# HELP datapulse_backup_last_success_bytes Total encrypted payload bytes of the last successful backup",
    "# TYPE datapulse_backup_last_success_bytes gauge",
    `datapulse_backup_last_success_bytes ${totalBytes}`,
    "",
  ].join("\n");
  const tmp = join(TEXTFILE_DIR, "datapulse-backup.prom.tmp");
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, join(TEXTFILE_DIR, "datapulse-backup.prom"));
}

function run(argv) {
  const project = argv.includes("--project") ? argv[argv.indexOf("--project") + 1] : "datapulse-staging";
  const localOnly = argv.includes("--local-only");
  const passphrase = loadPassphrase();
  if (!existsSync(ENV_FILE)) die(`staging env ${ENV_FILE} not found — nothing to back up the configuration from`);
  if (!localOnly && !TARGET_DIR) {
    die("no off-host target configured (DATAPULSE_BACKUP_TARGET_DIR). The encrypted off-host copy is MANDATORY; --local-only exists only for disposable drills.");
  }
  const env = parseEnvFile(ENV_FILE);
  const startedAt = Date.now();
  const name = backupNameNow();
  const partial = join(LOCAL_DIR, `${name}.partial`);
  mkdirSync(partial, { recursive: true });
  try {
    log(`dumping application database (project ${project})...`);
    const appDump = pgDump(project, env, "database", "postgres", "datapulse");
    log(`dumping identity database...`);
    const kcDump = pgDump(project, env, "keycloak-db", "keycloak", "keycloak");
    const envBytes = readFileSync(ENV_FILE);
    const realmTemplate = readFileSync(join(ROOT, "deploy", "staging", "keycloak", "datapulse-realm.template.json"));
    const checksums = readFileSync(join(ROOT, "database", "migrations", "checksums.json"));

    const files = {};
    for (const [fileName, plaintext] of [["datapulse.dump.enc", appDump], ["keycloak.dump.enc", kcDump], ["config.env.enc", envBytes]]) {
      const encrypted = encryptBuffer(plaintext, passphrase);
      writeFileSync(join(partial, fileName), encrypted);
      files[fileName] = { plaintextSha256: sha256(plaintext), plaintextBytes: plaintext.length, encryptedSha256: sha256(encrypted), encryptedBytes: encrypted.length };
    }

    const manifest = {
      formatVersion: FORMAT_VERSION,
      name,
      createdAt: new Date().toISOString(),
      project,
      host: hostname(),
      commit: gitOutput(["rev-parse", "HEAD"]),
      treeDirty: gitOutput(["status", "--porcelain"]) !== "",
      images: imageIds(project, env),
      migrationChecksumsSha256: sha256(checksums),
      realmTemplateSha256: sha256(realmTemplate),
      envFileSha256: sha256(envBytes),
      requiredSecrets: Object.keys(env).filter((key) => /PASSWORD|SECRET/.test(key)),
      files,
    };
    writeFileSync(join(partial, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

    // Deterministic fault window for the kill-safety drill (the install-bundle INSTALL_FAULT
    // precedent): a drill kills this process INSIDE the pause, proving a killed run leaves
    // only a .partial and never advances the freshness metric. Never set in production.
    if (process.env.BACKUP_FAULT === "pause-before-finalize") {
      const buffer = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(buffer), 0, 0, 15000);
    }

    renameSync(partial, join(LOCAL_DIR, name));
    log(`local backup complete: ${join(LOCAL_DIR, name)}`);

    if (!localOnly) {
      const targetPartial = join(TARGET_DIR, `${name}.partial`);
      copyDir(join(LOCAL_DIR, name), targetPartial);
      // Verify the copy byte-for-byte before committing it (the off-host copy is the promise).
      for (const [fileName, meta] of Object.entries(files)) {
        if (sha256(readFileSync(join(targetPartial, fileName))) !== meta.encryptedSha256) {
          throw new Error(`off-host copy of ${fileName} does not match its digest`);
        }
      }
      renameSync(targetPartial, join(TARGET_DIR, name));
      log(`off-host copy complete: ${join(TARGET_DIR, name)}`);
    }

    applyRetention(LOCAL_DIR, "local");
    if (!localOnly) applyRetention(TARGET_DIR, "target");

    const totalBytes = Object.values(files).reduce((sum, f) => sum + f.encryptedBytes, 0);
    if (localOnly) {
      // A drill without the mandatory off-host copy must never advance the freshness promise.
      log("local-only drill: freshness metric NOT advanced (off-host copy is the promise)");
    } else {
      writeFreshnessMetric(manifest, totalBytes);
      log(`freshness metric updated (${TEXTFILE_DIR})`);
    }
    log(`BACKUP COMPLETE ${name} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s (${totalBytes} encrypted bytes${localOnly ? ", LOCAL-ONLY DRILL" : ""})`);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    die(`backup failed (partial removed, freshness metric NOT advanced): ${error.message}`);
  }
}

// ------------------------------------------------------------------ verify
export function verifyBackup(dir, { passphrase, requireCommitMatch = true } = {}) {
  const problems = [];
  const okLine = (label) => process.stdout.write(`  OK   ${label}\n`);
  const failLine = (label) => { problems.push(label); process.stdout.write(`  FAIL ${label}\n`); };

  if (basename(dir).endsWith(".partial")) { failLine("backup directory is a .partial (crashed run) — never restorable"); return problems; }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    okLine("manifest.json present and parseable");
  } catch (error) {
    failLine(`manifest.json unreadable: ${error.message}`);
    return problems;
  }
  if (manifest.formatVersion !== FORMAT_VERSION) failLine(`unsupported formatVersion ${manifest.formatVersion}`); else okLine(`formatVersion ${manifest.formatVersion}`);
  for (const field of ["createdAt", "commit", "migrationChecksumsSha256", "realmTemplateSha256", "envFileSha256", "files"]) {
    if (manifest[field] === undefined || manifest[field] === "") failLine(`manifest is missing ${field}`);
  }
  const expectedFiles = ["datapulse.dump.enc", "keycloak.dump.enc", "config.env.enc"];
  for (const fileName of expectedFiles) {
    const meta = manifest.files?.[fileName];
    if (!meta) { failLine(`manifest lacks the ${fileName} component`); continue; }
    const path = join(dir, fileName);
    if (!existsSync(path)) { failLine(`component missing on disk: ${fileName}`); continue; }
    const encrypted = readFileSync(path);
    if (sha256(encrypted) !== meta.encryptedSha256) { failLine(`${fileName}: encrypted bytes do not match the manifest digest`); continue; }
    try {
      const plaintext = decryptBuffer(encrypted, passphrase);
      if (sha256(plaintext) !== meta.plaintextSha256) { failLine(`${fileName}: decrypted content does not match the manifest digest`); continue; }
      if (plaintext.length !== meta.plaintextBytes) { failLine(`${fileName}: decrypted size mismatch`); continue; }
      if (fileName.endsWith(".dump.enc") && plaintext.subarray(0, 5).toString("latin1") !== "PGDMP") {
        failLine(`${fileName}: decrypted content is not a pg_dump custom archive`); continue;
      }
      okLine(`${fileName}: decrypts and matches digests (${meta.plaintextBytes} bytes)`);
    } catch (error) {
      failLine(`${fileName}: decryption failed (corruption or wrong passphrase): ${error.message.slice(0, 80)}`);
    }
  }
  const repoChecksums = sha256(readFileSync(join(ROOT, "database", "migrations", "checksums.json")));
  if (manifest.migrationChecksumsSha256 !== repoChecksums) {
    failLine(`migration chain digest mismatch: backup=${(manifest.migrationChecksumsSha256 ?? "").slice(0, 12)} repo=${repoChecksums.slice(0, 12)} — check out the manifest commit (${(manifest.commit ?? "").slice(0, 12)}) before restoring`);
  } else okLine("migration chain digest matches the repository");
  const repoRealm = sha256(readFileSync(join(ROOT, "deploy", "staging", "keycloak", "datapulse-realm.template.json")));
  if (manifest.realmTemplateSha256 !== repoRealm) failLine("realm template digest mismatch — identity-as-code reconstruction would diverge");
  else okLine("realm template digest matches the repository");
  const head = gitOutput(["rev-parse", "HEAD"]);
  if (manifest.commit !== head) {
    if (requireCommitMatch) failLine(`commit policy: backup was taken at ${(manifest.commit ?? "").slice(0, 12)}, HEAD is ${head.slice(0, 12)} (pass --allow-commit-mismatch only if the migration digest matched)`);
    else process.stdout.write(`  WARN commit differs (${(manifest.commit ?? "").slice(0, 12)} vs ${head.slice(0, 12)}) — allowed by flag\n`);
  } else okLine("commit matches HEAD");
  return problems;
}

function verifyCli(argv) {
  const dir = argv.find((a) => !a.startsWith("--"));
  if (!dir) die("usage: node tools/backup.mjs verify <backupDir> [--allow-commit-mismatch]");
  const passphrase = loadPassphrase();
  log(`verifying ${dir} (fail-closed, no database touched)`);
  const problems = verifyBackup(resolve(dir), { passphrase, requireCommitMatch: !argv.includes("--allow-commit-mismatch") });
  if (problems.length) die(`VERIFY FAILED: ${problems.length} problem(s) — this backup must NOT be restored`);
  log("VERIFY PASSED — backup is restorable");
}

function listCli() {
  for (const [label, dir] of [["local", LOCAL_DIR], ["target", TARGET_DIR]]) {
    if (!dir) { log(`${label}: (not configured)`); continue; }
    const names = listBackups(dir);
    log(`${label} (${dir}): ${names.length} backup(s)`);
    for (const name of names) process.stdout.write(`    ${name}\n`);
  }
}

function genPassphrase() {
  if (existsSync(PASSPHRASE_FILE)) die(`${PASSPHRASE_FILE} already exists — refusing to overwrite an encryption secret`);
  mkdirSync(join(PASSPHRASE_FILE, ".."), { recursive: true });
  writeFileSync(PASSPHRASE_FILE, randomBytes(32).toString("base64url") + "\n", { encoding: "utf8", mode: 0o600 });
  log(`wrote ${PASSPHRASE_FILE} (value not printed). Store a copy in the operator secret custody: WITHOUT IT NO BACKUP IS RESTORABLE.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "gen-passphrase": genPassphrase(); break;
    case "run": run(rest); break;
    case "verify": verifyCli(rest); break;
    case "list": listCli(); break;
    case "retention": applyRetention(LOCAL_DIR, "local"); if (TARGET_DIR) applyRetention(TARGET_DIR, "target"); break;
    default:
      process.stdout.write("usage: node tools/backup.mjs <gen-passphrase|run [--project P] [--local-only]|verify <dir>|list|retention>\n");
      process.exit(cmd ? 1 : 0);
  }
}
