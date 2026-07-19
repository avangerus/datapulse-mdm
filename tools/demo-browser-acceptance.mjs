// P2-I3-CLOSEOUT S3 — targeted browser evidence for the coherent multi-domain demo pack (Playwright).
//
// NOT the authoritative UX acceptance (independent Norman does that). It captures the S3-specific
// observations against the demo pack seeded by tools/demo-seed.mjs, on the freshly rebuilt S2 web:
//   * the master-records type selector is DOMAIN-GROUPED and offers all three demo types
//     (Закупки → Поставщики; Оргструктура → Подразделения, Должности);
//   * each type renders its OWN presentation columns/headers and a business title from the model;
//   * a merged Должность shows its title («Директор по финансам»), never «Без названия»;
//   * the supplier steward journey still opens a golden card with provenance (no regression);
//   * raw codes (entity-type code, attribute paths, survivorship rule ids, UUIDs) stay OUT of the
//     primary card — only inside «Технические сведения».
//
//   node tools/staging.mjs up && node tools/demo-seed.mjs && node tools/demo-browser-acceptance.mjs

import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");

const APP = "http://localhost:8080";
const env = parseEnvFile(ENV_FILE);
if (!env["INGEST_USER_PASSWORD"]) { console.error("demo-browser: staging env missing INGEST_USER_PASSWORD"); process.exit(1); }

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const visibleText = (page) => page.evaluate(() => document.body.innerText);
const results = [];
const observations = {};
function check(name, passed, detail) { results.push({ name, passed }); process.stdout.write(`[demo-browser] ${passed ? "PASS" : "FAIL"}: ${name}${detail ? " -- " + detail : ""}\n`); }
function fail(msg) { throw new Error(msg); }

async function login(page) {
  await page.goto(APP, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Войти" }).click();
  await page.waitForSelector("#username", { timeout: 20000 });
  await page.locator("#username").fill("ingest-user");
  await page.locator("#password").fill(env["INGEST_USER_PASSWORD"]);
  await page.locator("#kc-login, input[type=submit]").first().click();
  await page.waitForURL(/localhost:8080/, { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  await page.locator(".dp-user-name").waitFor({ timeout: 15000 });
}

async function openMasterData(page) {
  await page.getByRole("link", { name: "Мастер-данные", exact: true }).click();
  await page.waitForLoadState("networkidle");
}

// Select an entity type, retrying to guard the auto-select race, until the heading shows the plural.
async function selectType(page, entityType, expectedPlural) {
  const sel = page.locator(".dp-filters select").first();
  await sel.waitFor({ state: "visible", timeout: 15000 });
  for (let i = 0; i < 30; i++) {
    await sel.selectOption(entityType).catch(() => {});
    if (await page.getByRole("heading", { name: expectedPlural, exact: true }).count()) return;
    await sleep(200);
  }
  fail(`не удалось выбрать тип «${expectedPlural}» (${entityType})`);
}

async function searchOpen(page, entityType, plural, term) {
  await openMasterData(page);
  await selectType(page, entityType, plural);
  await page.locator(".dp-panel input").first().fill(term);
  await page.getByRole("button", { name: "Найти", exact: true }).click();
  await page.waitForLoadState("networkidle");
  const row = page.locator("table tbody tr").first();
  await row.waitFor({ timeout: 20000 });
  await row.click();
  await page.waitForURL(/#\/entities\/[^/]+\/[0-9a-f-]+/u, { timeout: 10000 });
  // The golden card renders async ("Загрузка…" first) — wait for the reference-record heading.
  await page.getByText("Эталонная запись", { exact: false }).first().waitFor({ timeout: 20000 });
}

async function columnHeaders(page) {
  await page.locator("table thead th").first().waitFor({ timeout: 20000 });
  return page.locator("table thead th").allInnerTexts();
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  try {
    await login(page);

    // 1. Domain-grouped selector: two domains, three types.
    await openMasterData(page);
    const sel = page.locator(".dp-filters select").first();
    await sel.waitFor({ state: "visible", timeout: 15000 });
    const groups = await sel.evaluate((s) => Array.from(s.querySelectorAll("optgroup")).map((g) => ({
      label: g.label, options: Array.from(g.querySelectorAll("option")).map((o) => o.textContent.trim()),
    })));
    observations.domainGroups = groups;
    const byLabel = Object.fromEntries(groups.map((g) => [g.label, g.options]));
    if (!byLabel["Закупки"] || !byLabel["Закупки"].some((o) => o.includes("Поставщики"))) fail(`нет группы «Закупки»/«Поставщики»: ${JSON.stringify(groups)}`);
    if (!byLabel["Оргструктура"] || !byLabel["Оргструктура"].some((o) => o.includes("Подразделения")) || !byLabel["Оргструктура"].some((o) => o.includes("Должности")))
      fail(`группа «Оргструктура» не содержит «Подразделения» и «Должности»: ${JSON.stringify(groups)}`);
    check("селектор типов domain-группированный: Закупки→Поставщики; Оргструктура→Подразделения, Должности", true, `${groups.length} домена, 3 типа`);

    // 2. Suppliers: presentation columns + business title (steward journey not regressed).
    await searchOpen(page, "supplier", "Поставщики", "Вектор");
    const supplierCard = await visibleText(page);
    if (!/Источник/.test(supplierCard) || !/Правило выбора/.test(supplierCard) || !/Достоверность/.test(supplierCard) || !/Эталонная запись/.test(supplierCard))
      fail("карточка поставщика без provenance (Источник/Правило выбора/Достоверность/Эталонная запись)");
    if (UUID_RE.test(supplierCard)) fail(`UUID на карточке поставщика: ${supplierCard.match(UUID_RE)?.[0]}`);
    check("поставщик: карточка с эталонной записью + provenance, без UUID (журнал стюарда не регрессировал)", true, "Источник/Правило выбора/Достоверность");

    // 3. Departments: own presentation columns (Код, Центр затрат), business title.
    await openMasterData(page);
    await selectType(page, "department", "Подразделения");
    const deptHeaders = await columnHeaders(page);
    observations.departmentColumns = deptHeaders;
    if (!deptHeaders.some((h) => /Наименование/.test(h)) || !deptHeaders.some((h) => /Код/.test(h)) || !deptHeaders.some((h) => /Центр затрат/.test(h)))
      fail(`колонки подразделений не из presentation: ${JSON.stringify(deptHeaders)}`);
    check("подразделения: колонки из presentation (Наименование, Код, Центр затрат)", true, deptHeaders.join(" | "));

    // 4. Positions: own presentation columns + a merged record shows its TITLE (not «Без названия»).
    await searchOpen(page, "position", "Должности", "Директор по финансам");
    const posCard = await visibleText(page);
    observations.positionCardHead = posCard.split("\n").slice(0, 6).join(" / ");
    if (/Без названия/.test(posCard)) fail("должность показана как «Без названия» — displayName из titleAttribute не спроецирован");
    if (!/Директор по финансам/.test(posCard)) fail("на карточке должности нет её наименования «Директор по финансам»");
    if (!/Наименование должности/.test(posCard)) fail("на карточке должности нет ярлыка «Наименование должности» из модели");
    if (!/Грейд/.test(posCard)) fail("на карточке должности нет ярлыка «Грейд» из модели");
    // Raw codes must NOT leak onto the primary card (they live only inside «Технические сведения»).
    if (/\/title|\/grade|\/departmentCode/.test(posCard)) fail("сырой attribute path виден на карточке должности");
    if (/titleRecent|gradeRecent|survivorship/.test(posCard)) fail("техническое имя survivorship-правила видно на карточке должности");
    if (/\bposition\b/.test(posCard)) fail("сырой код типа «position» виден на карточке должности");
    if (UUID_RE.test(posCard)) fail(`UUID на карточке должности: ${posCard.match(UUID_RE)?.[0]}`);
    check("должность: title показан («Директор по финансам»), ярлыки модели, без пути/rule id/кода типа/UUID", true, "displayName из titleAttribute");

    // 5. Positions list column headers reflect the position model presentation.
    await openMasterData(page);
    await selectType(page, "position", "Должности");
    const posHeaders = await columnHeaders(page);
    observations.positionColumns = posHeaders;
    if (!posHeaders.some((h) => /Наименование должности/.test(h)) || !posHeaders.some((h) => /Грейд/.test(h)))
      fail(`колонки должностей не из presentation: ${JSON.stringify(posHeaders)}`);
    check("должности: колонки-заголовки из presentation (Наименование должности … Грейд)", true, posHeaders.join(" | "));

    if (consoleErrors.length) fail(`console errors: ${consoleErrors.slice(0, 3).join(" | ")}`);
    check("без console errors в мультидоменной сессии", true, "чистая сессия");

    const passed = results.filter((r) => r.passed).length;
    process.stdout.write(`\n=== S3 BROWSER OBSERVATIONS ===\n${JSON.stringify(observations, null, 2)}\n`);
    process.stdout.write(`\nDEMO-BROWSER: ${passed}/${results.length} PASS\n`);
    await browser.close();
    if (passed !== results.length) process.exit(1);
  } catch (error) {
    process.stderr.write(`\nDEMO-BROWSER FAILED: ${error.message}\n`);
    try { process.stderr.write(`visible text:\n${(await visibleText(page)).slice(0, 900)}\n`); } catch { /* best effort */ }
    await browser.close();
    process.exit(1);
  }
}

run();
