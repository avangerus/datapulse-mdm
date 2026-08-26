// P3-I1 — browser acceptance for the Supplier Stewardship vertical slice (Playwright/Chromium).
// Drives the real staging stack at http://localhost:8080 through a REAL Keycloak login and the real
// data-steward journey: master-records list -> search -> open card by click -> Golden Record +
// provenance -> source records -> quality issue -> duplicate comparison -> create a change request
// via the human form -> real logout. Fail-loud: a skip, a silent SSO re-login, a console/page error,
// a failed request, an unexpected 4xx/5xx, or a visible raw UUID/JSON on a primary screen is a FAILURE.
//
//   node tools/staging.mjs up            # stack must be running first (realm re-imported)
//   node tools/staging-ui-acceptance.mjs # needs playwright chromium (out-of-tree PLAYWRIGHT_HOME)
//
// Passwords are read from the local out-of-tree staging env and never printed. Suppliers, a review-band
// duplicate and a quality issue are seeded through the REAL ingestion API (an admin bootstrap, exactly
// like the e2e scenario) — never faked in the UI and never a pre-existing fixture reused as if created.
// Quarantine is different: this script does not manufacture a failed event or redrive an opaque existing
// one. Its critical operator checks therefore require a seeded or pre-existing quarantine fixture.

import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");

const APP_PORT = process.env.STAGING_WEB_PORT || "8080";
const KEYCLOAK_PORT = process.env.STAGING_KEYCLOAK_PORT || "8081";
const APP = `http://localhost:${APP_PORT}`;
const env = parseEnvFile(ENV_FILE);
if (!env["INGEST_USER_PASSWORD"] || env["INGEST_USER_PASSWORD"].trim() === ""
    || !env["INTEGRATION_USER_PASSWORD"] || env["INTEGRATION_USER_PASSWORD"].trim() === "") {
  console.error("UI-ACCEPTANCE: staging env is missing INGEST_USER_PASSWORD or INTEGRATION_USER_PASSWORD");
  process.exit(1);
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const RAW_SCOPE_RE = /mdm:(read|ingest|steward|change|model)/;

// ---- API bootstrap (admin action, not part of the user journey) -----------------------------------
const KEYCLOAK = `http://localhost:${KEYCLOAK_PORT}/realms/datapulse/protocol/openid-connect/token`;
const canonical = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
};
const checksumOf = (payload) => createHash("sha256").update(canonical(payload)).digest("hex");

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
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function ensureModel(tok) {
  const list = await api(tok, "GET", "/models");
  const existing = (list.body?.items ?? []).find((m) => m.modelId === "supplier");
  if (existing && existing.status === "published") {
    // S2: the UI is model-driven, so the published supplier model must carry presentation semantics
    // and attribute labels (S1 contract). A legacy published version without either gets a new
    // labeled version.
    const current = await api(tok, "GET", "/models/supplier");
    const attributes = current.body?.definition?.attributes;
    const labelFor = (name) => attributes?.find((attribute) => attribute?.name === name)?.label;
    if (current.status === 200
      && current.body?.definition?.presentation !== undefined
      && labelFor("legalName") === "Юридическое наименование"
      && labelFor("taxId") === "ИНН"
      && attributes?.find((attribute) => attribute?.name === "legalAddress")?.type === "object") return;
  }
  // Matching tuned so two records that share a taxId but differ in legalName land in the REVIEW band
  // (taxIdExact 70 + legalNameSimilarity 30, autoMatchAt 100) — a real duplicate to compare, not an
  // auto-merge. taxIdFormat pattern yields a real open quality issue on a malformed ИНН.
  // Presentation + attribute labels are part of the published model (S1): the S2 UI derives the
  // domain grouping, column headers and search hint from here — nothing is hard-coded client-side.
  const definition = {
    apiVersion: "datapulse.io/v1", domain: "procurement", entityType: "supplier", version: 1,
    attributes: [
      { name: "legalName", type: "string", required: true, classification: "internal", searchable: true, label: "Юридическое наименование" },
      { name: "taxId", type: "string", required: true, classification: "confidential", searchable: true, label: "ИНН" },
      { name: "legalAddress", type: "object", required: false, classification: "internal", label: "Юридический адрес" },
    ],
    presentation: {
      domainLabel: "Закупки",
      singularLabel: "Поставщик",
      pluralLabel: "Поставщики",
      titleAttribute: "legalName",
      listAttributes: ["taxId"],
    },
    matching: {
      blockingKeys: [["taxId"]],
      features: [
        { id: "taxIdExact", version: 1, kind: "exact", weight: 70 },
        { id: "legalNameSimilarity", version: 1, kind: "similarity", weight: 30 },
      ],
      maxClusterSize: 10,
      decision: { autoMatchAt: 100, reviewAt: 65, conflictFeatures: [] },
    },
    survivorship: {
      legalName: { id: "legalNameRecent", version: 1, kind: "mostRecent" },
      taxId: { id: "taxIdRecent", version: 1, kind: "mostRecent" },
    },
    quality: [
      { id: "legalNameRequired", severity: "error", kind: "required", attribute: "legalName", message: "Юридическое имя обязательно" },
      { id: "taxIdFormat", severity: "error", kind: "pattern", attribute: "taxId", pattern: "^[0-9]{10}$", message: "ИНН: 10 цифр" },
    ],
    approvalPolicies: { supplierPublication: { requiredRoles: ["data_steward"], minApprovals: 1 } },
    lifecycle: { initialState: "draft", states: ["draft", "published"], transitions: [{ event: "publish", from: "draft", to: "published", guards: ["noCriticalIssues", "reasonRequired", "validationPassed"], approvalPolicy: "supplierPublication" }] },
  };
  // Publishing copies the base version's definition, so a presentation upgrade always needs a NEW
  // draft version first (append-only model history), then a publish of that new latest version.
  const created = await api(tok, "POST", "/models", { modelId: "supplier", definition });
  if (created.status !== 202) throw new Error(`prerequisite model create -> ${created.status}`);
  const latest = await poll("new supplier draft version visible", async () => {
    const r = await api(tok, "GET", "/models");
    const m = (r.body?.items ?? []).find((x) => x.modelId === "supplier");
    if (!m) return null;
    if (existing !== undefined && m.latestVersion <= existing.latestVersion) return null;
    return m.latestVersion;
  });
  const pub = await api(tok, "POST", "/models/supplier/publish", { baseVersion: latest, reason: "ui-acceptance prerequisite: publish supplier model" });
  if (pub.status !== 202) throw new Error(`prerequisite model publish -> ${pub.status}`);
  await poll("published supplier model with presentation", async () => {
    const r = await api(tok, "GET", "/models/supplier");
    const attributes = r.body?.definition?.attributes;
    const labelFor = (name) => attributes?.find((attribute) => attribute?.name === name)?.label;
    return r.status === 200
      && r.body?.definition?.presentation !== undefined
      && labelFor("legalName") === "Юридическое наименование"
      && labelFor("taxId") === "ИНН"
      && attributes?.find((attribute) => attribute?.name === "legalAddress")?.type === "object" ? true : null;
  });
}

async function ingest(tok, sourceSystem, externalId, payload) {
  const r = await api(tok, "POST", "/source-records", { sourceSystem, sourceEntityType: "supplier", externalId, schemaVersion: 1, payload, checksum: checksumOf(payload) });
  if (r.status !== 202) throw new Error(`ingest ${externalId} -> ${r.status}: ${JSON.stringify(r.body)}`);
}

async function poll(description, probe, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(2500);
  }
  throw new Error(`timed out waiting for: ${description}`);
}

// Seed suppliers through the real pipeline: a review-band duplicate pair (same ИНН, similar names) and
// one supplier with a malformed ИНН that raises an open quality issue. Returns the human names used.
async function seed(tok) {
  const run = randomUUID().slice(0, 6);
  // Staging keeps its volume between runs. A fixed blocking key eventually trips the real
  // maxClusterSize guard and makes this otherwise independent seed depend on old acceptance data.
  // Keep the value a valid 10-digit tax id, but make it unique per run.
  const taxTail = Number.parseInt(randomUUID().replace(/\D/gu, "").slice(0, 6) || "1", 10) % 1_000_000;
  const taxShared = `7704${String(taxTail).padStart(6, "0")}`;
  const vektor = { extId: `ui-vektor-${run}`, name: "ООО Вектор", tax: taxShared };
  const vektorPlus = { extId: `ui-vektorplus-${run}`, name: "ООО Вектор Плюс", tax: taxShared };
  const kaskad = { extId: `ui-kaskad-${run}`, name: "ООО Каскад", tax: `77-BROKEN-${run}` };

  await ingest(tok, "erp", vektor.extId, { legalName: vektor.name, taxId: vektor.tax, legalAddress: { city: "Москва", street: `Тестовая ${run}` } });
  await ingest(tok, "crm", vektorPlus.extId, { legalName: vektorPlus.name, taxId: vektorPlus.tax });
  await ingest(tok, "erp", kaskad.extId, { legalName: kaskad.name, taxId: kaskad.tax });

  // Wait for the golden records and the open review-band match case + quality issue.
  const findGolden = (extId) => async () => {
    const r = await api(tok, "GET", `/entities/supplier?externalId=${extId}`);
    const item = (r.body?.items ?? [])[0];
    return item ? item : null;
  };
  await poll(`golden for ${vektor.extId}`, findGolden(vektor.extId));
  await poll(`golden for ${vektorPlus.extId}`, findGolden(vektorPlus.extId));
  const kaskadGolden = await poll(`golden for ${kaskad.extId}`, findGolden(kaskad.extId));
  await poll("open review-band match case", async () => {
    const r = await api(tok, "GET", "/match-cases?status=open&pageSize=50");
    return (r.body?.items ?? []).length > 0 ? true : null;
  });
  await poll("open quality issue on the malformed supplier", async () => {
    const r = await api(tok, "GET", `/entities/supplier/${kaskadGolden.entityId}/quality-issues?status=open`);
    return (r.body?.items ?? []).some((i) => i.ruleId === "taxIdFormat") ? true : null;
  });
  return { vektor, kaskad };
}

// ---- browser checks -------------------------------------------------------------------------------
const results = [];
function check(name, passed, detail) {
  results.push({ name, passed });
  process.stdout.write(`[ui-acceptance] ${passed ? "PASS" : "FAIL"}: ${name}${detail ? " -- " + detail : ""}\n`);
}
function fail(msg) { throw new Error(msg); }
const visibleText = (page) => page.evaluate(() => document.body.innerText);
async function assertNoRootOverflow(page, checkpoint) {
  const overflowing = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (overflowing) fail(`горизонтальный overflow корневого документа на этапе «${checkpoint}»`);
}

async function fillKeycloakFormIfPresent(page, username = "ingest-user", password = env["INGEST_USER_PASSWORD"]) {
  const hasForm = await page.locator("#username").count();
  if (hasForm === 0) return false;
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password); // never logged
  await page.locator("#kc-login, #kc-form-login button[type=submit], input[type=submit]").first().click();
  await page.waitForURL(new RegExp(`localhost:${APP_PORT}/`), { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  return true;
}

// Multi-domain S2: the type selector auto-picks the first published model (which need not be
// «Поставщики» once several domains are published), and that auto-select can race a single
// selectOption. Retry until the page confirms the supplier type (heading «Поставщики»).
async function selectSupplierType(page) {
  const typeSelect = page.locator(".dp-filters select").first();
  await typeSelect.waitFor({ state: "visible", timeout: 15000 });
  for (let i = 0; i < 30; i++) {
    await typeSelect.selectOption("supplier").catch(() => {});
    if (await page.getByRole("heading", { name: "Поставщики", exact: true }).count()) return;
    await sleep(200);
  }
  fail("не удалось выбрать тип «Поставщики» в мультидоменном селекторе");
}

async function searchAndOpen(page, term, expectedName = term) {
  await page.getByRole("link", { name: "Мастер-данные", exact: true }).click();
  await page.waitForLoadState("networkidle");
  await selectSupplierType(page);
  const searchBox = page.locator(".dp-panel input").first();
  await searchBox.fill(term);
  await page.getByRole("button", { name: "Найти", exact: true }).click();
  await page.waitForLoadState("networkidle");
  const rows = page.locator("table tbody tr");
  await rows.first().waitFor({ timeout: 15000 });
  for (let index = 0; index < await rows.count(); index += 1) {
    const row = rows.nth(index);
    if ((await row.locator("td").first().innerText()).trim() !== expectedName) continue;
    await row.click();
    await page.waitForURL(/#\/entities\/[^/]+\/[0-9a-f-]+/u, { timeout: 10000 });
    return;
  }
  fail(`не найдена seeded запись «${expectedName}» после поиска «${term}»`);
}

async function run() {
  const tok = await apiToken();
  await ensureModel(tok);
  const { vektor, kaskad } = await seed(tok);

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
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
    // 1 + 2. Open app, real Keycloak login (the form MUST appear on a fresh context).
    await page.goto(APP, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Войти" }).click();
    await page.waitForSelector("#username", { timeout: 20000 });
    if (!(await fillKeycloakFormIfPresent(page))) fail("Keycloak login form did not appear on first login");
    check("вход через реальный staging Keycloak (форма показана)", true, "PKCE login as ingest-user");

    // 3. Workspace shows a human name (top bar), no visible UUID / raw scope on the Обзор.
    await page.locator(".dp-user-name").waitFor({ timeout: 15000 });
    const userName = (await page.locator(".dp-user-name").innerText()).trim();
    if (!/Ingest User|ingest-user/.test(userName)) fail(`имя пользователя не человекочитаемо: «${userName}»`);
    const overview = await visibleText(page);
    if (UUID_RE.test(overview)) fail(`на Обзоре виден UUID: ${overview.match(UUID_RE)?.[0]}`);
    if (RAW_SCOPE_RE.test(overview)) fail(`на Обзоре виден сырой scope-код: ${overview.match(RAW_SCOPE_RE)?.[0]}`);
    check("Обзор: человекочитаемое имя пользователя, без UUID и raw-scope", true, `пользователь «${userName}»`);

    // 3b. This steward token has no delivery-admin/consume scope, so the delivery workspace is not
    // shown in its navigation. Source onboarding remains a separate configure-only contour.
    const nav = (await page.locator(".dp-sidebar").innerText()).trim();
    if (/Публикации/.test(nav)) fail("в навигации показана публикация без delivery scope");
    if (/Источники и загрузки|Администрирование/.test(nav)) fail("в навигации остался отложенный раздел загрузки источников");
    check("навигация учитывает delivery scope и не показывает чужой контур", true, "чистая IA стюарда");

    // 4 + 5. Open the master-records list, search an existing supplier, open the card by click (no UUID).
    await searchAndOpen(page, "Вектор", vektor.name);
    await page.getByText(new RegExp(vektor.name), { exact: false }).first().waitFor({ timeout: 15000 });
    check("список поставщиков, поиск и открытие карточки кликом (без ручного UUID)", true, `запись «${vektor.name}»`);

    // 6. Golden Record + provenance visible on the card (Обзор tab is default): business attribute
    // name, source system, plain-language rule and confidence — and NO raw path / rule id / survivorship
    // id / UUID / JSON on the main path (those live only inside «Технические сведения»).
    const card = await visibleText(page);
    if (!/Источник/.test(card)) fail("на карточке нет столбца «Источник» (система-источник значения)");
    if (!/Правило выбора/.test(card)) fail("на карточке нет provenance (столбец «Правило выбора»)");
    if (!/Достоверность/.test(card)) fail("на карточке нет достоверности значений");
    if (!/Эталонная запись/.test(card)) fail("на карточке нет термина «Эталонная запись»");
    if (UUID_RE.test(card)) fail(`на карточке виден UUID вне технических сведений: ${card.match(UUID_RE)?.[0]}`);
    if (/\{\s*"/.test(card)) fail("на карточке виден raw JSON вне технического режима");
    if (/\/legalName|\/taxId/.test(card)) fail("на карточке виден сырой attribute path вне технического режима");
    if (/taxIdRecent|legalNameRecent|survivorship/.test(card)) fail("на карточке видно техническое имя survivorship-правила");
    if (!/Составное значение · 2 полей/.test(card)) fail("составной юридический адрес не показан безопасной сводкой");
    if (/"city"|"street"/.test(card)) fail("на карточке виден raw JSON составного адреса");
    await assertNoRootOverflow(page, "карточка эталонной записи");
    check("Эталонная запись: бизнес-имя, источник, правило и достоверность (без пути/rule id/UUID/JSON)", true, "источник + правило выбора + достоверность");

    // 7. Source records tab.
    await page.getByRole("button", { name: "Исходные записи", exact: true }).click();
    await page.getByText(/erp|crm/, { exact: false }).first().waitFor({ timeout: 15000 });
    check("просмотр исходных записей", true, "видна система-источник");

    // 8. Quality issue: open the malformed supplier and its Качество tab.
    await searchAndOpen(page, "Каскад", kaskad.name);
    await page.getByText(new RegExp(kaskad.name), { exact: false }).first().waitFor({ timeout: 15000 });
    await page.getByRole("button", { name: "Качество", exact: true }).click();
    await page.getByText(/^(?:Tax id: 10 digits|ИНН: 10 цифр)$/u, { exact: true }).locator(":scope:visible").first().waitFor({ timeout: 15000 });
    const qualityRow = page.locator("tr").filter({ hasText: /(?:Tax id: 10 digits|ИНН: 10 цифр)/u }).first();
    for (const action of ["Принять", "Исключение", "Исправлено"]) {
      const actionButton = qualityRow.getByRole("button", { name: action, exact: true });
      if (await actionButton.count() !== 1 || !(await actionButton.isVisible()) || await actionButton.isDisabled())
        fail(`кнопка действия «${action}» недоступна для seeded quality issue`);
    }
    await qualityRow.getByRole("button", { name: "Принять", exact: true }).click();
    const qualityReason = page.getByRole("textbox").last();
    await qualityReason.waitFor({ state: "visible", timeout: 10000 });
    await qualityReason.fill(`приёмка UI: подтверждена проблема ${kaskad.name}`);
    await page.getByRole("button", { name: "Подтвердить", exact: true }).click();
    await qualityRow.getByText("Принята", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
    await assertNoRootOverflow(page, "quality issue после безопасного принятия");
    check("quality issue: доступны действия и безопасное «Принять» подтверждено статусом «Принята»", true, "reason заполнен через role-based textbox");

    // 9. Duplicate comparison.
    await page.getByRole("link", { name: "Проверка дублей", exact: true }).click();
    await page.waitForLoadState("networkidle");
    const dupRow = page.locator("table tbody tr").first();
    await dupRow.waitFor({ timeout: 15000 });
    await dupRow.click();
    await page.waitForURL(/#\/duplicates\/[0-9a-f-]+/u, { timeout: 10000 });
    await page.getByText("Сравнение записей", { exact: false }).first().waitFor({ timeout: 15000 });
    // The match matrix shows the NORMALISED source-record previews (lowercased «вектор»), so match
    // case-insensitively rather than against the golden's original-cased «ООО Вектор».
    await page.getByText(/вектор/i, { exact: false }).first().waitFor({ timeout: 15000 });
    // Natural-language decision + predicted merge result, NOT a raw feature matrix. Feature ids
    // (taxIdExact/legalNameSimilarity), weights and fractional scores must stay in «Технические
    // сведения» (a closed <details>, so excluded from innerText).
    const dup = await visibleText(page);
    if (!/Почему записи считаются дублями/.test(dup)) fail("нет понятного объяснения «Почему записи считаются дублями»");
    if (!/(совпадает|похоже на|различается)/.test(dup)) fail("объяснение дубля не на естественном языке (нет «совпадает/похоже на/различается»)");
    if (!/Если объединить/.test(dup)) fail("нет предполагаемого результата объединения («Если объединить»)");
    if (/taxIdExact|legalNameSimilarity/.test(dup)) fail("на экране дубля виден технический feature id вне «Технических сведений»");
    if (/\/legalName|\/taxId/.test(dup)) fail("на экране дубля виден сырой attribute path вне технического режима");
    if (UUID_RE.test(dup)) fail(`на экране дубля виден UUID вне технических сведений: ${dup.match(UUID_RE)?.[0]}`);
    await assertNoRootOverflow(page, "сравнение дублей");
    check("сравнение дублей на естественном языке + результат объединения (без feature id/пути/UUID)", true, "«Почему дубли» + «Если объединить»");

    // 10. Create a change request via the ordinary human form (no JSON Patch in the primary UI).
    await searchAndOpen(page, "Вектор", vektor.name);
    await page.getByRole("button", { name: "Создать заявку", exact: true }).click();
    const cr = page.locator(".dp-panel").filter({ hasText: "Новая заявка на изменение" });
    // Field-control check: «Что меняем» must be a <select> (business attribute names, not a free path),
    // «Текущее значение» read-only, «Новое значение» a schema-driven control (input/select, not JSON).
    const changeField = cr.getByRole("combobox").first();
    if ((await changeField.count()) === 0) fail("поле «Что меняем» не выпадающий список (нет выбора атрибута из модели)");
    const currentField = cr.getByLabel("Текущее значение");
    if ((await currentField.getAttribute("readonly")) === null) fail("поле «Текущее значение» не read-only");
    const newValueControl = cr.getByLabel(/^Новое значение для/).first();
    const newValueTag = await newValueControl.evaluate((el) => el.tagName.toLowerCase());
    if (!["input", "select", "textarea"].includes(newValueTag)) fail(`поле «Новое значение» не редактор значения (тег ${newValueTag})`);
    check("field-control формы заявки: атрибут=select, текущее=read-only, новое=редактор значения", true, `новое значение = <${newValueTag}>`);
    await changeField.selectOption("legalAddress");
    await cr.getByText("Составное значение меняется атомарно", { exact: false }).waitFor({ state: "visible", timeout: 10000 });
    if (await cr.getByLabel(/^Новое значение для/).count()) fail("для составного атрибута показан raw JSON-редактор без вложенной схемы");
    check("structured-значение остаётся безопасно атомарным без неподдержанной вложенной схемы", true, "legalAddress → честное объяснение ограничения");
    await changeField.selectOption("legalName");
    const legalNameValueControl = cr.getByLabel(/^Новое значение для/).first();
    await legalNameValueControl.waitFor({ state: "visible", timeout: 10000 });
    // Unique reason so the created request is unambiguously identifiable in the persistent «Активные
    // заявки» list (the success toast is transient — it is dropped when onCreated reloads the card — so
    // we assert the durable list row instead of racing the toast).
    const crReason = `приёмка UI ${vektor.extId}`;
    await legalNameValueControl.fill(`${vektor.name} (проверено)`);
    await cr.locator("textarea").fill(crReason);
    // The primary form must NOT expose JSON Patch fields (op/path); the JSON is only in a closed block.
    const crSurface = await cr.evaluate((el) => {
      const technicalDetails = el.querySelector("details.dp-tech");
      const primary = el.cloneNode(true);
      primary.querySelectorAll("details").forEach((details) => details.remove());
      return {
        technicalDetailsCount: el.querySelectorAll("details.dp-tech").length,
        technicalDetailsOpen: technicalDetails?.open ?? false,
        primaryText: primary.textContent ?? "",
      };
    });
    if (crSurface.technicalDetailsCount !== 1) fail("в форме заявки отсутствует единственный закрытый блок технического режима");
    if (crSurface.technicalDetailsOpen) fail("технический режим JSON Patch открыт в основной форме заявки");
    if (/\b(?:op|path)\b|JSON Patch/i.test(crSurface.primaryText)) fail("форма заявки показывает JSON Patch вне закрытого технического режима");
    const submitCr = cr.getByRole("button", { name: "Создать заявку", exact: true });
    await submitCr.waitFor({ state: "visible", timeout: 10000 });
    for (let i = 0; i < 50 && (await submitCr.isDisabled()); i++) await sleep(100);
    if (await submitCr.isDisabled()) fail("кнопка «Создать заявку» осталась недоступной (новое значение/причина не приняты)");
    await submitCr.click();
    const createdCrLink = page.getByText(crReason, { exact: false }).first();
    await createdCrLink.waitFor({ timeout: 25000 });
    await createdCrLink.click();
    await page.waitForURL(/#\/change-requests\/[0-9a-f-]+$/u, { timeout: 10000 });
    await page.getByRole("heading", { name: "Изменения", exact: true }).waitFor({ timeout: 15000 });
    await page.getByRole("columnheader", { name: "Атрибут", exact: true }).waitFor({ timeout: 10000 });
    await page.getByText("Юридическое наименование", { exact: true }).waitFor({ state: "visible", timeout: 10000 });
    const crDetailSurface = await page.locator("body").evaluate((el) => {
      const technicalDetails = [...el.querySelectorAll("details.dp-tech")];
      const primary = el.cloneNode(true);
      primary.querySelectorAll("details").forEach((details) => details.remove());
      return {
        technicalDetailsCount: technicalDetails.length,
        allTechnicalDetailsClosed: technicalDetails.every((details) => !details.open),
        primaryText: primary.textContent ?? "",
      };
    });
    if (crDetailSurface.technicalDetailsCount === 0) fail("в детали заявки отсутствуют технические сведения для проверки closed state");
    if (!crDetailSurface.allTechnicalDetailsClosed) fail("технические сведения заявки раскрыты в основном UI");
    if (/\/legalName|\/taxId|Путь/u.test(crDetailSurface.primaryText)) fail("в основной детали заявки виден сырой attribute path или «Путь»");
    if (/\{\s*"|JSON Patch|op\s*[:=]|path\s*[:=]/i.test(crDetailSurface.primaryText)) fail("в основной детали заявки виден raw JSON/JSON Patch");
    if (UUID_RE.test(crDetailSurface.primaryText)) fail(`в основной детали заявки виден UUID: ${crDetailSurface.primaryText.match(UUID_RE)?.[0]}`);
    await assertNoRootOverflow(page, "деталь созданной заявки на изменение");
    await page.getByRole("button", { name: "К списку", exact: true }).click();
    await page.waitForURL(/#\/change-requests$/u, { timeout: 10000 });
    await assertNoRootOverflow(page, "созданная заявка на изменение");
    check("создание заявки и человекочитаемая деталь без raw JSON Pointer/UUID", true, "active request -> деталь -> закрытые технические сведения");

    // ---- P3-I1-R2 negative probes: restricted routes + entity-scoped duplicate context --------------
    const setHash = async (h) => {
      await page.evaluate((x) => { window.location.hash = x; }, h);
      await page.waitForLoadState("networkidle");
    };
    const waitHash = async (expected, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if ((await page.evaluate(() => window.location.hash)) === expected) return;
        await sleep(150);
      }
      const actual = await page.evaluate(() => window.location.hash);
      fail(`ожидался redirect на ${expected}, но hash=${actual}`);
    };

    // R2-1..3. Direct #/ingestion MUST NOT open the technical form; steward is redirected to Обзор.
    await setHash("#/ingestion");
    await waitHash("#/overview");
    const afterIngestion = await visibleText(page);
    if (/Загрузить запись|Массовая загрузка|Технический JSON|ID партии|Система-источник|Внешний ID/.test(afterIngestion))
      fail("прямой #/ingestion открыл техническую форму загрузки");
    check("прямой #/ingestion недоступен стюарду (redirect на Обзор, без технической формы)", true, "redirect -> #/overview");

    // R2-4..5. Direct #/publications MUST NOT show the dead-end placeholder; redirect to Обзор.
    await setHash("#/publications");
    await page.waitForFunction(() => window.location.hash.startsWith("#/overview?notice="), undefined, { timeout: 10000 });
    const afterPublications = await visibleText(page);
    if (/Раздел в разработке/.test(afterPublications)) fail("прямой #/publications показал тупик «Раздел в разработке»");
    if (!/отдельной human identity с ролью управления доставкой/.test(afterPublications)) fail("redirect публикаций не объяснил, какая identity нужна для доступа");
    check("прямой #/publications объясняет delivery-admin redirect и возвращает на Обзор", true, "redirect -> #/overview?notice=…");

    // R2-6..8,12. Open a record's Дубли tab -> scoped queue with a visible filter chip naming the record; no UUID.
    await searchAndOpen(page, "Вектор", vektor.name);
    await page.getByRole("button", { name: "Дубли", exact: true }).click();
    await page.getByRole("button", { name: "Показать дубли этой записи", exact: true }).click();
    await page.waitForURL(/entityId=/u, { timeout: 10000 });
    await page.getByText("Показаны дубли записи", { exact: false }).first().waitFor({ timeout: 10000 });
    await page.locator("table tbody tr").first().waitFor({ timeout: 15000 })
      .catch(() => fail("очередь дублей выбранной записи пуста — контекст сущности не применился"));
    const scopedText = await visibleText(page);
    if (!/ООО Вектор/.test(scopedText)) fail("в фильтре не показано имя выбранного поставщика");
    if (UUID_RE.test(scopedText)) fail(`в scoped-очереди виден UUID: ${scopedText.match(UUID_RE)?.[0]}`);
    check("очередь дублей в контексте выбранного поставщика (видимый фильтр, без UUID)", true, "chip «Показаны дубли записи»");

    // R2-11. Refresh preserves the entity context via the URL.
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText("Показаны дубли записи", { exact: false }).first().waitFor({ timeout: 10000 });
    check("refresh сохраняет контекст сущности (URL несёт entityId)", true, "chip остался после перезагрузки");

    // R2-10. Reset -> full queue (chip gone, cases present).
    await page.getByRole("button", { name: "Показать всю очередь", exact: true }).click();
    await page.waitForURL(/#\/duplicates$/u, { timeout: 10000 });
    await page.locator("table tbody tr").first().waitFor({ timeout: 15000 })
      .catch(() => fail("после сброса фильтра общая очередь пуста"));
    check("сброс фильтра возвращает общую очередь", true, "chip снят, дела видны");

    // R2-9. A DIFFERENT record's scope excludes foreign cases: «Каскад» shares no blocking key with the
    // Вектор pair, so its scoped queue must be empty — proving filtering is by entity, not cosmetic.
    await searchAndOpen(page, "Каскад", kaskad.name);
    await page.getByRole("button", { name: "Дубли", exact: true }).click();
    await page.getByRole("button", { name: "Показать дубли этой записи", exact: true }).click();
    await page.waitForURL(/entityId=/u, { timeout: 10000 });
    await page.getByText("Показаны дубли записи", { exact: false }).first().waitFor({ timeout: 10000 });
    await page.getByText(/Кандидатов в дубликаты нет/, { exact: false }).first().waitFor({ timeout: 10000 });
    if ((await page.locator("table tbody tr").count()) !== 0) fail("scoped-очередь другого поставщика показала чужие дела о дубликатах");
    check("контекст сущности исключает чужие match cases", true, "у «Каскад» дублей нет — фильтр по записи корректен");

    // P2-I5 operator journey: a real mdm:configure realm role exposes the quarantine contour,
    // while the daily ingest identity above is redirected away from it. This is intentionally a
    // separate browser context: Keycloak cookies and the access token must not be shared between
    // the steward and operator identities.
    await setHash("#/pipeline");
    await waitHash("#/overview");
    const restrictedPipeline = await visibleText(page);
    if (/Карантин конвейера|События, ожидающие решения/.test(restrictedPipeline))
      fail("обычный ingest-user получил доступ к операторскому карантину");
    check("роль mdm:configure ограничивает карантин (ingest-user перенаправлен)", true, "redirect -> #/overview");

    const operatorContext = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const operatorPage = await operatorContext.newPage();
    operatorPage.on("console", (m) => { if (m.type() === "error") consoleErrors.push(`operator: ${m.text()}`); });
    operatorPage.on("pageerror", (e) => pageErrors.push(`operator: ${e.message}`));
    operatorPage.on("requestfailed", (r) => {
      const u = r.url();
      if (u.startsWith(APP)) requestFailures.push(`operator: ${r.method()} ${u} ${r.failure()?.errorText ?? ""}`);
    });
    operatorPage.on("response", (r) => {
      const u = r.url();
      if (u.startsWith(APP) && r.status() >= 400) badResponses.push(`operator: ${r.status()} ${r.request().method()} ${u}`);
    });
    try {
      await operatorPage.goto(APP, { waitUntil: "networkidle" });
      await operatorPage.getByRole("button", { name: "Войти" }).click();
      await operatorPage.waitForSelector("#username", { timeout: 20000 });
      if (!(await fillKeycloakFormIfPresent(operatorPage, "integration-user", env["INTEGRATION_USER_PASSWORD"])))
        fail("операторский Keycloak login form did not appear");
      await operatorPage.getByRole("link", { name: "Операции", exact: true }).waitFor({ timeout: 15000 });
      await operatorPage.getByRole("link", { name: "Операции", exact: true }).click();
      await operatorPage.waitForURL(/#\/pipeline$/u, { timeout: 10000 });
      await operatorPage.getByRole("heading", { name: "Карантин конвейера", exact: true }).waitFor({ timeout: 15000 });
      const operatorOverflow = await operatorPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      if (operatorOverflow) fail("операторский экран имеет горизонтальный overflow на 1366×768");
      const pipeline = await visibleText(operatorPage);
      if (!/Исправьте причину/.test(pipeline)) fail("на операторской странице нет объяснения workflow redrive");
      if (UUID_RE.test(pipeline)) fail(`в операторском списке виден UUID вне технических сведений: ${pipeline.match(UUID_RE)?.[0]}`);
      await Promise.race([
        operatorPage.locator("table tbody tr").first().waitFor({ state: "visible", timeout: 15000 }),
        operatorPage.getByText("Карантин пуст", { exact: true }).waitFor({ state: "visible", timeout: 15000 }),
      ]).catch(() => fail("операторская страница не показала ни строки карантина, ни явное состояние «Карантин пуст» за 15 секунд"));
      const rowCount = await operatorPage.locator("table tbody tr").count();
      if (rowCount === 0) {
        fail("critical quarantine checks require a seeded or pre-existing quarantine fixture; карантин пуст");
      }
      if (!(await operatorPage.getByRole("columnheader", { name: "Возвраты", exact: true }).count()))
        fail("в таблице карантина не показан счётчик повторных возвратов");
      const firstRow = operatorPage.locator("table tbody tr").first();
      const rowText = await firstRow.innerText();
      if (!/Объект|Исходная запись|Бизнес-объект недоступен/u.test(rowText))
        fail("в карантине нет человекочитаемой ссылки на бизнес-объект или безопасного fallback");
      if (!/Проверьте|Сначала восстановите|Тип отказа не распознан|Обработчик стабильно/.test(rowText))
        fail("в карантине нет понятной диагностической подсказки для оператора");
      const redriveButton = firstRow.getByRole("button", { name: /Исправлено — вернуть|Выбрано/ });
      await redriveButton.waitFor({ timeout: 10000 });
      await redriveButton.click();
      const redriveHeading = operatorPage.getByRole("heading", { name: /^Возврат:/u });
      await redriveHeading.waitFor({ timeout: 10000 });
      await operatorPage.getByRole("textbox", { name: /Что исправлено/u }).waitFor({ timeout: 10000 });
      const focusedHeading = await operatorPage.evaluate(() => {
        const active = document.activeElement;
        return active?.tagName === "H2" && (active.textContent ?? "").startsWith("Возврат:");
      });
      if (!focusedHeading) fail("после выбора redrive фокус не переведён на заголовок формы");
      await operatorPage.getByRole("button", { name: "Отмена", exact: true }).click();
      await redriveHeading.waitFor({ state: "detached", timeout: 10000 });
      if (!(await redriveButton.evaluate((button) => document.activeElement === button)))
        fail("после отмены redrive фокус не возвращён на исходную кнопку «Исправлено — вернуть»");

      // Pagination is non-destructive, but is asserted only when this real quarantine inventory has
      // enough entries to expose the route's cursor control. The bootstrap above never fabricates rows.
      const showMore = operatorPage.getByRole("button", { name: "Показать ещё", exact: true });
      if (await showMore.count()) {
        await showMore.click();
        await operatorPage.waitForFunction((previousRowCount) => document.querySelectorAll("table tbody tr").length > previousRowCount, rowCount, { timeout: 10000 });
        const pagedRowCount = await operatorPage.locator("table tbody tr").count();
        if (pagedRowCount <= rowCount) fail("пагинация карантина не добавила следующую страницу");
        check("пагинация карантина загружает следующую страницу", true, `${rowCount} -> ${pagedRowCount} строк`);
      }

      // Redrive is an audited, state-changing operator command. This script has only an opaque
      // pre-existing fixture, so replaying it here would neither be safe nor prove idempotency.
      // Idempotency requires a separately owned, controlled quarantine fixture.
      check("операторский browser journey 1366×768: fixture-backed inventory и redrive workflow", true,
        `${rowCount} quarantined row(s)`);
    } finally {
      await operatorContext.close();
    }

    // Repeat the role-gated landing at the wide release viewport. This is a cheap
    // layout smoke on the same real identity and catches page-level overflow or a
    // navigation regression that a single default Playwright viewport would hide.
    const wideOperatorContext = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    const wideOperatorPage = await wideOperatorContext.newPage();
    wideOperatorPage.on("console", (m) => { if (m.type() === "error") consoleErrors.push(`operator-wide: ${m.text()}`); });
    wideOperatorPage.on("pageerror", (e) => pageErrors.push(`operator-wide: ${e.message}`));
    wideOperatorPage.on("requestfailed", (r) => {
      const u = r.url();
      if (u.startsWith(APP)) requestFailures.push(`operator-wide: ${r.method()} ${u} ${r.failure()?.errorText ?? ""}`);
    });
    wideOperatorPage.on("response", (r) => {
      const u = r.url();
      if (u.startsWith(APP) && r.status() >= 400) badResponses.push(`operator-wide: ${r.status()} ${r.request().method()} ${u}`);
    });
    try {
      await wideOperatorPage.goto(APP, { waitUntil: "networkidle" });
      await wideOperatorPage.getByRole("button", { name: "Войти" }).click();
      await wideOperatorPage.waitForSelector("#username", { timeout: 20000 });
      if (!(await fillKeycloakFormIfPresent(wideOperatorPage, "integration-user", env["INTEGRATION_USER_PASSWORD"])))
        fail("wide operator Keycloak login form did not appear");
      await wideOperatorPage.getByRole("link", { name: "Операции", exact: true }).click();
      await wideOperatorPage.waitForURL(/#\/pipeline$/u, { timeout: 10000 });
      await wideOperatorPage.getByRole("heading", { name: "Карантин конвейера", exact: true }).waitFor({ timeout: 15000 });
      const wideOverflow = await wideOperatorPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      if (wideOverflow) fail("операторский экран имеет горизонтальный overflow на 1920×1080");
      const wideText = await visibleText(wideOperatorPage);
      if (UUID_RE.test(wideText)) fail(`на широком операторском экране виден UUID: ${wideText.match(UUID_RE)?.[0]}`);
      check("операторский экран 1920×1080 без page overflow", true, "role-gated route и заголовок доступны");
    } finally {
      await wideOperatorContext.close();
    }

    // 11. Clean session: no console/page errors, failed requests or unexpected 4xx/5xx.
    if (consoleErrors.length) fail(`console errors: ${consoleErrors.slice(0, 3).join(" | ")}`);
    if (pageErrors.length) fail(`page errors: ${pageErrors.slice(0, 3).join(" | ")}`);
    if (requestFailures.length) fail(`failed requests: ${requestFailures.slice(0, 3).join(" | ")}`);
    if (badResponses.length) fail(`unexpected 4xx/5xx: ${badResponses.slice(0, 5).join(" | ")}`);
    check("без console errors / pageerror / requestfailed / неожиданных 4xx-5xx", true, "чистая сессия");

    // 12. TRUE logout: after «Выйти» a fresh login MUST show the Keycloak form again (no silent SSO).
    await page.getByRole("button", { name: "Выйти", exact: true }).click();
    await page.getByRole("button", { name: "Войти" }).waitFor({ timeout: 15000 });
    await page.getByRole("button", { name: "Войти" }).click();
    const reauth = await page.waitForSelector("#username", { timeout: 15000 }).catch(() => null);
    if (reauth === null) fail("после logout повторный вход НЕ потребовал ввода (бесшумный SSO-возврат) — logout не завершил Keycloak-сессию");
    check("logout действительно завершает сессию (повторный вход требует форму)", true, "Keycloak SSO-сессия завершена");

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
    try {
      await page.screenshot({ path: join(tmpdir(), `datapulse-ui-acceptance-failure-${Date.now()}.png`) });
    } catch { /* best effort */ }
    await browser.close();
    process.exit(1);
  }
}

run();
