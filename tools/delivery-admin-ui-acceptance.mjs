// Delivery-admin browser acceptance for the real human administration contour.
// This is intentionally read-only: the browser may inspect consumers, subscriptions, model
// metadata and quarantine, but it never downloads a snapshot or sends a consumer ACK.
//
//   node tools/delivery-admin-ui-acceptance.mjs
//
// The journey uses a fresh Playwright context and the dedicated human delivery-admin user. A
// second fresh context proves that the ordinary steward cannot enter the route and receives an
// actionable redirect notice instead of a dead-end screen.

import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");
const APP = "http://localhost:8080";
const env = parseEnvFile(ENV_FILE);
const adminPassword = env.DELIVERY_ADMIN_USER_PASSWORD;
const stewardPassword = env.INGEST_USER_PASSWORD;
if (!adminPassword || !stewardPassword) throw new Error("staging env is missing delivery-admin or steward password");

async function login(page, username, password) {
  await page.goto(APP, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await page.locator("#username").waitFor({ timeout: 20_000 });
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.locator("#kc-login, #kc-form-login button[type=submit], input[type=submit]").first().click();
  await page.waitForURL(/localhost:8080/, { timeout: 20_000 });
  await page.waitForLoadState("networkidle");
}

function monitor(page, appFailures) {
  page.on("console", (message) => { if (message.type() === "error") appFailures.push(`console: ${message.text()}`); });
  page.on("pageerror", (error) => appFailures.push(`pageerror: ${error.message}`));
  page.on("requestfailed", (request) => {
    if (request.url().startsWith(APP)) appFailures.push(`requestfailed: ${request.method()} ${request.url()}`);
  });
  page.on("response", (response) => {
    if (response.url().startsWith(APP) && response.status() >= 400) appFailures.push(`response ${response.status()}: ${response.request().method()} ${response.url()}`);
  });
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const failures = [];
  try {
    const adminContext = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const adminPage = await adminContext.newPage();
    monitor(adminPage, failures);
    await login(adminPage, "delivery-admin-user", adminPassword);

    const publications = adminPage.getByRole("link", { name: "Публикации", exact: true });
    await publications.waitFor({ timeout: 15_000 });
    await publications.click();
    await adminPage.waitForURL(/#\/publications$/u, { timeout: 10_000 });
    await adminPage.getByRole("heading", { name: "Публикации", exact: true }).waitFor({ timeout: 15_000 });
    await adminPage.getByText("Зарегистрированные потребители", { exact: true }).waitFor({ timeout: 15_000 });
    await adminPage.getByText("Инвентарь подписок", { exact: true }).waitFor({ timeout: 15_000 });
    await adminPage.getByRole("heading", { name: "Создать подписку", exact: true }).waitFor({ timeout: 15_000 });

    const creation = adminPage.locator(".dp-panel").filter({ hasText: "Создать подписку" });
    const modelSelect = creation.getByRole("combobox").nth(1);
    await modelSelect.waitFor({ state: "visible", timeout: 15_000 });
    const modelValue = await modelSelect.locator("option").evaluateAll((options) => options.map((option) => option.value).find((value) => value !== ""));
    if (modelValue === undefined) throw new Error("delivery-admin model catalog has no selectable published model");
    await modelSelect.selectOption(modelValue);
    const checklist = creation.locator("fieldset.dp-checklist");
    await checklist.waitFor({ state: "visible", timeout: 15_000 });
    if (await checklist.locator("input[type=checkbox]:checked").count() !== 0) throw new Error("new subscription form is not deny-all by default");
    await checklist.getByText(/Сейчас поля не выбраны/u).waitFor({ timeout: 10_000 });

    const primaryVisible = await adminPage.evaluate(() => {
      const clone = document.body.cloneNode(true);
      clone.querySelectorAll("details.dp-tech").forEach((details) => details.remove());
      return clone.textContent ?? "";
    });
    if (/Скачать|Подтвердить установку|ACK|Bearer/u.test(primaryVisible)) throw new Error("browser delivery-admin surface exposes consumer download/ACK mechanics");
    if (/\b(?:sodd|sodm|sodw)-[0-9a-f]{8,}\b/iu.test(primaryVisible)) throw new Error("delivery-admin primary surface exposes a raw technical model id");
    if (/\b(?:fullName|legalName|email)\b/u.test(primaryVisible)) throw new Error("delivery-admin primary surface exposes a raw technical attribute id");
    const legacyCards = adminPage.locator(".dp-subscription-card", { hasText: "Требуется описание модели" });
    const legacyCount = await legacyCards.count();
    for (let index = 0; index < legacyCount; index += 1) {
      const card = legacyCards.nth(index);
      const details = card.locator(":scope > details.dp-tech");
      if (await details.count() !== 1) throw new Error("legacy subscription has no separate technical-details block");
      if (await details.evaluate((element) => element.open)) throw new Error("legacy subscription technical details are open by default");
      if (await card.getByRole("button", { name: "Выпустить новую проекцию", exact: true }).count() !== 0) throw new Error("legacy subscription exposes the new-projection mutation");
      if (await card.locator("fieldset.dp-checklist").count() !== 0) throw new Error("legacy subscription exposes field-management controls");
      const primaryText = await card.locator(":scope > :not(details)").allInnerTexts();
      const technicalIdentifiers = await details.locator(".dp-tech-row").evaluateAll((rows) => rows
        .filter((row) => ["Модель", "Тип сущности", "Домен", "Атрибуты модели", "Разрешённые поля (технически)"].includes(row.querySelector("dt")?.textContent?.trim() ?? ""))
        .map((row) => row.querySelector("dd code")?.textContent?.trim() ?? "")
        .filter(Boolean));
      for (const identifier of technicalIdentifiers.flatMap((value) => value.split(/[,\s]+/u)).filter(Boolean)) {
        if (primaryText.join(" ").includes(identifier)) throw new Error(`legacy subscription exposes raw identifier outside TechnicalDetails: ${identifier}`);
      }
    }
    const technicalDetails = await adminPage.locator("details.dp-tech").evaluateAll((details) => details.every((item) => !item.open));
    if (!technicalDetails) throw new Error("technical delivery details are open on the primary browser path");
    if (await adminPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) throw new Error("delivery-admin page overflows horizontally at 1366x768");

    await adminContext.close();

    const stewardContext = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const stewardPage = await stewardContext.newPage();
    monitor(stewardPage, failures);
    await login(stewardPage, "ingest-user", stewardPassword);
    if (await stewardPage.getByRole("link", { name: "Публикации", exact: true }).count() !== 0) throw new Error("ordinary steward navigation exposes delivery-admin route");
    await stewardPage.goto(`${APP}/#/publications`, { waitUntil: "networkidle" });
    await stewardPage.waitForFunction(() => window.location.hash.startsWith("#/overview?notice="), undefined, { timeout: 10_000 });
    await stewardPage.getByText(/отдельной human identity с ролью управления доставкой/u).waitFor({ timeout: 10_000 });
    await stewardContext.close();

    if (failures.length) throw new Error(failures.slice(0, 5).join(" | "));
    console.log(`DELIVERY-ADMIN-UI: PASS (human admin journey; deny-all default; ${legacyCount} legacy card(s) checked when present; no browser download/ACK; steward redirect explained)`);
  } finally {
    await browser.close();
  }
}

run().catch((error) => {
  console.error(`DELIVERY-ADMIN-UI FAILED: ${error.message}`);
  process.exit(1);
});
