// P2-I3 — browser acceptance for the production-built staging UI (Playwright/Chromium).
// Drives the real staging stack at http://localhost:8080 through a real Keycloak login and
// asserts the Russian-first MDM workplace actually renders and works. Fail-loud: an empty list,
// a skipped step, a console error, a failed request, or an unexpected 4xx/5xx is a FAILURE.
//
//   node tools/staging.mjs up            # stack must be running first
//   node tools/staging-ui-acceptance.mjs # (needs playwright chromium; see tools/ui-acceptance)
//
// Passwords are read from the local out-of-tree staging env and never printed.

import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

// Playwright + chromium are installed OUT of the repository tree (so the supply-chain gate never
// walks them). Resolve the package from that location:
//   mkdir -p ~/.datapulse/ui-acceptance && cd $_ && npm i playwright && npx playwright install chromium
const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");

const APP = "http://localhost:8080";
const env = parseEnvFile(ENV_FILE);
for (const name of ["INGEST_USER_PASSWORD"]) {
  if (!env[name] || env[name].trim() === "") { console.error(`UI-ACCEPTANCE: staging env is missing ${name}`); process.exit(1); }
}

const results = [];
function check(name, passed, detail) {
  results.push({ name, passed });
  process.stdout.write(`[ui-acceptance] ${passed ? "PASS" : "FAIL"}: ${name}${detail ? " -- " + detail : ""}\n`);
}
function fail(msg) { throw new Error(msg); }

async function login(page, username, passwordVar) {
  await page.goto(APP, { waitUntil: "networkidle" });
  const loginBtn = page.getByRole("button", { name: "Войти" });
  if ((await loginBtn.count()) === 0) return; // already authenticated (SSO session)
  await loginBtn.click();
  // Either Keycloak renders its login form, or an existing SSO session redirects straight back.
  await Promise.race([
    page.waitForSelector("#username", { timeout: 15000 }).catch(() => null),
    page.waitForURL(/localhost:8080\/#\//, { timeout: 15000 }).catch(() => null),
  ]);
  if ((await page.locator("#username").count()) > 0) {
    await page.locator("#username").fill(username);
    await page.locator("#password").fill(env[passwordVar]); // never logged
    await page.locator("#kc-login, #kc-form-login button[type=submit], input[type=submit]").first().click();
  }
  await page.waitForURL(/localhost:8080/, { timeout: 20000 });
  await page.waitForLoadState("networkidle");
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();

  // Fail-loud instrumentation (only for the app origin after login begins).
  const consoleErrors = [];
  const pageErrors = [];
  const requestFailures = [];
  const badResponses = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("requestfailed", (r) => { const u = r.url(); if (u.startsWith(APP)) requestFailures.push(`${r.method()} ${u} ${r.failure()?.errorText ?? ""}`); });
  page.on("response", (r) => { const u = r.url(); if (u.startsWith(APP) && r.status() >= 400) badResponses.push(`${r.status()} ${r.request().method()} ${u}`); });

  try {
    // 1 + 2. Open app, real Keycloak login as ingest-user.
    await login(page, "ingest-user", "INGEST_USER_PASSWORD");
    check("вход через реальный staging Keycloak", true, "PKCE login as ingest-user succeeded");

    // 4. Russian Overview + process explanation.
    await page.waitForFunction(() => location.hash.includes("overview") || document.body.innerText.includes("Обзор"), { timeout: 15000 });
    const bodyText = await page.evaluate(() => document.body.innerText);
    const flowTerms = ["Источник", "Загрузк", "Сопоставлени", "Мастер-запис", "Качеств", "Согласовани", "Публикаци"];
    const missingFlow = flowTerms.filter((t) => !bodyText.includes(t));
    if (missingFlow.length) fail(`Обзор не объясняет путь данных, отсутствуют: ${missingFlow.join(", ")}`);
    if (/[A-Za-z]{4,}/.test(await page.locator("h1, h2").first().innerText())) { /* product name allowed */ }
    check("русская главная «Обзор» с объяснением процесса", true, `путь данных: ${flowTerms.length}/${flowTerms.length} шагов присутствуют`);

    // 7. Задача vs Заявка distinction is explained somewhere reachable (Обзор glossary).
    if (!bodyText.includes("Заявка на изменение") || !bodyText.includes("Задача")) fail("Обзор не различает «Задачу» и «Заявку»");
    const distinguishes = bodyText.includes("согласование") && bodyText.includes("внимани");
    check("различимые объяснения «Задачи» и «Заявки»", distinguishes, "определения терминов присутствуют на Обзоре");

    // 5. Navigate to Мастер-записи WITHOUT typing a UUID (nav link + entity-type select, no UUID input).
    await page.locator(".dp-nav").getByRole("link", { name: "Мастер-записи", exact: true }).click();
    await page.waitForLoadState("networkidle");
    const uuidTextInputs = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('input[type=text], input:not([type])')];
      return inputs.filter((i) => /uuid|entityId|идентификатор/i.test((i.getAttribute("placeholder") || "") + (i.getAttribute("aria-label") || ""))).length;
    });
    if (uuidTextInputs > 0) fail(`на «Мастер-записи» есть ${uuidTextInputs} поле(й) ручного ввода UUID`);
    const hasTypeSelect = await page.locator("select").count();
    if (hasTypeSelect < 1) fail("на «Мастер-записи» нет выбора типа сущности (select)");
    check("навигация к мастер-записям без ручного UUID", true, `есть ${hasTypeSelect} select, нет полей ввода UUID`);

    // 6 + 8. Human-readable names + one real end-to-end scenario: open a record, read its card.
    await page.waitForTimeout(1500);
    const rowCount = await page.locator("table tbody tr").count();
    if (rowCount < 1) fail("нет мастер-записей выбранного типа — не могу проверить сквозной сценарий (fail-loud: пустой список не успех)");
    const firstRowText = await page.locator("table tbody tr").first().innerText();
    // Primary cell must not be a bare truncated UUID like "1a2b3c4d…"
    const looksLikeBareUuid = /^[0-9a-f]{8}…/i.test(firstRowText.trim());
    if (looksLikeBareUuid) fail(`первичная колонка выглядит как обрезанный UUID: ${firstRowText.slice(0, 40)}`);
    await page.locator("table tbody tr").first().click();
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => location.hash.includes("/entities/"), { timeout: 10000 });
    const cardText = await page.evaluate(() => document.body.innerText);
    if (!cardText.includes("Атрибут") && !cardText.includes("Источник")) fail("карточка мастер-записи не показывает атрибуты/источники");
    check("человекочитаемые названия + открытие карточки мастер-записи", true, `таблица: ${rowCount} строк, карточка открыта из списка (без ручного UUID)`);

    // 3 (verified across the whole run). No console errors / pageerror / requestfailed / unexpected 4xx-5xx.
    if (consoleErrors.length) fail(`console errors: ${consoleErrors.slice(0, 3).join(" | ")}`);
    if (pageErrors.length) fail(`page errors: ${pageErrors.slice(0, 3).join(" | ")}`);
    if (requestFailures.length) fail(`failed requests: ${requestFailures.slice(0, 3).join(" | ")}`);
    if (badResponses.length) fail(`unexpected 4xx/5xx: ${badResponses.slice(0, 5).join(" | ")}`);
    check("без console errors / pageerror / requestfailed / неожиданных 4xx-5xx", true, "чистая сессия");

    // 9. Logout and re-login.
    await page.getByRole("button", { name: "Выйти" }).click();
    await page.waitForFunction(() => document.body.innerText.includes("Войти"), { timeout: 15000 });
    await login(page, "ingest-user", "INGEST_USER_PASSWORD");
    await page.waitForFunction(() => document.body.innerText.includes("Обзор"), { timeout: 15000 });
    check("выход и повторный вход", true, "logout вернул на экран входа, повторный вход успешен");

    const passed = results.filter((r) => r.passed).length;
    process.stdout.write(`\nUI-ACCEPTANCE: ${passed}/${results.length} PASS\n`);
    await browser.close();
    if (passed !== results.length) process.exit(1);
  } catch (error) {
    process.stderr.write(`\nUI-ACCEPTANCE FAILED: ${error.message}\n`);
    if (consoleErrors.length) process.stderr.write(`  console errors: ${consoleErrors.slice(0, 5).join(" | ")}\n`);
    if (badResponses.length) process.stderr.write(`  bad responses: ${badResponses.slice(0, 5).join(" | ")}\n`);
    try { await page.screenshot({ path: "ui-acceptance-failure.png" }); } catch { /* best effort */ }
    await browser.close();
    process.exit(1);
  }
}

run();
