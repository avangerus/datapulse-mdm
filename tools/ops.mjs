// P2-I4 — operator CLI for the bounded observability overlay (Prometheus + Alertmanager +
// Grafana + node-exporter) on top of the running staging/pilot stack.
//
//   node tools/ops.mjs ensure-secrets  # append GRAFANA_ADMIN_PASSWORD to the staging env if
//                                      # missing; create the (placeholder) alert webhook-url
//                                      # secret file and the textfile metrics directory
//   node tools/ops.mjs up              # start ONLY the ops services (never touches product ones)
//   node tools/ops.mjs status          # compose ps of the ops services
//   node tools/ops.mjs down            # stop/remove ops services, KEEP their data volumes
//
// Frozen owner decisions honoured here: management UIs are loopback-only (see the overlay);
// the production alert webhook URL is a SECRET living in an operator-owned file outside git
// (~/.datapulse/alert-webhook-url by default) and is never printed, logged or committed.
// Acceptance runs use a disposable local receiver and their OWN file — never this one.

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PROJECT = "datapulse-staging";
const COMPOSE_FILES = [
  "-f", join(ROOT, "deploy", "compose.yaml"),
  "-f", join(ROOT, "deploy", "compose.staging.yaml"),
  "-f", join(ROOT, "deploy", "compose.ops.yaml"),
];
const OPS_SERVICES = ["prometheus", "alertmanager", "grafana", "node-exporter"];
const OIDC_ISSUER_URI = "http://localhost:8081/realms/datapulse";

export const WEBHOOK_URL_FILE = process.env.DATAPULSE_ALERT_WEBHOOK_URL_FILE || join(homedir(), ".datapulse", "alert-webhook-url");
export const TEXTFILE_DIR = process.env.DATAPULSE_OPS_TEXTFILE_DIR || join(homedir(), ".datapulse", "ops-textfile");

function die(message) { process.stderr.write(`[ops] ERROR: ${message}\n`); process.exit(1); }
function log(message) { process.stdout.write(`[ops] ${message}\n`); }

function loadEnv() {
  if (!existsSync(ENV_FILE)) {
    die(`missing ${ENV_FILE}. Bring staging up first (node tools/staging.mjs gen-secrets / up).`);
  }
  return parseEnvFile(ENV_FILE);
}

function ensureSecrets() {
  const env = loadEnv();
  if (!env.GRAFANA_ADMIN_PASSWORD || env.GRAFANA_ADMIN_PASSWORD.trim() === "") {
    appendFileSync(ENV_FILE, `GRAFANA_ADMIN_PASSWORD=${randomBytes(24).toString("base64url")}\n`, "utf8");
    log("appended GRAFANA_ADMIN_PASSWORD to the staging env (value not printed)");
  } else {
    log("GRAFANA_ADMIN_PASSWORD already present");
  }
  if (!existsSync(WEBHOOK_URL_FILE)) {
    mkdirSync(dirname(WEBHOOK_URL_FILE), { recursive: true });
    // Deliberately unroutable placeholder: alerts are queued/retried but go nowhere until the
    // operator replaces the file content with the real (secret) destination URL.
    writeFileSync(WEBHOOK_URL_FILE, "http://127.0.0.1:9/alerts\n", "utf8");
    log(`created PLACEHOLDER webhook-url file at ${WEBHOOK_URL_FILE} — replace its content with the real destination before relying on alerts`);
  } else {
    log(`webhook-url file present at ${WEBHOOK_URL_FILE}`);
  }
  mkdirSync(TEXTFILE_DIR, { recursive: true });
  log(`textfile metrics directory ready at ${TEXTFILE_DIR}`);
}

function composeEnv(env) {
  return {
    ...process.env, ...env,
    OIDC_ISSUER_URI,
    DATAPULSE_ALERT_WEBHOOK_URL_FILE: WEBHOOK_URL_FILE,
    DATAPULSE_OPS_TEXTFILE_DIR: TEXTFILE_DIR,
  };
}

function compose(env, args, opts = {}) {
  return spawnSync("docker", ["compose", "-p", PROJECT, ...COMPOSE_FILES, ...args], {
    stdio: "inherit", cwd: ROOT, env: composeEnv(env), encoding: "utf8", ...opts,
  });
}

function validated() {
  const env = loadEnv();
  if (!env.GRAFANA_ADMIN_PASSWORD || env.GRAFANA_ADMIN_PASSWORD.trim() === "") {
    die("GRAFANA_ADMIN_PASSWORD is missing — run: node tools/ops.mjs ensure-secrets");
  }
  if (!existsSync(WEBHOOK_URL_FILE)) {
    die(`webhook-url secret file is missing at ${WEBHOOK_URL_FILE} — run: node tools/ops.mjs ensure-secrets`);
  }
  const url = readFileSync(WEBHOOK_URL_FILE, "utf8").trim();
  if (url === "http://127.0.0.1:9/alerts") {
    log("WARNING: the alert webhook URL is still the placeholder — alert delivery goes nowhere until it is replaced");
  }
  mkdirSync(TEXTFILE_DIR, { recursive: true });
  return env;
}

function up() {
  const env = validated();
  log("starting observability services (product services are not touched)...");
  const result = compose(env, ["up", "-d", "--wait", "--wait-timeout", "180", "--no-deps", ...OPS_SERVICES]);
  if (result.status !== 0) die("ops overlay did not become healthy; check: node tools/ops.mjs status");
  const port = (name, fallback) => env[name] || process.env[name] || fallback;
  log(`ops overlay is up. Prometheus: http://127.0.0.1:${port("DATAPULSE_PROMETHEUS_PORT", "9090")} | Alertmanager: http://127.0.0.1:${port("DATAPULSE_ALERTMANAGER_PORT", "9093")} | Grafana: http://127.0.0.1:${port("DATAPULSE_GRAFANA_PORT", "3000")}`);
}

function status() {
  const env = validated();
  compose(env, ["ps", ...OPS_SERVICES, "--format", "table {{.Service}}\t{{.Status}}\t{{.Ports}}"]);
}

function down() {
  const env = validated();
  log("stopping ops services (their data volumes are PRESERVED)...");
  compose(env, ["rm", "-sf", ...OPS_SERVICES]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd] = process.argv.slice(2);
  switch (cmd) {
    case "ensure-secrets": ensureSecrets(); break;
    case "up": up(); break;
    case "status": status(); break;
    case "down": down(); break;
    default:
      process.stdout.write("usage: node tools/ops.mjs <ensure-secrets|up|status|down>\n");
      process.exit(cmd ? 1 : 0);
  }
}
