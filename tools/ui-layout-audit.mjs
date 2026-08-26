// Reproducible frontend layout/health audit for the staging stack. It catches the failure class
// behind the pipeline «Технические сведения» bug (a collapsible inside an auto-layout table cell
// that widened the table and pushed content out of its scroll container) plus the generic signal
// classes: page-level horizontal overflow, console errors, failed API/asset requests and missing
// styling.
//
//   node tools/ui-layout-audit.mjs
//   STAGING_WEB_PORT=18080 STAGING_KEYCLOAK_PORT=18081 node tools/ui-layout-audit.mjs

import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");

const APP_PORT = process.env.STAGING_WEB_PORT || "8080";
const KEYCLOAK_PORT = process.env.STAGING_KEYCLOAK_PORT || "8081";
const APP = `http://localhost:${APP_PORT}`;
const env = parseEnvFile(ENV_FILE);

const ROUTES = ["#/onboarding", "#/policy", "#/overview", "#/entities", "#/duplicates", "#/change-requests", "#/quality", "#/pipeline", "#/references"];
// A collapsible is allowed to add a little width, but a jump like the old 70px one means the
// interaction is distorting the table layout instead of staying inside the existing scroll area.
const MAX_TABLE_GROWTH_PX = 24;
const MAX_SCROLL_GROWTH_PX = 40;
const KEYCLOAK_TOKEN_URL = `http://localhost:${KEYCLOAK_PORT}/realms/datapulse/protocol/openid-connect/token`;
const PROBE_CREATE_KEY = "11111111-2222-3333-4444-555555555551";

const results = [];
function record(name, passed, detail) {
  results.push({ name, passed });
  process.stdout.write(`[ui-audit] ${passed ? "PASS" : "FAIL"}: ${name}${detail ? " -- " + detail : ""}\n`);
}

async function keycloakToken(username, passwordVar) {
  const body = new URLSearchParams({ grant_type: "password", client_id: "datapulse-staging", username, password: env[passwordVar], scope: "openid" });
  const response = await fetch(KEYCLOAK_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const json = await response.json();
  if (!json.access_token) throw new Error(`token request failed for ${username}: ${JSON.stringify(json)}`);
  return json.access_token;
}

async function apiRequest(token, method, path, body, idempotencyKey) {
  const headers = { Authorization: `Bearer ${token}`, "X-Correlation-Id": crypto.randomUUID() };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["Idempotency-Key"] = idempotencyKey ?? crypto.randomUUID();
  }
  const response = await fetch(`http://localhost:${APP_PORT}/api/v1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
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

async function geometry(page) {
  return page.evaluate(() => {
    const scroll = document.querySelector(".dp-table-scroll");
    const table = document.querySelector("table.dp-table");
    return {
      docSW: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
      scrollSW: scroll ? scroll.scrollWidth : -1,
      scrollCW: scroll ? scroll.clientWidth : -1,
      tableW: table ? Math.round(table.getBoundingClientRect().width) : -1,
      styled: document.styleSheets.length > 0,
    };
  });
}

async function main() {
  const consoleErrors = [];
  const badResponses = [];
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", (error) => consoleErrors.push(`pageerror: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() >= 400) badResponses.push(`${response.status()} ${response.request().method()} ${response.url()}`);
  });

  try {
    await login(page, "integration-user", "INTEGRATION_USER_PASSWORD");
    for (const route of ROUTES) {
      await page.goto(APP + route, { waitUntil: "networkidle" });
      await page.waitForTimeout(800);
      const before = await geometry(page);
      if (before.docSW > before.cw + 2) {
        record(route + " page-overflow", false, `doc ${before.docSW} > viewport ${before.cw}`);
        continue;
      }
      if (!before.styled) {
        record(route + " styled", false, "no stylesheets loaded");
        continue;
      }

      const detailsCount = await page.locator("details.dp-tech").count();
      let worstTableGrowth = 0;
      let worstScrollGrowth = 0;
      for (let index = 0; index < detailsCount; index++) {
        const summary = page.locator("details.dp-tech summary").nth(index);
        await summary.click();
        await page.waitForTimeout(300);
        const opened = await geometry(page);
        worstTableGrowth = Math.max(worstTableGrowth, opened.tableW - before.tableW);
        worstScrollGrowth = Math.max(worstScrollGrowth, opened.scrollSW - before.scrollSW);
        await summary.click();
        await page.waitForTimeout(150);
      }
      const pageOk = worstTableGrowth <= MAX_TABLE_GROWTH_PX && worstScrollGrowth <= MAX_SCROLL_GROWTH_PX;
      record(route, pageOk,
        `tech-details=${detailsCount}, tableGrowth=${worstTableGrowth}px, scrollGrowth=${worstScrollGrowth}px, doc=${before.docSW}/${before.cw}`);
    }

    const uniqueConsole = [...new Set(consoleErrors)];
    const uniqueBad = [...new Set(badResponses)];
    record("console-errors", uniqueConsole.length === 0, uniqueConsole.join(" | "));
    record("http-errors", uniqueBad.length === 0, uniqueBad.join(" | "));

    // Permission dead-end regression: «Отправить на согласование» requires mdm:change, which the
    // integration specialist does NOT hold. The button must be hidden for them and shown for a
    // user with mdm:change (ingest-user). A throwaway draft change request keeps the probe stable.
    const execToken = await keycloakToken("executor-user", "EXECUTOR_USER_PASSWORD");
    let drafts = await apiRequest(execToken, "GET", "/change-requests?status=draft");
    if ((drafts.body?.items ?? []).length === 0) {
      const entities = await apiRequest(execToken, "GET", "/entities/supplier?q=%D0%A0%D0%BE%D0%BC%D0%B0%D1%88%D0%BA%D0%B0&pageSize=1");
      const entity = (entities.body?.items ?? [])[0];
      if (entity === undefined) throw new Error("permission probe needs a supplier entity to draft a change request");
      const created = await apiRequest(execToken, "POST", `/entities/${entity.entityId}/change-requests`, {
        baseVersion: entity.version,
        reason: "ui-layout-audit: permission probe",
        changes: [{ op: "replace", path: "/legalName", value: "ООО Ромашка Аудит" }],
      }, PROBE_CREATE_KEY);
      if (created.status !== 202 && created.status !== 200) {
        throw new Error(`permission probe could not create a draft change request: ${created.status} ${JSON.stringify(created.body)}`);
      }
      drafts = await apiRequest(execToken, "GET", "/change-requests?status=draft");
    }
    const probeCrId = (drafts.body?.items ?? []).find((item) => item.reason === "ui-layout-audit: permission probe")?.changeRequestId
      ?? (drafts.body?.items ?? [])[0]?.changeRequestId;
    if (probeCrId === undefined) throw new Error("permission probe could not find a draft change request");

    const detailRoute = `#/change-requests/${probeCrId}`;
    await context.close();
    const integrationContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const integrationPage = await integrationContext.newPage();
    await login(integrationPage, "integration-user", "INTEGRATION_USER_PASSWORD");
    await integrationPage.goto(APP + detailRoute, { waitUntil: "networkidle" });
    await integrationPage.waitForTimeout(600);
    const hiddenForIntegration = (await integrationPage.getByRole("button", { name: "Отправить на согласование" }).count()) === 0;
    record("permission-submit-hidden", hiddenForIntegration, "integration-user without mdm:change sees no submit button");
    await integrationContext.close();

    const ingestContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ingestPage = await ingestContext.newPage();
    await login(ingestPage, "ingest-user", "INGEST_USER_PASSWORD");
    await ingestPage.goto(APP + detailRoute, { waitUntil: "networkidle" });
    await ingestPage.waitForTimeout(600);
    const visibleForIngest = (await ingestPage.getByRole("button", { name: "Отправить на согласование" }).count()) === 1;
    record("permission-submit-visible", visibleForIngest, "ingest-user with mdm:change sees the submit button");
    await ingestContext.close();

    // W3′ capability negative: «Политика домена» requires mdm:model. executor-user has no model
    // capability, so the admin group is hidden and a direct #/policy visit redirects to Обзор.
    const executorPolicyContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const executorPolicyPage = await executorPolicyContext.newPage();
    await login(executorPolicyPage, "executor-user", "EXECUTOR_USER_PASSWORD");
    await executorPolicyPage.goto(APP + "#/policy", { waitUntil: "networkidle" });
    await executorPolicyPage.waitForTimeout(600);
    const policyHeadingHidden = (await executorPolicyPage.getByRole("heading", { name: "Политика домена" }).count()) === 0;
    const policyNavHidden = (await executorPolicyPage.locator('a[href="#/policy"]').count()) === 0;
    record("policy-hidden-without-model", policyHeadingHidden && policyNavHidden,
      "executor-user without mdm:model sees no policy nav and is redirected from #/policy");
    await executorPolicyContext.close();

    const integrationPolicyContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const integrationPolicyPage = await integrationPolicyContext.newPage();
    await login(integrationPolicyPage, "integration-user", "INTEGRATION_USER_PASSWORD");
    await integrationPolicyPage.goto(APP + "#/policy", { waitUntil: "networkidle" });
    await integrationPolicyPage.waitForTimeout(600);
    const policyNavVisible = (await integrationPolicyPage.locator('a[href="#/policy"]').count()) === 1;
    const constructorVisible = (await integrationPolicyPage.getByRole("button", { name: "Создать домен из профиля" }).count()) === 1;
    record("policy-visible-with-model", policyNavVisible && constructorVisible,
      "integration-user with mdm:model sees the policy screen, nav item and constructor button");
    await integrationPolicyContext.close();
  } finally {
    await browser.close();
  }

  const failed = results.filter((entry) => !entry.passed).length;
  process.stdout.write(`\n=== UI LAYOUT AUDIT: ${failed === 0 ? "ALL CHECKS PASS" : `${failed} FAILURES`} ===\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(`UI LAYOUT AUDIT FAILED: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
