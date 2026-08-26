// Browser + API acceptance for the JDBC connector wizard (P3-C1): integration specialist drives
// the REAL staging UI through Keycloak — create a jdbc-pull source, discover columns, suggested
// mapping, activate, server-side dry-run (no writes), enqueue the run, watch the run history and
// verify the golden master appears. The source is a disposable PostgreSQL on the staging network.
//
//   node tools/staging.mjs up          # staging stack healthy (STAGING_WEB_PORT/KEYCLOAK_PORT)
//   node tools/connector-ui-acceptance.mjs

import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");

const APP_PORT = process.env.STAGING_WEB_PORT || "18080";
const KEYCLOAK_PORT = process.env.STAGING_KEYCLOAK_PORT || "18081";
const APP = `http://localhost:${APP_PORT}`;
const KEYCLOAK = `http://localhost:${KEYCLOAK_PORT}/realms/datapulse/protocol/openid-connect/token`;
const SOURCE_CONTAINER = "jdbc-ui-src";
const JDBC_SRC_PASSWORD = "reader_pw";
const COMPOSE_FILES = [
  "-f", join(ROOT, "deploy", "compose.yaml"),
  "-f", join(ROOT, "deploy", "compose.staging.yaml"),
  "-f", join(ROOT, "deploy", "compose.connector-ui.yaml"),
];

const env = parseEnvFile(ENV_FILE);
for (const name of ["INTEGRATION_USER_PASSWORD", "INGEST_USER_PASSWORD"]) {
  if (!env[name] || env[name].trim() === "") {
    process.stderr.write(`connector-ui-acceptance: staging env missing ${name}\n`);
    process.exit(1);
  }
}

const composeEnv = {
  ...process.env,
  ...env,
  STAGING_WEB_PORT: APP_PORT,
  STAGING_KEYCLOAK_PORT: KEYCLOAK_PORT,
  OIDC_ISSUER_URI: `http://localhost:${KEYCLOAK_PORT}/realms/datapulse`,
  JDBC_SRC_PASSWORD,
};

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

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
  if (!json.access_token) throw new Error(`token request failed for ${username}: ${JSON.stringify(json)}`);
  return json.access_token;
}

async function api(tok, method, path, body) {
  const headers = { Authorization: `Bearer ${tok}`, "X-Correlation-Id": randomUUID() };
  if (method !== "GET") { headers["Idempotency-Key"] = randomUUID(); headers["Content-Type"] = "application/json"; }
  const response = await fetch(`${APP}/api/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

async function ensureModel(tok) {
  const list = await api(tok, "GET", "/models");
  const existing = (list.body?.items ?? []).find((model) => model.modelId === "supplier");
  if (existing === undefined) {
    const definition = {
      apiVersion: "datapulse.io/v1", domain: "procurement", entityType: "supplier", version: 1,
      attributes: [
        { name: "legalName", type: "string", required: true, classification: "internal", searchable: true, label: "Юридическое наименование" },
        { name: "taxId", type: "string", required: true, classification: "confidential", searchable: true, label: "ИНН" },
      ],
      presentation: { domainLabel: "Закупки", singularLabel: "Поставщик", pluralLabel: "Поставщики", titleAttribute: "legalName", listAttributes: ["taxId"] },
      matching: { blockingKeys: [["taxId"]], features: [{ id: "taxIdExact", version: 1, kind: "exact", weight: 70 }], maxClusterSize: 10, decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] } },
      survivorship: { legalName: { id: "legalNameRecent", version: 1, kind: "mostRecent" }, taxId: { id: "taxIdRecent", version: 1, kind: "mostRecent" } },
      quality: [
        { id: "legalNameRequired", severity: "error", kind: "required", attribute: "legalName", message: "Юридическое имя обязательно" },
        { id: "taxIdFormat", severity: "error", kind: "pattern", attribute: "taxId", pattern: "^[0-9]{10}$", message: "ИНН: 10 цифр" },
      ],
      approvalPolicies: { supplierPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
      lifecycle: { initialState: "draft", states: ["draft", "published"], transitions: [{ event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "supplierPublication" }] },
    };
    const created = await api(tok, "POST", "/models", { modelId: "supplier", definition });
    if (created.status !== 202) throw new Error(`model create -> ${created.status}: ${JSON.stringify(created.body)}`);
  }
  const latest = await api(tok, "GET", "/models");
  const base = (latest.body?.items ?? []).find((model) => model.modelId === "supplier")?.latestVersion ?? 1;
  const published = await api(tok, "POST", "/models/supplier/publish", { baseVersion: base, reason: "connector-ui acceptance: publish supplier model" });
  if (published.status !== 202) throw new Error(`model publish -> ${published.status}: ${JSON.stringify(published.body)}`);
}

const results = [];
function check(name, passed, detail) {
  results.push({ name, passed });
  process.stdout.write(`[connector-ui] ${passed ? "PASS" : "FAIL"}: ${name}${detail ? " -- " + detail : ""}\n`);
}
function fail(message) { throw new Error(message); }

async function login(page) {
  await page.goto(APP, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Войти" }).click();
  await page.waitForSelector("#username", { timeout: 20000 });
  await page.locator("#username").fill("integration-user");
  await page.locator("#password").fill(env.INTEGRATION_USER_PASSWORD);
  await page.locator("#kc-login, input[type=submit]").first().click();
  await page.waitForURL(new RegExp(`localhost:${APP_PORT}/`), { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  await page.locator(".dp-user-name").waitFor({ timeout: 15000 });
}

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), "datapulse-connector-ui-"));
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

  try {
    spawnSync("docker", ["rm", "-f", SOURCE_CONTAINER], { stdio: "ignore" });
    run("docker", ["run", "-d", "--name", SOURCE_CONTAINER, "--network", "datapulse-staging_backend",
      "-e", "POSTGRES_PASSWORD=source_pw", "-e", "POSTGRES_USER=source_owner", "-e", "POSTGRES_DB=source",
      "-v", `${initSql}:/docker-entrypoint-initdb.d/init.sql:ro`, "postgres:18.4-alpine3.23"]);
    for (let attempt = 0; attempt < 60; attempt++) {
      const ready = spawnSync("docker", ["exec", SOURCE_CONTAINER, "pg_isready", "-U", "source_owner", "-d", "source"]);
      if (ready.status === 0) break;
      if (attempt === 59) fail("JDBC source database did not become ready");
      await sleep(1000);
    }
    run("docker", ["compose", "-p", "datapulse-staging", ...COMPOSE_FILES, "up", "-d", "application", "--wait", "--wait-timeout", "180"]);
    check("disposable JDBC source healthy; staging application has the acceptance secret", true, SOURCE_CONTAINER);

    const integ = await token("integration-user", "INTEGRATION_USER_PASSWORD");
    await ensureModel(integ);

    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await context.newPage();
    await login(page);
    for (let index = 0; index < 40 && !(await page.evaluate(() => window.location.hash)).startsWith("#/onboarding"); index++) await sleep(150);

    await page.getByRole("link", { name: "Источники", exact: true }).click();
    await page.getByRole("button", { name: "Создать источник", exact: true }).click();
    await page.getByLabel("Название *").fill("JDBC справочник");
    await page.getByLabel("Причина настройки *").fill("connector-ui acceptance: подключение PostgreSQL");
    await page.getByLabel("Тип подключения *").selectOption("jdbc-pull");
    await page.getByRole("button", { name: "Далее", exact: true }).click();
    check("источник jdbc-pull создан (шаг 1)", true, "тип База данных (JDBC: PostgreSQL / MS SQL)");

    await page.getByLabel("JDBC URL *").fill("jdbc:postgresql://jdbc-ui-src:5432/source");
    await page.getByLabel("Пользователь *").fill("source_reader");
    await page.getByLabel("Ссылка на секрет *").fill("JDBC_SRC");
    await page.getByLabel("SQL-запрос *").fill("SELECT id, name, inn FROM counterparties ORDER BY id");
    await page.getByRole("button", { name: "Обнаружить колонки из источника", exact: true }).click();
    const columnNames = await (async () => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const values = await page.locator("table tbody tr input").evaluateAll((inputs) => inputs.map((input) => input.value));
        if (values.includes("id") && values.includes("name") && values.includes("inn")) return values;
        await sleep(500);
      }
      return [];
    })();
    if (columnNames.length === 0) fail("discovery не показал колонки id/name/inn");
    await page.getByRole("button", { name: "Сохранить и продолжить", exact: true }).click();
    check("discovery и паспорт транспорта сохранены (шаг 2)", true, "id/name/inn");

    const targetSelect = page.getByRole("combobox").first();
    await targetSelect.locator('option[value="supplier"]').waitFor({ state: "attached", timeout: 10000 });
    await targetSelect.selectOption("supplier");
    const step3Next = page.getByRole("button", { name: "Далее", exact: true });
    let step3Enabled = false;
    for (let index = 0; index < 120; index++) {
      if (!(await step3Next.isDisabled())) { step3Enabled = true; break; }
      await sleep(250);
    }
    if (!step3Enabled) {
      const bodyText = await page.evaluate(() => document.body.innerText);
      fail(`модель не загрузилась после выбора типа: ${bodyText.slice(0, 500)}`);
    }
    await step3Next.click();
    check("целевой тип выбран, suggested mapping применён сервером (шаг 3)", true, "supplier");

    const rows = page.locator("table tbody tr");
    await rows.first().waitFor({ timeout: 10000 });
    const rowValues = await rows.locator("select").evaluateAll((selects) => selects.map((select) => select.value));
    if (!rowValues.includes("__externalId__") || !rowValues.includes("legalName") || !rowValues.includes("taxId")) {
      fail(`suggested mapping не заполнил внешний ключ и атрибуты: ${JSON.stringify(rowValues)}`);
    }
    await page.getByRole("button", { name: "Сохранить и активировать", exact: true }).click();
    await page.getByRole("button", { name: "Запустить загрузку сейчас", exact: true }).waitFor({ timeout: 15000 });
    check("маппинг активирован, переход к загрузке (шаг 4)", true, "__externalId__/legalName/taxId");

    const beforeVersions = await api(integ, "GET", "/entities/supplier?externalId=1");
    const beforeCount = (beforeVersions.body?.items ?? []).length;
    await page.getByRole("button", { name: "Проверить на данных (dry run)", exact: true }).click();
    await page.getByText(/записи не создаются/, { exact: false }).waitFor({ timeout: 20000 });
    const dryText = await page.evaluate(() => document.body.innerText);
    if (!/Принято: 3/.test(dryText)) fail(`серверный dry-run не показал 3 принятых строки: ${dryText.slice(0, 300)}`);
    const afterPreview = await api(integ, "GET", "/entities/supplier?externalId=1");
    if ((afterPreview.body?.items ?? []).length !== beforeCount) fail("dry-run создал мастер-записи");
    check("серверный dry-run: 3 принятых строки, ноль созданных записей (шаг 5)", true, "Принято: 3");

    await page.getByRole("button", { name: "Запустить загрузку сейчас", exact: true }).click();
    await page.getByText("Загрузка поставлена в очередь", { exact: false }).waitFor({ timeout: 20000 });
    check("загрузка поставлена в очередь через enqueueConnectorRun", true, "очередь");

    await page.getByRole("button", { name: "Открыть источники", exact: true }).click();
    const sourceRow = page.getByText("JDBC справочник", { exact: true }).first();
    await sourceRow.waitFor({ timeout: 15000 });
    await sourceRow.click();
    await page.getByRole("button", { name: "Запустить загрузку", exact: true }).first().waitFor({ timeout: 15000 });
    const objectRow = page.locator("table tbody tr").first();
    await objectRow.getByRole("button", { name: "Запустить загрузку", exact: true }).click();
    await page.getByText("run.succeeded", { exact: false }).first().waitFor({ timeout: 90000 });
    check("история прогона в UI показывает run.succeeded", true, "run history");

    const entity = await (async () => {
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        const response = await api(integ, "GET", "/entities/supplier?externalId=1");
        const item = (response.body?.items ?? [])[0];
        if (item) return item;
        await sleep(2500);
      }
      throw new Error("master record from the JDBC run did not appear");
    })();
    check("JDBC pull прошёл полный путь до golden-записи", true, `entity ${entity.entityId}`);

    await browser.close();
    const failed = results.filter((result) => !result.passed).length;
    process.stdout.write(`\n=== CONNECTOR UI ACCEPTANCE: ${failed === 0 ? "ALL STEPS PASS" : `${failed} FAILURES`} ===\n`);
    for (const result of results) process.stdout.write(`  ${result.passed ? "PASS" : "FAIL"} ${result.name}\n`);
    process.exitCode = failed === 0 ? 0 : 1;
  } finally {
    spawnSync("docker", ["rm", "-f", SOURCE_CONTAINER], { stdio: "ignore" });
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`CONNECTOR UI ACCEPTANCE FAILED: ${error.stack ?? error.message}\n`);
  spawnSync("docker", ["rm", "-f", SOURCE_CONTAINER], { stdio: "ignore" });
  process.exit(1);
});
