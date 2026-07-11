// P2-I3 — STRENGTHENED browser acceptance for the production-built staging UI (Playwright/Chromium).
// Drives the real staging stack at http://localhost:8080 through a REAL Keycloak login and a REAL
// end-to-end user scenario. Fail-loud: a skip, an empty/pre-existing fixture used in place of a
// freshly-created record, a silent SSO re-login, a console error, a failed request, an unexpected
// 4xx/5xx, a visible UUID or raw scope on the Обзор — all are FAILURES.
//
//   node tools/staging.mjs up            # stack must be running first (realm re-imported)
//   node tools/staging-ui-acceptance.mjs # needs playwright chromium (see below)
//
// Passwords are read from the local out-of-tree staging env and never printed.

import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");

const APP = "http://localhost:8080";
const env = parseEnvFile(ENV_FILE);
if (!env["INGEST_USER_PASSWORD"] || env["INGEST_USER_PASSWORD"].trim() === "") {
  console.error("UI-ACCEPTANCE: staging env is missing INGEST_USER_PASSWORD");
  process.exit(1);
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const RAW_SCOPE_RE = /mdm:(read|ingest|steward|change|model)/;

// Prerequisite bootstrap (admin action, not part of the user onboarding flow): ensure a published
// «supplier» model exists so the entity-type select is populated and the pipeline can build a golden
// record. There is deliberately no model-management UI, so this is done over the API.
const KEYCLOAK = "http://localhost:8081/realms/datapulse/protocol/openid-connect/token";
async function apiToken() {
  const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username: "ingest-user", password: env["INGEST_USER_PASSWORD"], scope: "openid" });
  const r = await fetch(KEYCLOAK, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json();
  if (!j.access_token) throw new Error("prerequisite token request failed");
  return j.access_token;
}
async function api(tok, method, path, body) {
  const headers = { Authorization: `Bearer ${tok}`, "X-Correlation-Id": randomUUID() };
  if (method !== "GET") { headers["Idempotency-Key"] = randomUUID(); headers["Content-Type"] = "application/json"; }
  const r = await fetch(`${APP}/api/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const t = await r.text();
  return { status: r.status, body: t === "" ? null : JSON.parse(t) };
}
async function ensureModel() {
  const tok = await apiToken();
  const list = await api(tok, "GET", "/models");
  const existing = (list.body?.items ?? []).find((m) => m.modelId === "supplier");
  if (existing && existing.status === "published") return;
  const definition = {
    apiVersion: "datapulse.io/v1", domain: "procurement", entityType: "supplier", version: 1,
    attributes: [
      { name: "legalName", type: "string", required: true, classification: "internal" },
      { name: "taxId", type: "string", required: false, classification: "confidential" },
    ],
    matching: { blockingKeys: [["legalName"]], features: [{ id: "legalNameExact", version: 1, kind: "exact", weight: 100 }], maxClusterSize: 10, decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: ["legalNameExact"] } },
    survivorship: { legalName: { id: "r1", version: 1, kind: "mostRecent" }, taxId: { id: "r2", version: 1, kind: "mostRecent" } },
    quality: [{ id: "legalNameRequired", severity: "error", kind: "required", attribute: "legalName" }],
    approvalPolicies: { supplierPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
    lifecycle: { initialState: "draft", states: ["draft", "published"], transitions: [{ event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues"], approvalPolicy: "supplierPublication" }] },
  };
  if (existing === undefined) {
    const created = await api(tok, "POST", "/models", { modelId: "supplier", definition });
    if (created.status !== 202) throw new Error(`prerequisite model create -> ${created.status}`);
  }
  const latest = await api(tok, "GET", "/models");
  const base = (latest.body?.items ?? []).find((m) => m.modelId === "supplier")?.latestVersion ?? 1;
  const pub = await api(tok, "POST", "/models/supplier/publish", { baseVersion: base, reason: "ui-acceptance prerequisite: publish supplier model" });
  if (pub.status !== 202) throw new Error(`prerequisite model publish -> ${pub.status}`);
}

const results = [];
function check(name, passed, detail) {
  results.push({ name, passed });
  process.stdout.write(`[ui-acceptance] ${passed ? "PASS" : "FAIL"}: ${name}${detail ? " -- " + detail : ""}\n`);
}
function fail(msg) { throw new Error(msg); }
const visibleText = (page) => page.evaluate(() => document.body.innerText);

async function fillKeycloakFormIfPresent(page) {
  const hasForm = await page.locator("#username").count();
  if (hasForm === 0) return false;
  await page.locator("#username").fill("ingest-user");
  await page.locator("#password").fill(env["INGEST_USER_PASSWORD"]); // never logged
  await page.locator("#kc-login, #kc-form-login button[type=submit], input[type=submit]").first().click();
  await page.waitForURL(/localhost:8080/, { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  return true;
}

async function run() {
  await ensureModel();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const requestFailures = [];
  const badResponses = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("requestfailed", (r) => { const u = r.url(); if (u.startsWith(APP)) requestFailures.push(`${r.method()} ${u} ${r.failure()?.errorText ?? ""}`); });
  page.on("response", (r) => { const u = r.url(); if (u.startsWith(APP) && r.status() >= 400) badResponses.push(`${r.status()} ${r.request().method()} ${u}`); });

  try {
    // 1 + 2. Open app, real Keycloak login (the login form MUST appear on a fresh context).
    await page.goto(APP, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Войти" }).click();
    await page.waitForSelector("#username", { timeout: 20000 });
    if (!(await fillKeycloakFormIfPresent(page))) fail("Keycloak login form did not appear on first login");
    check("вход через реальный staging Keycloak (форма показана)", true, "PKCE login as ingest-user");

    // 3. Обзор: human-readable identity, NO visible UUID, NO raw scope codes.
    await page.getByText("DataPulse объединяет данные", { exact: false }).first().waitFor({ timeout: 15000 });
    const overview = await visibleText(page);
    if (!overview.includes("Источник") || !overview.includes("Публикаци")) fail("Обзор не объясняет путь данных");
    if (UUID_RE.test(overview)) fail(`на Обзоре виден UUID: ${overview.match(UUID_RE)?.[0]}`);
    if (RAW_SCOPE_RE.test(overview)) fail(`на Обзоре виден сырой scope-код: ${overview.match(RAW_SCOPE_RE)?.[0]}`);
    const hasName = overview.includes("Ingest User") || overview.includes("ingest-user");
    if (!hasName) fail("на Обзоре не показано человекочитаемое имя пользователя (проверьте realm mappers)");
    if (!overview.includes("Просмотр данных")) fail("права доступа не подписаны по-русски (нет «Просмотр данных»)");
    check("Обзор: имя пользователя, русские права, без UUID и raw-scope", true, "identity человекочитаема");

    // 7. Задача vs Заявка distinction.
    if (!overview.includes("Заявка на изменение") || !overview.includes("Задача")) fail("Обзор не различает «Задачу» и «Заявку»");
    check("различимые объяснения «Задачи» и «Заявки»", true, "определения на Обзоре");

    // 4. REAL ingest of a NEW record via the UI (unique externalId, key/value editor — no JSON typing).
    const externalId = `ui-${randomUUID().slice(0, 8)}`;
    const legalName = `ООО Приёмка ${externalId}`;
    await page.locator(".dp-nav").getByRole("link", { name: "Источники и загрузки", exact: true }).click();
    await page.waitForLoadState("networkidle");
    await page.locator('input[placeholder="crm"]').fill("crm");
    await page.locator("select").first().selectOption({ index: 1 }).catch(async () => {
      await page.locator("select").first().selectOption({ label: "supplier" }).catch(() => null);
    });
    await page.locator('input[placeholder="SUP-1001"]').fill(externalId);
    await page.locator('input[placeholder="legalName"]').first().fill("legalName");
    await page.locator('input[placeholder="ООО Альфа Трейд"]').first().fill(legalName);
    await page.getByRole("button", { name: "Загрузить", exact: true }).click();
    await page.getByText("Загрузка принята", { exact: false }).first().waitFor({ timeout: 20000 });
    check("реальная загрузка новой записи через UI", true, `externalId=${externalId}`);

    // 5. Wait for THIS master record to appear via the pipeline, then open it by click.
    await page.locator(".dp-nav").getByRole("link", { name: "Мастер-записи", exact: true }).click();
    await page.waitForLoadState("networkidle");
    await page.locator("select").first().selectOption({ label: "supplier" }).catch(() => null);
    // Filter by the unique externalId of the record we just created (displayName may be «Без названия»,
    // so we identify the row by our externalId, not by a name we can't guarantee).
    await page.locator('input[placeholder="SUP-1001"]').fill(externalId);
    const deadline = Date.now() + 120000;
    let opened = false;
    while (Date.now() < deadline && !opened) {
      await page.getByRole("button", { name: "Найти", exact: true }).click().catch(() => null);
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(1000);
      const row = page.locator("table tbody tr").first();
      if ((await row.count()) > 0) {
        await row.click();
        await page.waitForURL(/#\/entities\//u, { timeout: 10000 });
        opened = true;
        break;
      }
      await page.waitForTimeout(3000);
    }
    if (!opened) fail(`созданная мастер-запись ${externalId} не появилась/не открылась (fail-loud: не подменяем на существующую fixture)`);
    // Wait for the card to load and confirm it shows the value we just loaded (proves it is OUR record).
    await page.getByText(legalName, { exact: false }).first().waitFor({ timeout: 15000 });
    check("новая мастер-запись появилась и открыта кликом (без ручного UUID)", true, `запись «${legalName}»`);

    // 6. Create a REAL change request via the UI form on the record card. The form starts with no
    // operation rows — «Добавить операцию» first, then fill path/value/reason (scoped to the CR panel,
    // since the override panel reuses the same «/legalName» placeholder).
    const reason = "приёмка UI: проверка сквозного сценария";
    const cr = page.locator(".dp-panel").filter({ hasText: "Новая заявка на изменение" });
    await cr.getByRole("button", { name: "Добавить операцию" }).click();
    await cr.locator("input").nth(0).fill("/legalName");
    await cr.locator("input").nth(1).fill(`${legalName} (проверено)`);
    await cr.locator("textarea").fill(reason);
    await cr.getByRole("button", { name: "Создать заявку" }).click();
    await page.getByText("Заявка создана", { exact: false }).first().waitFor({ timeout: 15000 });
    check("реальная заявка на изменение создана через UI", true, "«Заявка создана» подтверждена в UI");

    // 3'. Clean session so far.
    if (consoleErrors.length) fail(`console errors: ${consoleErrors.slice(0, 3).join(" | ")}`);
    if (pageErrors.length) fail(`page errors: ${pageErrors.slice(0, 3).join(" | ")}`);
    if (requestFailures.length) fail(`failed requests: ${requestFailures.slice(0, 3).join(" | ")}`);
    if (badResponses.length) fail(`unexpected 4xx/5xx: ${badResponses.slice(0, 5).join(" | ")}`);
    check("без console errors / pageerror / requestfailed / неожиданных 4xx-5xx", true, "чистая сессия");

    // 9. TRUE logout: after «Выйти» a fresh login MUST show the Keycloak form again (no silent SSO).
    await page.getByRole("button", { name: "Выйти" }).click();
    await page.getByRole("button", { name: "Войти" }).waitFor({ timeout: 15000 });
    await page.getByRole("button", { name: "Войти" }).click();
    const reauth = await page.waitForSelector("#username", { timeout: 15000 }).catch(() => null);
    if (reauth === null) fail("после logout повторный вход НЕ потребовал ввода (бесшумный SSO-возврат) — logout не завершил Keycloak-сессию");
    await fillKeycloakFormIfPresent(page);
    await page.getByText("DataPulse объединяет данные", { exact: false }).first().waitFor({ timeout: 15000 });
    check("настоящий logout Keycloak + повторный вход с формой", true, "SSO-сессия завершена, повторный вход потребовал форму");

    const passed = results.filter((r) => r.passed).length;
    process.stdout.write(`\nUI-ACCEPTANCE: ${passed}/${results.length} PASS\n`);
    await browser.close();
    if (passed !== results.length) process.exit(1);
  } catch (error) {
    process.stderr.write(`\nUI-ACCEPTANCE FAILED: ${error.message}\n`);
    if (consoleErrors.length) process.stderr.write(`  console errors: ${consoleErrors.slice(0, 5).join(" | ")}\n`);
    if (badResponses.length) process.stderr.write(`  bad responses: ${badResponses.slice(0, 5).join(" | ")}\n`);
    if (requestFailures.length) process.stderr.write(`  request failures: ${requestFailures.slice(0, 5).join(" | ")}\n`);
    try { process.stderr.write(`  visible text at failure:\n${(await visibleText(page)).slice(0, 900)}\n`); } catch { /* best effort */ }
    try { await page.screenshot({ path: "ui-acceptance-failure.png" }); } catch { /* best effort */ }
    await browser.close();
    process.exit(1);
  }
}

run();
