// R1.0/W3′ — browser constructor acceptance: JDBC source with profile -> suggested model ->
// edit -> publish model + mapping -> dry-run preview -> policy draft -> independent steward
// publishes it -> matching decision references policy version (API check).
//
//   node tools/staging.mjs up          # staging on STAGING_WEB_PORT/KEYCLOAK_PORT
//   node tools/w3-constructor-ui-acceptance.mjs
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");
import { resolve } from "node:path";

const APP_PORT = process.env.STAGING_WEB_PORT || "18080";
const KEYCLOAK_PORT = process.env.STAGING_KEYCLOAK_PORT || "18081";
const APP = `http://localhost:${APP_PORT}`;
const KEYCLOAK = `http://localhost:${KEYCLOAK_PORT}/realms/datapulse/protocol/openid-connect/token`;
const SOURCE_CONTAINER = "w3-ui-src";
const COMPOSE_FILES = [
  "-f", join(ROOT, "deploy", "compose.yaml"),
  "-f", join(ROOT, "deploy", "compose.staging.yaml"),
  "-f", join(ROOT, "deploy", "compose.connector-ui.yaml"),
];

const env = parseEnvFile(ENV_FILE);
for (const name of ["INTEGRATION_USER_PASSWORD", "REVIEWER_USER_PASSWORD"]) {
  if (!env[name] || env[name].trim() === "") throw new Error(`staging env missing ${name}`);
}
const composeEnv = {
  ...process.env,
  ...env,
  STAGING_WEB_PORT: APP_PORT,
  STAGING_KEYCLOAK_PORT: KEYCLOAK_PORT,
  OIDC_ISSUER_URI: `http://localhost:${KEYCLOAK_PORT}/realms/datapulse`,
  JDBC_SRC_PASSWORD: "reader_pw",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: ROOT, env: composeEnv });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
}

function capture(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", cwd: ROOT, env: composeEnv });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${result.status}: ${result.stderr}`);
  return result.stdout.trim();
}

async function token(username, passwordVar) {
  const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password: env[passwordVar], scope: "openid" });
  const response = await fetch(KEYCLOAK, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const json = await response.json();
  if (!json.access_token) throw new Error(`token failed for ${username}`);
  return json.access_token;
}

async function api(tok, method, path, body, expectStatus) {
  const headers = { Authorization: `Bearer ${tok}`, "X-Correlation-Id": randomUUID() };
  if (method !== "GET") { headers["Idempotency-Key"] = randomUUID(); headers["Content-Type"] = "application/json"; }
  const response = await fetch(`${APP}/api/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  const parsed = text === "" ? null : JSON.parse(text);
  if (expectStatus !== undefined && response.status !== expectStatus) {
    throw new Error(`${method} ${path} expected ${expectStatus}, got ${response.status}: ${text}`);
  }
  return { status: response.status, body: parsed };
}

async function poll(description, probe, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    await sleep(1500);
  }
  throw new Error(`timed out waiting for ${description}`);
}

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}

async function login(page, username, passwordVar) {
  await page.goto(APP, { waitUntil: "networkidle" });
  await page.locator("button").first().click();
  await page.waitForSelector("#username", { timeout: 20000 });
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(env[passwordVar]);
  await page.locator("#kc-login, input[type=submit]").first().click();
  await page.waitForURL(new RegExp(`localhost:${APP_PORT}`), { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  await page.locator(".dp-user-name").waitFor({ timeout: 15000 });
}

const steps = [];
function step(name, detail) {
  steps.push(`${String(steps.length + 1).padStart(2, "0")}. ${name}: ${detail}`);
  process.stdout.write(`[w3-ui] ${name}: ${detail}\n`);
}

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), "datapulse-w3-ui-"));
  const initSql = join(scratch, "init.sql");
  writeFileSync(initSql, [
    "CREATE USER source_reader WITH PASSWORD 'reader_pw';",
    "CREATE TABLE counterparties (id bigint PRIMARY KEY, name text NOT NULL, inn text NOT NULL);",
    "INSERT INTO counterparties (id, name, inn) VALUES",
    "  (1, 'ООО Альфа Трейд', '7707083893'),",
    "  (2, 'ООО Бета Логистика', '7707083894'),",
    "  (3, 'ООО Гамма Снаб', '7707083895');",
    "GRANT SELECT ON counterparties TO source_reader;",
  ].join("\n"), "utf8");

  const browser = await chromium.launch({ headless: true });
  try {
    spawnSync("docker", ["rm", "-f", SOURCE_CONTAINER], { stdio: "ignore" });
    run("docker", ["run", "-d", "--name", SOURCE_CONTAINER, "--network", "datapulse-staging_backend",
      "-e", "POSTGRES_PASSWORD=source_pw", "-e", "POSTGRES_USER=source_owner", "-e", "POSTGRES_DB=source",
      "-v", `${initSql}:/docker-entrypoint-initdb.d/init.sql:ro`, "postgres:18.4-alpine3.23"]);
    for (let attempt = 0; attempt < 60; attempt++) {
      if (spawnSync("docker", ["exec", SOURCE_CONTAINER, "pg_isready", "-U", "source_owner", "-d", "source"]).status === 0) break;
      if (attempt === 59) throw new Error("source db not ready");
      await sleep(1000);
    }
    run("docker", ["compose", "-p", "datapulse-staging", ...COMPOSE_FILES, "up", "-d", "application", "--wait", "--wait-timeout", "180"]);

    const integ = await token("integration-user", "INTEGRATION_USER_PASSWORD");
    const source = await api(integ, "POST", "/source-systems", {
      name: "W3 UI источник", description: "JDBC для конструктора", connectionType: "jdbc-pull", reason: "w3-ui: источник",
    }, 202);
    const sourceSystemId = source.body.commandId;
    await api(integ, "POST", `/source-systems/${sourceSystemId}/transport`, {
      transportConfig: {
        jdbcUrl: "jdbc:postgresql://w3-ui-src:5432/source",
        username: "source_reader",
        secretRef: "JDBC_SRC",
        query: "SELECT id, name, inn FROM counterparties ORDER BY id",
      },
      scheduleSeconds: 3600,
      freshnessExpectedSeconds: 7200,
      reason: "w3-ui: transport",
    }, 202);
    const object = await api(integ, "POST", `/source-systems/${sourceSystemId}/objects`, {
      name: "Контрагенты",
      columns: [
        { name: "id", type: "number" },
        { name: "name", type: "string" },
        { name: "inn", type: "string" },
      ],
      reason: "w3-ui: объект",
    }, 202);
    const sourceObjectId = object.body.commandId;
    const profile = await api(integ, "POST", `/source-systems/${sourceSystemId}/objects/${sourceObjectId}/profile`, {
      maxRows: 100,
      includeRawSamples: false,
      reason: "w3-ui: профиль",
    }, 200);
    const objects = await api(integ, "GET", `/source-systems/${sourceSystemId}/objects`);
    const objectCode = objects.body.items.find((item) => item.id === sourceObjectId).code;
    step("setup", `источник+объект+профиль созданы (${objectCode})`);

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on("pageerror", (error) => process.stdout.write(`[w3-ui] PAGEERROR: ${error.message}\n`));
    page.on("console", (message) => { if (message.type() === "error") process.stdout.write(`[w3-ui] CONSOLE: ${message.text()}\n`); });
    await login(page, "integration-user", "INTEGRATION_USER_PASSWORD");
    await page.goto(APP + "#/policy", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Создать домен из профиля", exact: true }).click();
    await page.getByLabel("Источник").selectOption({ label: "W3 UI источник" });
    await page.getByLabel("Объект с профилем").selectOption({ label: "Контрагенты" });
    await page.getByRole("button", { name: "Предложить модель из профиля", exact: true }).click();
    try {
      await page.locator("table.dp-table tbody tr").first().waitFor({ timeout: 20000 });
    } catch (error) {
      process.stdout.write(`[w3-ui] CONSTRUCTOR DUMP: ${(await page.evaluate(() => document.body.innerText)).slice(-1400)}\n`);
      throw error;
    }
    const rowCount = await page.locator("table.dp-table tbody tr").count();
    if (rowCount < 3) throw new Error(`attribute rows expected >=3, got ${rowCount}`);
    step("constructor-suggest", `предложенная модель загружена в конструктор (${rowCount} атрибутов)`);
    const keyValue = await page.getByLabel("Ключевая колонка (внешний ID)").inputValue();
    process.stdout.write(`[w3-ui] KEY_COLUMN=${keyValue}\n`);

    // Default auto-match threshold is 100: an exact INN match would auto-merge and no review
    // case would appear. Raise it to 150 so the same-taxId pair lands in the steward queue and
    // the policy-version link can be shown in the UI.
    await page.getByLabel("Автосовпадение (порог)").fill("150");
    step("constructor-threshold", "порог автосовпадения поднят до 150 (иначе пара уходит в auto-match)");

    await page.getByRole("button", { name: "Опубликовать модель и проверить на данных", exact: true }).click();
    try {
      await page.getByText(/dry-run на живых данных/, { exact: false }).waitFor({ timeout: 120000 });
    } catch (error) {
      const dump = await page.evaluate(() => ({
        href: window.location.href,
        childCount: document.body.children.length,
        errors: [...document.querySelectorAll(".dp-error")].map((el) => el.textContent),
        banners: [...document.querySelectorAll(".dp-golden-banner")].map((el) => el.textContent),
        text: document.body.innerText.slice(0, 300),
      }));
      process.stdout.write(`[w3-ui] PUBLISH DUMP: ${JSON.stringify(dump)}\n`);
      throw error;
    }
    step("constructor-publish", "модель опубликована, маппинг активирован, dry-run показал строки");

    await page.getByRole("button", { name: "Создать версию политики", exact: true }).click();
    await page.getByText(/Черновик политики/, { exact: false }).first().waitFor({ timeout: 30000 });
    step("policy-draft", "черновик версии политики создан через UI");
    await context.close();

    const steward = await token("reviewer-user", "REVIEWER_USER_PASSWORD");
    const policiesBefore = await api(steward, "GET", "/mastering-policies?domain=suggested&entityType=" + objectCode);
    const draft = (policiesBefore.body.items ?? []).find((item) => item.status === "draft");
    if (!draft) throw new Error("draft policy not found via API");

    const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page2 = await ctx2.newPage();
    await login(page2, "reviewer-user", "REVIEWER_USER_PASSWORD");
    await page2.goto(APP + "#/policy", { waitUntil: "networkidle" });
    await page2.getByLabel("Модель").selectOption(objectCode);
    await page2.getByRole("button", { name: "Опубликовать", exact: true }).first().waitFor({ timeout: 20000 });
    await page2.getByRole("button", { name: "Опубликовать", exact: true }).first().click();
    await page2.getByText("опубликована", { exact: false }).first().waitFor({ timeout: 30000 });
    step("policy-publish-ui", "независимый стюард опубликовал политику через UI");
    await ctx2.close();

    const policiesAfter = await api(steward, "GET", "/mastering-policies?domain=suggested&entityType=" + objectCode);
    const published = (policiesAfter.body.items ?? []).find((item) => item.id === draft.id);
    if (!published || published.status !== "published") throw new Error("policy not published");
    step("policy-verified", `политика v${published.version} подтверждена через API`);

    const ingest = await token("ingest-user", "INGEST_USER_PASSWORD");
    const payload = { id: "1", name: "ООО Альфа Трейд", inn: "7707083893" };
    const checksum = createHash("sha256").update(canonical(payload)).digest("hex");
    await api(ingest, "POST", "/source-records", {
      sourceSystem: "crm", sourceEntityType: objectCode, externalId: "1", schemaVersion: 1, payload, checksum,
    }, 202);
    step("ingest", "запись загружена через ingestion-контракт");

    const payload2 = { id: "4", name: "ООО Алфа Трейд", inn: "7707083893" };
    const checksum2 = createHash("sha256").update(canonical(payload2)).digest("hex");
    await api(ingest, "POST", "/source-records", {
      sourceSystem: "crm", sourceEntityType: objectCode, externalId: "4", schemaVersion: 1, payload: payload2, checksum: checksum2,
    }, 202);
    const matchCase = await poll("match case", async () => {
      const list = await api(ingest, "GET", `/match-cases?entityType=${objectCode}`);
      const mine = (list.body?.items ?? []).filter((item) => item.entityType === objectCode);
      return mine.length > 0 ? mine[0] : null;
    });
    const detail = await api(ingest, "GET", `/match-cases/${matchCase.matchCaseId}`);
    const explanation = (detail.body?.explanations ?? [])[0];
    if (explanation?.policyVersion !== 1 || explanation?.ruleVersion !== 1) {
      throw new Error(`match decision lacks policy/rule version: ${JSON.stringify(explanation)}`);
    }
    step("decision-policy-version", `matching-решение ссылается на политику v${explanation.policyVersion}, правило v${explanation.ruleVersion}`);

    const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page3 = await ctx3.newPage();
    await login(page3, "ingest-user", "INGEST_USER_PASSWORD");
    await page3.goto(APP + `#/match-cases/${matchCase.matchCaseId}`, { waitUntil: "networkidle" });
    await page3.getByText(/Политика 1 · правило .+ v1/).first().waitFor({ timeout: 20000 });
    step("ui-policy-explanation", "UI разбора дубля показывает «Политика 1 · правило … v1»");
    await ctx3.close();

    const v2 = await api(integ, "POST", "/mastering-policies", {
      domain: "suggested",
      entityType: objectCode,
      componentVersions: {
        model: { modelId: objectCode, version: 1 },
        mapping: { sourceObjectId, mappingVersionId: "00000000-0000-0000-0000-000000000000" },
        thresholds: { autoMatchAt: 120, reviewAt: 60 },
        publication: { publishedFields: ["name", "inn"] },
      },
      reason: "w3-ui: политика v2 с изменённым порогом",
    }, 202);
    const v2Id = v2.body.commandId;
    await api(steward, "POST", `/mastering-policies/${v2Id}/publish`, {
      reason: "w3-ui: публикация v2 стюардом",
    }, 202);
    const ctx4 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page4 = await ctx4.newPage();
    await login(page4, "integration-user", "INTEGRATION_USER_PASSWORD");
    await page4.goto(APP + "#/policy", { waitUntil: "networkidle" });
    await page4.getByLabel("Модель").selectOption(objectCode);
    await page4.getByText("Политики домена", { exact: false }).first().waitFor({ timeout: 20000 });
    await page4.getByLabel("Версия A").selectOption({ label: "v2" });
    await page4.getByLabel("Версия B").selectOption({ label: "v1" });
    await page4.getByText(/\/thresholds\/autoMatchAt/).first().waitFor({ timeout: 20000 });
    step("ui-policy-diff", "дифф политик показывает изменение порога");
    await page4.getByLabel("Ось сравнения").selectOption("thresholds");
    await page4.getByText(/\/thresholds\/autoMatchAt/).waitFor({ timeout: 10000 });
    await page4.getByLabel("Ось сравнения").selectOption("model");
    if (await page4.getByText(/\/thresholds\/autoMatchAt/).count() !== 0) {
      throw new Error("axis filter «Модель» did not hide the threshold change");
    }
    step("ui-policy-axis", "фильтр по осям: «Пороги» показывает изменение, «Модель» — пусто");
    await page4.getByLabel("Экспертный режим").check();
    await page4.getByText("Экспертный режим — сырой контракт").waitFor({ timeout: 10000 });
    await page4.locator("pre.dp-pre").first().waitFor({ timeout: 10000 });
    step("ui-policy-expert", "экспертный режим раскрывает сырой контракт версий");
    await ctx4.close();

    process.stdout.write(`\n=== W3 CONSTRUCTOR UI ACCEPTANCE: ${steps.length} STEPS ===\n${steps.map((item) => `  ${item}`).join("\n")}\n=== W3 CONSTRUCTOR UI ACCEPTANCE PASSED ===\n`);
  } finally {
    await browser.close();
    spawnSync("docker", ["rm", "-f", SOURCE_CONTAINER], { stdio: "ignore" });
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`W3 CONSTRUCTOR UI ACCEPTANCE FAILED: ${error.stack ?? error.message}\n`);
  spawnSync("docker", ["rm", "-f", SOURCE_CONTAINER], { stdio: "ignore" });
  process.exit(1);
});
