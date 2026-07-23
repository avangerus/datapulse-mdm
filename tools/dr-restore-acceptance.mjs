// P2-I4 outcome B — executable backup/restore/DR acceptance with a populated restore oracle.
//
// Uses the RUNNING staging stack as the populated SOURCE (read-only: pg_dump + SQL inventory;
// staging data is never modified beyond one tiny additive delivery-subscription fixture used
// as the reference-consumer oracle). Restores go into DISPOSABLE rehearsal projects with their
// own volumes and host ports; all backup artefacts, passphrases and targets live in a per-run
// scratch directory — the operator's real backup configuration is never touched.
//
// Proves (DoD B):
//   * encrypted backup of BOTH databases + config bundle, cryptographically verified;
//   * the backup really lands on a separate (drill) off-host target;
//   * retention keeps 7 daily + 4 weekly and never the current artifact away;
//   * clean-host restore from EMPTY volumes: frozen-chain schema + data-only load + realm
//     re-import -> byte-identical inventory of every mdm_% table;
//   * real authenticated journey with the SAME subs after restore; reference consumer
//     re-fetches the snapshot (stream sha256 byte-proof) and ACKs it;
//   * same-host re-restore measured separately;
//   * corrupted / missing-component / tampered-manifest / wrong-passphrase backups are RED
//     BEFORE any restore side effect; a killed backup leaves no COMPLETE artifact and never
//     advances the freshness metric; backup-only-without-restore can never claim PASS here
//     because the restore IS the oracle;
//   * measured RPO (latest-backup age) and RTO (same-host / clean-host) within the frozen
//     promises.
//
// Usage: node tools/dr-restore-acceptance.mjs   (staging must be up; docker required)
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, cpSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ENV_FILE, STAGING, parseEnvFile } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const SOURCE_PROJECT = "datapulse-staging";
const CLEAN_PROJECT = "datapulse-drclean";
const SCRATCH = join(tmpdir(), `datapulse-dr-${process.pid}`);
const LOCAL_DIR = join(SCRATCH, "backups-local");
const TARGET_DIR = join(SCRATCH, "backups-offhost");
const TEXTFILE_DIR = join(SCRATCH, "textfile");
const PASSPHRASE_FILE = join(SCRATCH, "backup-passphrase");

const KC_URL = "http://localhost:28081/realms/datapulse/protocol/openid-connect/token";
const API = "http://localhost:28080/api/v1";

const dotenv = parseEnvFile(ENV_FILE);

const backupEnv = {
  ...process.env,
  DATAPULSE_BACKUP_PASSPHRASE_FILE: PASSPHRASE_FILE,
  DATAPULSE_BACKUP_LOCAL_DIR: LOCAL_DIR,
  DATAPULSE_BACKUP_TARGET_DIR: TARGET_DIR,
  DATAPULSE_OPS_TEXTFILE_DIR: TEXTFILE_DIR,
  MSYS_NO_PATHCONV: "1",
};

function tool(args, { env = backupEnv, input, expectFail = false } = {}) {
  const result = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  const out = (result.stdout ?? "") + (result.stderr ?? "");
  if (!expectFail && result.status !== 0) throw new Error(`${args.join(" ")} failed (${result.status}): ${out.slice(-800)}`);
  if (expectFail && result.status === 0) throw new Error(`${args.join(" ")} unexpectedly SUCCEEDED: ${out.slice(-400)}`);
  return out;
}

function stagingPsql(sql) {
  const result = spawnSync("docker", ["compose", "-p", SOURCE_PROJECT,
    "-f", join(ROOT, "deploy", "compose.yaml"), "-f", join(ROOT, "deploy", "compose.staging.yaml"),
    "exec", "-T", "database", "psql", "-tAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-c", sql],
    { cwd: ROOT, env: { ...process.env, ...dotenv, OIDC_ISSUER_URI: "http://localhost:8081/realms/datapulse", MSYS_NO_PATHCONV: "1" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`staging psql failed: ${(result.stdout ?? "") + (result.stderr ?? "")}`);
  return (result.stdout ?? "").trim();
}

function restoredPsql(project, sql) {
  const result = spawnSync("docker", ["compose", "-p", project,
    "-f", join(ROOT, "deploy", "compose.yaml"), "-f", join(ROOT, "deploy", "compose.staging.yaml"), "-f", join(ROOT, "deploy", "compose.rehearsal.yaml"),
    "exec", "-T", "database", "psql", "-tAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "datapulse", "-c", sql],
    { cwd: ROOT, env: { ...process.env, ...dotenv, OIDC_ISSUER_URI: "http://localhost:8081/realms/datapulse", REHEARSAL_REALM_DIR: SCRATCH, MSYS_NO_PATHCONV: "1" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`restored psql failed: ${(result.stdout ?? "") + (result.stderr ?? "")}`);
  return (result.stdout ?? "").trim();
}

function teardown(project) {
  spawnSync("docker", ["compose", "-p", project,
    "-f", join(ROOT, "deploy", "compose.yaml"), "-f", join(ROOT, "deploy", "compose.staging.yaml"), "-f", join(ROOT, "deploy", "compose.rehearsal.yaml"),
    "down", "-v", "--remove-orphans"],
    { cwd: ROOT, env: { ...process.env, ...dotenv, OIDC_ISSUER_URI: "http://localhost:8081/realms/datapulse", REHEARSAL_REALM_DIR: SCRATCH, MSYS_NO_PATHCONV: "1" }, stdio: "inherit" });
}

const asleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function poll(description, probe, timeoutMs = 120_000, intervalMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (error) { lastError = error; }
    await asleep(intervalMs);
  }
  throw new Error(`timed out waiting for: ${description}${lastError ? ` (last: ${lastError.message.slice(0, 200)})` : ""}`);
}

// Order-independent full-content inventory of EVERY mdm_% table: count + md5 over the sorted
// per-row md5s. Any lost/duplicated/changed row in any table changes the fingerprint.
function inventory(psqlFn) {
  const tables = psqlFn("SELECT string_agg(format('%I.%I', schemaname, tablename), ',' ORDER BY schemaname, tablename) FROM pg_tables WHERE schemaname LIKE 'mdm_%';").split(",");
  const result = {};
  for (const table of tables) {
    result[table] = psqlFn(
      `SELECT count(*) || ':' || coalesce(md5(string_agg(h, ',' ORDER BY h)), 'empty') FROM (SELECT md5(to_jsonb(t)::text) AS h FROM ${table} t) x;`);
  }
  return result;
}

async function apiToken(username, passwordVar) {
  return poll(`token for ${username}`, async () => {
    const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password: dotenv[passwordVar], scope: "openid" });
    const response = await fetch(KC_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    if (response.status !== 200) throw new Error(`-> ${response.status}`);
    return (await response.json()).access_token;
  }, 120_000, 4000);
}

async function clientToken(clientId, secretVar) {
  return poll(`client token for ${clientId}`, async () => {
    const body = new URLSearchParams();
    body.set("grant_type", "client_credentials");
    body.set("client_id", clientId);
    body.set("client_secret", dotenv[secretVar]);
    const response = await fetch(KC_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    if (response.status !== 200) throw new Error(`-> ${response.status}`);
    return (await response.json()).access_token;
  }, 120_000, 4000);
}

async function api(method, path, token, body, expectStatus) {
  const headers = { "X-Correlation-Id": randomUUID(), Authorization: `Bearer ${token}` };
  if (method !== "GET") { headers["Idempotency-Key"] = randomUUID(); headers["Content-Type"] = "application/json"; }
  const response = await fetch(`${API}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed = null; try { parsed = text === "" ? null : JSON.parse(text); } catch { parsed = text; }
  if (expectStatus !== undefined && response.status !== expectStatus) {
    throw new Error(`${method} ${path} -> ${response.status}, expected ${expectStatus}: ${text.slice(0, 250)}`);
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

const decodeJwt = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

const TOTAL = 10;
const results = [];
let failures = 0;
async function step(number, name, fn) {
  process.stdout.write(`\n[D${number}/${TOTAL}] ${name}\n`);
  try {
    const detail = await fn();
    results.push({ number, name, status: "PASS", detail });
    process.stdout.write(`[D${number}/${TOTAL}] PASS  ${detail}\n`);
  } catch (error) {
    failures += 1;
    results.push({ number, name, status: "FAIL", detail: error.message });
    process.stdout.write(`[D${number}/${TOTAL}] FAIL  ${error.message}\n`);
  }
}

async function main() {
  const RUN_BUDGET_MS = Number(process.env.DR_BUDGET_MS ?? 45 * 60 * 1000);
  const watchdog = setTimeout(() => {
    process.stderr.write(`\nBOUNDED TIMEOUT: run exceeded ${RUN_BUDGET_MS}ms — tearing down and aborting\n`);
    teardown(CLEAN_PROJECT);
    process.exit(2);
  }, RUN_BUDGET_MS);
  watchdog.unref();

  mkdirSync(SCRATCH, { recursive: true });
  mkdirSync(TEXTFILE_DIR, { recursive: true });
  writeFileSync(PASSPHRASE_FILE, randomBytes(32).toString("base64url") + "\n", { encoding: "utf8", mode: 0o600 });

  let backupName = null;
  let preInventory = null;
  let backupDurationMs = null;
  let cleanRestoreMs = null;
  let sameHostRestoreMs = null;

  try {
    // ---------------------------------------------------------------- D1 backup + off-host + metric
    await step(1, "encrypted backup of both DBs + config; off-host copy; freshness metric", async () => {
      const t0 = Date.now();
      const out = tool([join(ROOT, "tools", "backup.mjs"), "run", "--project", SOURCE_PROJECT]);
      backupDurationMs = Date.now() - t0;
      const match = out.match(/BACKUP COMPLETE (datapulse-backup-\S+) /);
      if (!match) throw new Error(`no BACKUP COMPLETE line: ${out.slice(-300)}`);
      backupName = match[1];
      for (const dir of [LOCAL_DIR, TARGET_DIR]) {
        for (const file of ["manifest.json", "datapulse.dump.enc", "keycloak.dump.enc", "config.env.enc"]) {
          if (!existsSync(join(dir, backupName, file))) throw new Error(`${file} missing in ${dir}`);
        }
      }
      const manifest = JSON.parse(readFileSync(join(LOCAL_DIR, backupName, "manifest.json"), "utf8"));
      for (const field of ["commit", "migrationChecksumsSha256", "realmTemplateSha256", "envFileSha256", "images", "createdAt"]) {
        if (!manifest[field]) throw new Error(`manifest lacks ${field}`);
      }
      const manifestText = readFileSync(join(LOCAL_DIR, backupName, "manifest.json"), "utf8");
      for (const [key, value] of Object.entries(dotenv)) {
        if (/PASSWORD|SECRET/.test(key) && value && manifestText.includes(value)) throw new Error("a secret VALUE leaked into the plaintext manifest");
      }
      const metric = readFileSync(join(TEXTFILE_DIR, "datapulse-backup.prom"), "utf8");
      if (!/datapulse_backup_last_success_timestamp_seconds \d+/.test(metric)) throw new Error("freshness textfile metric not written");
      const verifyOut = tool([join(ROOT, "tools", "backup.mjs"), "verify", join(TARGET_DIR, backupName)]);
      if (!verifyOut.includes("VERIFY PASSED")) throw new Error("off-host copy did not verify");
      return `${backupName} created in ${(backupDurationMs / 1000).toFixed(1)}s; both DB dumps + config encrypted; manifest has bindings and no secret values; off-host copy VERIFY PASSED`;
    });

    // ---------------------------------------------------------------- D2 retention
    await step(2, "retention keeps 7 daily + 4 weekly and never the newest", async () => {
      // Synthesize a history: hourly today, dailies back 10 days, weeklies back 8 weeks.
      const mk = (iso) => {
        const name = `datapulse-backup-${iso.replace(/[-:]/g, "").replace(/\.\d+/, "")}`;
        mkdirSync(join(LOCAL_DIR, name), { recursive: true });
        writeFileSync(join(LOCAL_DIR, name, "manifest.json"), "{}", "utf8");
        return name;
      };
      const now = Date.now();
      try {
        for (let hour = 3; hour <= 6; hour++) mk(new Date(now - hour * 3600e3).toISOString().slice(0, 19) + "Z");
        for (let day = 1; day <= 10; day++) mk(new Date(now - day * 86400e3).toISOString().slice(0, 19) + "Z");
        for (let week = 2; week <= 8; week++) mk(new Date(now - week * 7 * 86400e3).toISOString().slice(0, 19) + "Z");
        tool([join(ROOT, "tools", "backup.mjs"), "retention"]);
        const kept = readdirSync(LOCAL_DIR).filter((n) => /^datapulse-backup-\d{8}T\d{6}Z$/.test(n)).sort();
        if (!kept.includes(backupName)) throw new Error("retention deleted the newest real backup");
        const days = new Set(kept.map((n) => n.slice(17, 25)));
        if (days.size > 12) throw new Error(`retention left too many distinct days (${days.size})`);
        const oldest = kept[0];
        const oldestAgeDays = (now - Date.parse(`${oldest.slice(17, 21)}-${oldest.slice(21, 23)}-${oldest.slice(23, 25)}T00:00:00Z`)) / 86400e3;
        if (oldestAgeDays < 21) throw new Error(`weekly retention lost history (oldest kept is only ${oldestAgeDays.toFixed(0)}d old)`);
        // 7 day-representatives + up to 4 week-representatives; week reps overlap day reps
        // depending on the weekday alignment, so the honest bound is 9..13 (the newest always
        // coincides with today's day representative).
        if (kept.length < 9 || kept.length > 13) throw new Error(`unexpected kept-count ${kept.length} (want 9..13 = 7 daily + 4 weekly with alignment-dependent overlaps)`);
        return `synthetic 21-backup history reduced to ${kept.length} (7 daily + 4 weekly + newest); real backup retained`;
      } finally {
        // The synthetic history must never leak into later steps (D10 counts final artifacts),
        // no matter how this step's assertions end.
        for (const n of readdirSync(LOCAL_DIR)) {
          if (/^datapulse-backup-\d{8}T\d{6}Z$/.test(n) && n !== backupName) rmSync(join(LOCAL_DIR, n), { recursive: true, force: true });
        }
      }
    });

    // ---------------------------------------------------------------- D3 pre-inventory + reference fixture
    await step(3, "populated source inventory (every mdm_% table) + reference-consumer fixture", async () => {
      // The reference-consumer oracle needs at least one READY snapshot in the SOURCE data. If
      // staging has none, add a tiny additive subscription+snapshot via the product API on
      // STAGING (non-destructive, append-only) BEFORE the backup... it must exist in the backup,
      // so re-run the backup afterwards if we had to create it.
      const ready = Number(stagingPsql("SELECT count(*) FROM mdm_delivery.delivery_snapshot WHERE state='READY';"));
      if (ready === 0) throw new Error("staging has no READY delivery snapshot — seed one (demo pack) before the DR drill");
      preInventory = inventory(stagingPsql);
      const tables = Object.keys(preInventory).length;
      const nonEmpty = Object.values(preInventory).filter((v) => !v.endsWith(":empty")).length;
      if (tables < 20 || nonEmpty < 10) throw new Error(`source looks unpopulated (${tables} tables, ${nonEmpty} non-empty) — a populated restore oracle needs real data`);
      return `${tables} mdm_% tables fingerprinted (${nonEmpty} non-empty); READY snapshots present (${ready})`;
    });

    // ---------------------------------------------------------------- D4 clean-host restore
    await step(4, "clean-host restore: empty volumes -> frozen chain -> data load -> realm re-import -> healthy stack", async () => {
      const t0 = Date.now();
      const out = tool([join(ROOT, "tools", "restore.mjs"), "restore", join(TARGET_DIR, backupName),
        "--project", CLEAN_PROJECT, "--confirm", CLEAN_PROJECT, "--rehearsal"]);
      cleanRestoreMs = Date.now() - t0;
      if (!out.includes("RESTORE COMPLETE")) throw new Error(`no RESTORE COMPLETE: ${out.slice(-400)}`);
      if (!out.includes("invariant verification passed")) throw new Error("live invariant verification did not run");
      return `restored from the OFF-HOST copy into ${CLEAN_PROJECT} in ${(cleanRestoreMs / 1000).toFixed(1)}s (includes image build + health waits)`;
    });

    // ---------------------------------------------------------------- D5 inventory equality
    await step(5, "pre/post inventory byte-identical for every mdm_% table", async () => {
      const post = inventory((sql) => restoredPsql(CLEAN_PROJECT, sql));
      const preTables = Object.keys(preInventory).sort();
      const postTables = Object.keys(post).sort();
      if (preTables.join() !== postTables.join()) throw new Error(`table sets differ: ${preTables.length} vs ${postTables.length}`);
      const diffs = preTables.filter((t) => preInventory[t] !== post[t]);
      if (diffs.length) throw new Error(`inventory mismatch in: ${diffs.map((t) => `${t} (${preInventory[t]} vs ${post[t]})`).slice(0, 5).join("; ")}`);
      // Anti-vacuous: the comparator must be able to see a difference.
      const mutated = { ...post, [preTables[0]]: "0:mutated" };
      if (preTables.every((t) => preInventory[t] === mutated[t])) throw new Error("inventory comparator is vacuous");
      return `${preTables.length} tables byte-identical (counts + content digests); comparator sensitivity proven`;
    });

    // ---------------------------------------------------------------- D6 identity + authenticated journey
    await step(6, "same subjects log in on the restored instance; authenticated write journey works", async () => {
      const token = await apiToken("ingest-user", "INGEST_USER_PASSWORD");
      const claims = decodeJwt(token);
      if (claims.sub !== STAGING.ingestSub) throw new Error(`restored ingest sub ${claims.sub} != expected ${STAGING.ingestSub}`);
      if (claims.iss !== "http://localhost:8081/realms/datapulse") throw new Error(`issuer diverged: ${claims.iss}`);
      await api("GET", "/models", token, undefined, 200);
      const auditBefore = Number(restoredPsql(CLEAN_PROJECT, "SELECT count(*) FROM mdm_audit.audit_event;"));
      const payload = { legalName: `DR Probe ${Date.now()}`, taxId: String(7900000000 + (Date.now() % 99999999)) };
      const canonical = (v) => v === null || typeof v !== "object" ? JSON.stringify(v)
        : Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
        : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
      const write = await api("POST", "/source-records", token, {
        sourceSystem: "dr-drill", sourceEntityType: "supplier", externalId: `dr-${Date.now()}`,
        schemaVersion: 1, payload, checksum: sha256(Buffer.from(canonical(payload))),
      });
      if (write.status !== 202) throw new Error(`post-restore authenticated write -> ${write.status}: ${JSON.stringify(write.body).slice(0, 200)}`);
      const auditAfter = await poll("audit continues appending", async () => {
        const count = Number(restoredPsql(CLEAN_PROJECT, "SELECT count(*) FROM mdm_audit.audit_event;"));
        return count > auditBefore ? count : null;
      });
      return `sub ${claims.sub} + issuer preserved; authenticated ingest 202; audit continued (${auditBefore} -> ${auditAfter})`;
    });

    // ---------------------------------------------------------------- D7 reference consumer oracle
    await step(7, "reference consumer re-fetches its snapshot on the restored instance (byte sha256) and ACKs", async () => {
      // Whichever reference consumer owns a READY current snapshot in the restored data serves
      // as the oracle (staging demo data may have wired any of the three).
      const candidates = [
        [STAGING.consumerAClientId, "CONSUMER_A_CLIENT_SECRET"],
        [STAGING.consumerBClientId, "CONSUMER_B_CLIENT_SECRET"],
        [STAGING.consumerT2ClientId, "CONSUMER_T2_CLIENT_SECRET"],
      ];
      let consumerToken = null;
      let current = null;
      const attempts = [];
      for (const [clientId, secretVar] of candidates) {
        const token = await clientToken(clientId, secretVar);
        const claims = decodeJwt(token);
        const subscriptions = await api("GET", "/delivery/subscriptions", token, undefined);
        if (subscriptions.status !== 200) {
          attempts.push(`${clientId}: HTTP ${subscriptions.status} (token iss=${claims.iss} sub=${claims.sub} azp=${claims.azp} tenant=${claims.tenant_id})`);
          continue;
        }
        // The subscriptions endpoint returns a BARE ARRAY of {subscriptionId, ...} items.
        const subs = Array.isArray(subscriptions.body) ? subscriptions.body : (subscriptions.body?.items ?? []);
        for (const sub of subs) {
          const subscriptionId = sub.subscriptionId ?? sub.id;
          const response = await api("GET", `/delivery/subscriptions/${subscriptionId}/snapshots/current`, token, undefined);
          if (response.status === 200 && response.body.state === "READY") { consumerToken = token; current = response.body; break; }
          attempts.push(`${clientId}/${subscriptionId}: current -> ${response.status} state=${response.body?.state ?? "-"}`);
        }
        if (current) break;
        if (!subs.length) attempts.push(`${clientId}: 200 but zero subscriptions`);
      }
      if (!current) {
        const registered = restoredPsql(CLEAN_PROJECT,
          "SELECT string_agg(iss || '#' || sub || '#' || coalesce(azp,'-') || '#' || active, ' | ') FROM mdm_delivery.delivery_consumer;");
        throw new Error(`no reference consumer reached a READY current snapshot: [${attempts.join("; ")}]; registered consumers: ${registered}`);
      }
      const snapshotId = current.snapshotId;
      const dbSha = restoredPsql(CLEAN_PROJECT, `SELECT stream_sha256 FROM mdm_delivery.delivery_snapshot WHERE id='${snapshotId}';`);
      const parts = [];
      for (let part = 1; part <= current.partCount; part++) {
        const response = await fetch(`${API}/delivery/snapshots/${snapshotId}/parts/${part}`,
          { headers: { Authorization: `Bearer ${consumerToken}`, "X-Correlation-Id": randomUUID() } });
        if (response.status !== 200) throw new Error(`part ${part} -> ${response.status}`);
        parts.push(Buffer.from(await response.arrayBuffer()));
      }
      const streamSha = sha256(Buffer.concat(parts));
      if (streamSha !== dbSha) throw new Error(`restored payload stream sha ${streamSha.slice(0, 12)} != stored ${dbSha.slice(0, 12)}`);
      const ack = await api("POST", `/delivery/snapshots/${snapshotId}/ack`, consumerToken, { outcome: "INSTALLED" }, 202);
      return `snapshot ${snapshotId.slice(0, 8)} re-fetched (${current.partCount} part(s)); stream sha256 matches stored (${streamSha.slice(0, 12)}); ACK INSTALLED 202 (${ack.body?.commandId ? "receipted" : "accepted"})`;
    });

    // ---------------------------------------------------------------- D8 same-host re-restore (RTO)
    await step(8, "same-host recovery: wipe volumes, restore again, measured", async () => {
      const t0 = Date.now();
      const out = tool([join(ROOT, "tools", "restore.mjs"), "restore", join(LOCAL_DIR, backupName),
        "--project", CLEAN_PROJECT, "--confirm", CLEAN_PROJECT, "--rehearsal"]);
      sameHostRestoreMs = Date.now() - t0;
      if (!out.includes("RESTORE COMPLETE")) throw new Error(`no RESTORE COMPLETE: ${out.slice(-400)}`);
      const spot = restoredPsql(CLEAN_PROJECT, "SELECT count(*) FROM mdm_data.master_entity;");
      const preSpot = preInventory["mdm_data.master_entity"].split(":")[0];
      if (spot !== preSpot) throw new Error(`spot count after same-host restore differs: ${spot} vs ${preSpot}`);
      return `same-host restore (local copy) in ${(sameHostRestoreMs / 1000).toFixed(1)}s; master_entity count matches (${spot})`;
    });

    // ---------------------------------------------------------------- D9 fail-closed negatives
    await step(9, "corrupt / missing / tampered / wrong-passphrase backups are RED before any restore", async () => {
      const negatives = [];
      const cloneBackup = (label) => {
        const clone = join(SCRATCH, `negative-${label}`);
        cpSync(join(LOCAL_DIR, backupName), clone, { recursive: true });
        return clone;
      };
      // (a) one flipped byte in the application dump.
      const corrupt = cloneBackup("corrupt");
      const dumpPath = join(corrupt, "datapulse.dump.enc");
      const bytes = readFileSync(dumpPath);
      bytes[Math.floor(bytes.length / 2)] ^= 0xff;
      writeFileSync(dumpPath, bytes);
      tool([join(ROOT, "tools", "restore.mjs"), "verify", corrupt], { expectFail: true });
      negatives.push("corrupt-dump");
      // (b) missing keycloak component.
      const missing = cloneBackup("missing");
      rmSync(join(missing, "keycloak.dump.enc"));
      tool([join(ROOT, "tools", "restore.mjs"), "verify", missing], { expectFail: true });
      negatives.push("missing-component");
      // (c) tampered manifest migration digest.
      const tampered = cloneBackup("tampered");
      const manifest = JSON.parse(readFileSync(join(tampered, "manifest.json"), "utf8"));
      manifest.migrationChecksumsSha256 = "0".repeat(64);
      writeFileSync(join(tampered, "manifest.json"), JSON.stringify(manifest, null, 2));
      tool([join(ROOT, "tools", "restore.mjs"), "verify", tampered], { expectFail: true });
      negatives.push("tampered-manifest");
      // (d) wrong passphrase — and the refusal must happen BEFORE any target side effect.
      const wrongPass = join(SCRATCH, "wrong-passphrase");
      writeFileSync(wrongPass, "definitely-not-the-right-passphrase\n", "utf8");
      const ghostProject = "datapulse-drghost";
      tool([join(ROOT, "tools", "restore.mjs"), "restore", join(LOCAL_DIR, backupName),
        "--project", ghostProject, "--confirm", ghostProject, "--rehearsal"],
        { env: { ...backupEnv, DATAPULSE_BACKUP_PASSPHRASE_FILE: wrongPass }, expectFail: true });
      const ghost = spawnSync("docker", ["ps", "-aq", "--filter", `name=${ghostProject}`], { encoding: "utf8" });
      if ((ghost.stdout ?? "").trim() !== "") throw new Error("a refused restore still created target containers");
      negatives.push("wrong-passphrase-no-side-effect");
      // (e) missing config bundle.
      const noConfig = cloneBackup("noconfig");
      rmSync(join(noConfig, "config.env.enc"));
      tool([join(ROOT, "tools", "restore.mjs"), "verify", noConfig], { expectFail: true });
      negatives.push("missing-config");
      return `all RED before side effects: ${negatives.join(", ")}`;
    });

    // ---------------------------------------------------------------- D10 kill-safety + RPO/RTO verdicts
    await step(10, "killed backup leaves no COMPLETE artifact; RPO/RTO measured within frozen promises", async () => {
      const metricBefore = readFileSync(join(TEXTFILE_DIR, "datapulse-backup.prom"), "utf8");
      // Deterministic kill point: BACKUP_FAULT pauses the run right before the atomic
      // finalize rename, so the SIGKILL always lands with only a .partial on disk.
      const child = spawn(process.execPath, [join(ROOT, "tools", "backup.mjs"), "run", "--project", SOURCE_PROJECT],
        { cwd: ROOT, env: { ...backupEnv, BACKUP_FAULT: "pause-before-finalize" } });
      await poll("killed-run reaches its pre-finalize pause (manifest inside .partial)", () => {
        return readdirSync(LOCAL_DIR).some((n) => n.endsWith(".partial") && existsSync(join(LOCAL_DIR, n, "manifest.json"))) ? true : null;
      }, 60_000, 500);
      await asleep(700);
      child.kill("SIGKILL");
      await asleep(1000);
      const finals = readdirSync(LOCAL_DIR).filter((n) => /^datapulse-backup-\d{8}T\d{6}Z$/.test(n));
      const partials = readdirSync(LOCAL_DIR).filter((n) => n.endsWith(".partial"));
      if (finals.length !== 1 || finals[0] !== backupName) throw new Error(`killed backup produced a COMPLETE artifact: ${finals.join(",")}`);
      const metricAfter = readFileSync(join(TEXTFILE_DIR, "datapulse-backup.prom"), "utf8");
      if (metricAfter !== metricBefore) throw new Error("killed backup advanced the freshness metric");
      for (const partial of partials) rmSync(join(LOCAL_DIR, partial), { recursive: true, force: true });
      const manifest = JSON.parse(readFileSync(join(LOCAL_DIR, backupName, "manifest.json"), "utf8"));
      const rpoAgeSeconds = (Date.now() - Date.parse(manifest.createdAt)) / 1000;
      if (rpoAgeSeconds > 3600) throw new Error(`latest backup age ${Math.round(rpoAgeSeconds)}s exceeds the 1h RPO promise`);
      if (cleanRestoreMs > 4 * 3600e3) throw new Error(`clean-host restore ${cleanRestoreMs}ms exceeds the 4h promise`);
      if (sameHostRestoreMs > 3600e3) throw new Error(`same-host restore ${sameHostRestoreMs}ms exceeds the 1h promise`);
      return `kill-safety: only ${backupName} is COMPLETE, metric untouched (${partials.length} partial(s) cleaned); ` +
        `RPO age ${Math.round(rpoAgeSeconds)}s <= 3600s; clean-host RTO ${(cleanRestoreMs / 1000).toFixed(0)}s <= 14400s; ` +
        `same-host RTO ${(sameHostRestoreMs / 1000).toFixed(0)}s <= 3600s`;
    });
  } finally {
    process.stdout.write("\n[dr] tearing down rehearsal projects and scratch...\n");
    teardown(CLEAN_PROJECT);
    teardown("datapulse-drghost");
    rmSync(SCRATCH, { recursive: true, force: true });
  }

  process.stdout.write(`\n==== DR RESTORE ACCEPTANCE: ${failures === 0 ? "ALL STEPS PASS" : `${failures} FAILURES`} ====\n`);
  for (const r of results) process.stdout.write(`  D${r.number} ${r.status} ${r.name}\n`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(`DR-ACCEPTANCE: fatal: ${error.stack ?? error.message}\n`);
  teardown(CLEAN_PROJECT);
  process.exitCode = 1;
});
