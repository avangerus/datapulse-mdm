// P2-I5 (macro outcome D, second half) — the TECHNICAL browser envelope of the stewardship
// workplace on the scaled multi-domain corpus.
//
// Explicitly NOT a usability verdict. This run answers only mechanical questions: how long the
// first paint takes, how much the catalogue fetch costs, how many times each screen repeats it,
// how large the DOM becomes, whether switching domain/type stays responsive, whether list paging
// and search are served by the server, and whether the selected context survives a reload.
// Whether a 72-model catalogue in a native combobox is USABLE is UAT-1's question with Norman, and
// nothing here may be read as answering it.
//
// One product-visible technical fact this run is designed to expose rather than assume: the
// catalogue request is issued without paging parameters, so a corpus larger than the server's
// default page silently loses the tail.
//
// Usage: node tools/nfr-browser-envelope.mjs
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { BROWSER_BUDGETS, WEB_PORT } from "./nfr/profile.mjs";
import { api, loadEnv, passwordToken, psqlValue } from "./nfr/stack.mjs";
import { writeEvidence } from "./nfr/measure.mjs";

const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");

const APP = `http://localhost:${WEB_PORT}`;
const env = loadEnv();
const checks = [];
const measurements = {};
const findings = [];

// `blocking: false` marks a measurement whose SUBJECT is already owned by UAT-1 (how a large
// catalogue should be navigated, and what context a workplace should remember). It is measured,
// printed and carried into the report — it just does not decide this iteration's verdict, because
// deciding it here would be exactly the information-architecture call this iteration must not make.
function check(name, passed, detail, { blocking = true } = {}) {
  checks.push({ name, passed, detail, blocking });
  const label = passed ? "[OK]  " : blocking ? "[FAIL]" : "[UAT-1]";
  process.stdout.write(`  ${label} ${name} — ${detail}\n`);
}
function technicalFinding(severity, detail, extra = {}) { findings.push({ severity, area: "browser", detail, ...extra }); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function domNodes(page) { return page.evaluate(() => document.getElementsByTagName("*").length); }

async function login(page) {
  const startedAt = Date.now();
  await page.goto(APP, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Войти" }).click();
  await page.waitForSelector("#username", { timeout: 30000 });
  await page.locator("#username").fill("ingest-user");
  await page.locator("#password").fill(env.INGEST_USER_PASSWORD);
  await page.locator("#kc-login, input[type=submit]").first().click();
  await page.waitForURL(new RegExp(`localhost:${WEB_PORT}`), { timeout: 30000 });
  await page.waitForLoadState("networkidle");
  await page.locator(".dp-user-name").waitFor({ timeout: 30000 });
  return Date.now() - startedAt;
}

async function main() {
  const publishedModels = Number(psqlValue("SELECT count(DISTINCT model_id) FROM mdm_control.model_version WHERE status='published'", { env }));
  const masters = Number(psqlValue("SELECT count(*) FROM mdm_data.master_entity", { env }));
  process.stdout.write(`[browser] корпус: ${publishedModels} опубликованных моделей, ${masters} мастер-записей\n`);
  if (publishedModels < 50) throw new Error("корпус меньше серверной страницы моделей — измерять нечего");

  // No browser-level redirection any more: the UI now takes its identity-provider URL from a
  // build-time setting, and this stack builds with its own. An unmodified browser reaching the
  // stack's own IdP is what makes the measurement a measurement of the product rather than of a
  // patched environment.
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const requests = [];
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text().slice(0, 200)); });
  page.on("pageerror", (error) => consoleErrors.push(`pageerror: ${String(error).slice(0, 200)}`));
  // Response SIZE is taken from the header rather than by reading the body: awaiting body() inside
  // the response event holds each response open, and on this page that was enough to stall the
  // "load more" round trip past its timeout — an instrument changing what it measures.
  page.on("response", (response) => {
    const url = response.url();
    if (!url.includes("/api/v1/")) return;
    const declared = Number(response.headers()["content-length"] ?? NaN);
    requests.push({
      url: url.replace(APP, ""),
      status: response.status(),
      size: Number.isFinite(declared) ? declared : null,
      at: Date.now(),
    });
  });

  try {
    const loginMs = await login(page);
    measurements.loginAndFirstPaintMs = loginMs;
    check("initial-load", loginMs <= BROWSER_BUDGETS.initialLoadMs, `${loginMs}ms при бюджете ${BROWSER_BUDGETS.initialLoadMs}ms`);
    if (loginMs > BROWSER_BUDGETS.initialLoadMs) technicalFinding("medium", `первичная загрузка ${loginMs}ms превышает технический бюджет`);

    // ---- catalogue cost ----------------------------------------------------------------------
    // Measured on a FRESH navigation to the screen: counting from the moment of the click would
    // miss the fetches the shell already issued while the page was loading, and would report a
    // flattering zero.
    await page.getByRole("link", { name: "Мастер-данные", exact: true }).click();
    await page.waitForLoadState("networkidle");
    await page.locator(".dp-filters select").first().waitFor({ state: "visible", timeout: 30000 });
    // A FULL RELOAD of the master-data screen is the honest way to count what one screen costs:
    // client-side navigation can reuse an already-mounted component, and counting from a click
    // would report a flattering zero for a screen that does fetch the whole catalogue on load.
    const beforeMasterData = requests.length;
    const navStart = Date.now();
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".dp-filters select").first().waitFor({ state: "visible", timeout: 30000 });
    const masterDataMs = Date.now() - navStart;
    const screenRequests = requests.slice(beforeMasterData);
    const catalogueRequests = screenRequests.filter((r) => /\/models(\?|$)/.test(r.url));
    // Responses are chunked, so content-length is usually absent. The catalogue payload size is
    // measured OUT OF BAND with an API token — issuing an extra request from inside the page would
    // show up in the very request/console counters this run is asserting on.
    const catalogueToken = await passwordToken("ingest-user", "INGEST_USER_PASSWORD", env);
    const catalogueProbe = await api("GET", "/models", catalogueToken);
    const catalogueBytes = catalogueProbe.text.length;

    measurements.masterDataScreenMs = masterDataMs;
    measurements.catalogueRequestsPerScreen = catalogueRequests.length;
    measurements.catalogueResponseBytes = catalogueBytes;
    check("catalogue-request-count", catalogueRequests.length <= BROWSER_BUDGETS.maxCatalogueRequestsPerScreen,
      `${catalogueRequests.length} запросов каталога на экран при бюджете ${BROWSER_BUDGETS.maxCatalogueRequestsPerScreen}`);
    check("catalogue-response-size", catalogueBytes <= BROWSER_BUDGETS.maxCatalogueResponseBytes,
      `${catalogueBytes} байт при бюджете ${BROWSER_BUDGETS.maxCatalogueResponseBytes}`);
    check("master-data-screen", masterDataMs <= BROWSER_BUDGETS.listPageMs, `${masterDataMs}ms при бюджете ${BROWSER_BUDGETS.listPageMs}ms`);

    // ---- what the selector actually contains --------------------------------------------------
    const selector = await page.evaluate(() => {
      const select = document.querySelector(".dp-filters select");
      if (!select) return null;
      return {
        options: select.querySelectorAll("option").length,
        groups: select.querySelectorAll("optgroup").length,
        hasSearchInput: Boolean(document.querySelector(".dp-filters input[type=search]")),
      };
    });
    measurements.selector = selector;
    measurements.publishedModels = publishedModels;
    const pagedParam = catalogueRequests.some((r) => /pageSize=|pageToken=/.test(r.url));
    check("catalogue-requested-with-paging", pagedParam,
      pagedParam ? "каталог запрашивается с параметрами страницы" : "каталог запрашивается БЕЗ параметров страницы");
    const shown = selector?.options ?? 0;
    check("catalogue-complete-in-ui", shown >= publishedModels,
      `в селекторе ${shown} вариантов при ${publishedModels} опубликованных моделях, доменных групп ${selector?.groups ?? 0}`);
    // PAGE_LIMIT in the loader bounds the walk; a catalogue that hits it is truncated again, just
    // later. The measurement therefore compares what the UI shows against what the tenant HAS.
    if (shown < publishedModels) {
      technicalFinding("high",
        `селектор показывает ${shown} из ${publishedModels} опубликованных моделей: каталог запрашивается одной страницей без пагинации, хвост каталога недоступен ни в одном селекторе`,
        { shown, publishedModels, requestUrls: catalogueRequests.map((r) => r.url) });
    }

    const domAfterCatalogue = await domNodes(page);
    measurements.domNodesAfterCatalogue = domAfterCatalogue;
    check("dom-after-catalogue", domAfterCatalogue <= BROWSER_BUDGETS.maxDomNodes, `${domAfterCatalogue} узлов при бюджете ${BROWSER_BUDGETS.maxDomNodes}`);

    // ---- presentation must hold for a type OUTSIDE the first catalogue page -------------------
    // The selector being complete says nothing about the screen: a second catalogue reader used to
    // fetch only the first page, so a type beyond it rendered with raw codes and English attribute
    // names while the selector beside it showed the type correctly.
    // The type is chosen deterministically: it sits BEYOND the server's first catalogue page (the
    // region that used to be invisible to the presentation reader) and has the most records there,
    // so the assertion is about a screen a steward would really open.
    const tailType = psqlValue(
      `WITH published AS (SELECT DISTINCT model_id, definition->>'entityType' AS entity_type
                            FROM mdm_control.model_version WHERE status='published')
       SELECT p.entity_type FROM (SELECT model_id, entity_type, row_number() OVER (ORDER BY model_id) rn FROM published) p
         JOIN mdm_data.master_entity m ON m.entity_type = p.entity_type
        WHERE p.rn > 50 GROUP BY p.entity_type ORDER BY count(m.id) DESC LIMIT 1`,
      { env },
    );
    if (tailType) {
      await page.locator(".dp-filters select").first().selectOption(tailType).catch(() => {});
      await page.waitForLoadState("networkidle");
      await page.locator("table tbody tr").first().waitFor({ timeout: 30000 }).catch(() => {});
      const heading = await page.locator("h1").first().innerText().catch(() => "");
      const columns = await page.locator("table thead th").allInnerTexts().catch(() => []);
      measurements.tailTypePresentation = { entityType: tailType, heading, columns };
      check("presentation-holds-beyond-first-catalogue-page",
        heading.trim() !== "" && heading.trim() !== tailType && columns.length > 4,
        `тип «${tailType}»: заголовок «${heading.trim()}», колонок ${columns.length}`);
    } else {
      check("presentation-holds-beyond-first-catalogue-page", false, "не удалось выбрать тип за пределами первой страницы каталога");
    }

    // ---- switching domain / entity type ------------------------------------------------------
    const options = await page.evaluate(() => Array.from(document.querySelectorAll(".dp-filters select option")).map((o) => o.value).filter(Boolean));
    const switchSamples = [];
    for (const value of options.slice(0, 6)) {
      const t0 = Date.now();
      await page.locator(".dp-filters select").first().selectOption(value).catch(() => {});
      await page.waitForLoadState("networkidle");
      switchSamples.push({ value, ms: Date.now() - t0 });
    }
    const worstSwitch = Math.max(...switchSamples.map((s) => s.ms));
    measurements.typeSwitch = { samples: switchSamples, worstMs: worstSwitch };
    check("type-switch", worstSwitch <= BROWSER_BUDGETS.typeSwitchMs, `худшее переключение ${worstSwitch}ms при бюджете ${BROWSER_BUDGETS.typeSwitchMs}ms`);

    // ---- server-side list, search and paging on the largest type -----------------------------
    const largestType = psqlValue("SELECT entity_type FROM mdm_data.master_entity GROUP BY 1 ORDER BY count(*) DESC LIMIT 1", { env });
    const largeCount = Number(psqlValue(`SELECT count(*) FROM mdm_data.master_entity WHERE entity_type='${largestType}'`, { env }));
    const beforeList = requests.length;
    const listStart = Date.now();
    await page.locator(".dp-filters select").first().selectOption(largestType).catch(() => {});
    await page.waitForLoadState("networkidle");
    await page.locator("table tbody tr").first().waitFor({ timeout: 30000 });
    const listMs = Date.now() - listStart;
    const listRequests = requests.slice(beforeList).filter((r) => r.url.includes(`/entities/${largestType}`));
    const serverPaged = listRequests.some((r) => /pageSize=/.test(r.url));
    const rowsRendered = await page.locator("table tbody tr").count();
    measurements.largeList = { entityType: largestType, masters: largeCount, ms: listMs, rowsRendered, serverPaged, requests: listRequests.map((r) => r.url) };
    check("large-list-load", listMs <= BROWSER_BUDGETS.listPageMs, `${largestType} (${largeCount} записей) отрисован за ${listMs}ms`);
    check("list-is-server-paged", serverPaged && rowsRendered < largeCount, `отрисовано ${rowsRendered} строк из ${largeCount}, серверная страница=${serverPaged}`);

    // ---- accumulation: does paging grow the DOM without bound? --------------------------------
    // Measured on the UNFILTERED list and BEFORE any search, so "the DOM did not grow" can only
    // mean the page really does not accumulate — not that there was nothing left to load. The page
    // is reloaded first: the preceding switching loop leaves the list component holding a page
    // token from an earlier type, and measuring paging from that state measures the harness's own
    // sequence rather than the product's.
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".dp-filters select").first().waitFor({ state: "visible", timeout: 30000 });
    await page.locator(".dp-filters select").first().selectOption(largestType).catch(() => {});
    await page.waitForLoadState("networkidle");
    await page.locator("table tbody tr").nth(10).waitFor({ timeout: 30000 });
    const domBeforePaging = await domNodes(page);
    const rowsBeforePaging = await page.locator("table tbody tr").count();
    let pagesLoaded = 0;
    for (let i = 0; i < 5; i += 1) {
      const more = page.getByRole("button", { name: /Показать ещё/ });
      if (!(await more.count())) break;
      const rowsNow = await page.locator("table tbody tr").count();
      await more.first().click();
      // Poll for growth instead of waiting on a predicate: the table briefly renders a loading
      // state with no rows, and a strict waiter that fires during it records an empty table.
      for (let tick = 0; tick < 20; tick += 1) {
        await sleep(1000);
        if ((await page.locator("table tbody tr").count()) > rowsNow) break;
      }
      pagesLoaded += 1;
    }
    const domAfterPaging = await domNodes(page);
    const rowsAfterPaging = await page.locator("table tbody tr").count();
    // Growing row COUNT is not the same as growing CONTENT: an independent review found each press
    // re-appending the previous page, so by the fourth press 44% of the visible rows were repeats
    // of rows already on screen — invisible to a check that only counts rows.
    const rowIdentity = await page.evaluate(() =>
      Array.from(document.querySelectorAll("table tbody tr")).map((row) => row.textContent?.trim() ?? ""));
    const uniqueRows = new Set(rowIdentity).size;
    measurements.paging = { ...measurements.paging, rowsRendered: rowIdentity.length, uniqueRows };
    check("paging-has-no-duplicate-rows", uniqueRows === rowIdentity.length,
      `${rowIdentity.length} строк, из них уникальных ${uniqueRows}`);
    measurements.paging = { pagesLoaded, domBeforePaging, domAfterPaging, rowsBeforePaging, rowsAfterPaging };
    check("paging-actually-exercised", pagesLoaded > 0 && rowsAfterPaging > rowsBeforePaging,
      `догрузок ${pagesLoaded}, строк ${rowsBeforePaging} -> ${rowsAfterPaging}`);
    check("dom-after-paging", domAfterPaging <= BROWSER_BUDGETS.maxDomNodes,
      `${domAfterPaging} узлов после ${pagesLoaded} догрузок при бюджете ${BROWSER_BUDGETS.maxDomNodes}`);
    if (pagesLoaded > 0 && domAfterPaging > domBeforePaging * 1.5) {
      technicalFinding("medium", `догрузка страниц накапливает DOM: ${domBeforePaging} -> ${domAfterPaging} узлов за ${pagesLoaded} нажатий (виртуализации нет)`);
    }

    // ---- server-side search on the largest type ----------------------------------------------
    const searchStart = Date.now();
    await page.locator(".dp-panel input").first().fill("000123");
    await page.getByRole("button", { name: "Найти", exact: true }).click();
    await page.waitForLoadState("networkidle");
    const searchMs = Date.now() - searchStart;
    measurements.searchMs = searchMs;
    check("server-side-search", searchMs <= BROWSER_BUDGETS.listPageMs, `поиск по крупнейшему типу за ${searchMs}ms`);

    // ---- does the chosen context survive a reload? --------------------------------------------
    const urlBeforeReload = page.url();
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".dp-filters select").first().waitFor({ state: "visible", timeout: 30000 });
    const selectedAfterReload = await page.evaluate(() => document.querySelector(".dp-filters select")?.value ?? null);
    const contextPreserved = selectedAfterReload === largestType;
    measurements.contextAfterReload = { urlBeforeReload, expected: largestType, actual: selectedAfterReload, preserved: contextPreserved };
    check("context-survives-reload", contextPreserved,
      `после перезагрузки выбран «${selectedAfterReload}», ожидался «${largestType}» — где хранить рабочий контекст, решает UAT-1`,
      { blocking: false });
    if (!contextPreserved) {
      technicalFinding("medium", `выбранный тип не переживает перезагрузку (в URL/хранилище он не сохраняется): было «${largestType}», стало «${selectedAfterReload}»`);
    }

    // ---- no runaway repeats over the whole session --------------------------------------------
    const totalCatalogue = requests.filter((r) => /\/models(\?|$)/.test(r.url)).length;
    measurements.totalCatalogueRequests = totalCatalogue;
    measurements.totalApiRequests = requests.length;
    check("no-console-errors", consoleErrors.length === 0, consoleErrors.length ? consoleErrors.slice(0, 3).join(" | ") : "консоль чиста");
    const failedRequests = requests.filter((r) => r.status >= 400);
    check("no-failed-api-requests", failedRequests.length === 0,
      failedRequests.length ? failedRequests.slice(0, 3).map((r) => `${r.status} ${r.url}`).join(" | ") : "нет ответов 4xx/5xx");
  } finally {
    await browser.close();
  }

  // A high-severity finding blocks here too. Letting one ride along with a green verdict is exactly
  // the "silently carried Critical/High" the iteration's frozen decisions forbid; the only findings
  // that may be carried are the ones whose SUBJECT belongs to UAT-1, and those are marked as
  // non-blocking CHECKS, not as high findings.
  const blockingFindings = findings.filter((f) => f.severity === "critical" || f.severity === "high");
  const passed = checks.filter((c) => c.blocking).every((c) => c.passed) && blockingFindings.length === 0;
  const evidence = {
    // The technical envelope is reported separately from the verdict on purpose: a missed technical
    // budget is a measurement handed to UAT-1, not a claim that the interface is or is not usable.
    verdict: passed ? "PASS" : "FAIL",
    scope: "technical envelope only; usability of the domain/type selector is UAT-1 with Norman",
    corpus: { publishedModels, masters },
    measurements, checks, findings,
    carriedToUat1: checks.filter((c) => !c.passed && !c.blocking).map((c) => ({ name: c.name, detail: c.detail })),
  };
  const path = writeEvidence("browser-envelope", evidence);
  process.stdout.write(`\nevidence: ${path}\n`);
  process.stdout.write(`BROWSER ENVELOPE: ${passed ? "PASS" : "FAIL"} — ${checks.filter((c) => c.passed).length}/${checks.length}, технических находок ${findings.length}\n`);
  process.exitCode = passed ? 0 : 1;
}

try {
  await main();
} catch (error) {
  process.stderr.write(`[browser] ERROR: ${error.message}\n${error.stack}\n`);
  process.exitCode = 1;
}
