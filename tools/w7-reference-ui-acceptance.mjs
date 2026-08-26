// R1.0/W7 — browser acceptance for the References screen: templates hand-off into
// the domain constructor (codelist/classifier), no console/API errors.
//
//   node tools/staging.mjs up
//   STAGING_WEB_PORT=8080 STAGING_KEYCLOAK_PORT=8081 node tools/w7-reference-ui-acceptance.mjs
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ENV_FILE, parseEnvFile } from "./staging.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PLAYWRIGHT_HOME = process.env.PLAYWRIGHT_HOME || join(homedir(), ".datapulse", "ui-acceptance");
const { chromium } = createRequire(join(PLAYWRIGHT_HOME, "package.json"))("playwright");

const APP_PORT = process.env.STAGING_WEB_PORT || "8080";
const KEYCLOAK_PORT = process.env.STAGING_KEYCLOAK_PORT || "8081";
const APP = `http://localhost:${APP_PORT}`;
const env = parseEnvFile(ENV_FILE);

const steps = [];
function step(name, detail) {
  steps.push(`${String(steps.length + 1).padStart(2, "0")}. ${name}: ${detail}`);
  process.stdout.write(`[w7-ui] ${name}: ${detail}\n`);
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

async function main() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const consoleErrors = [];
  const apiErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("response", (response) => {
    if (response.status() >= 400) apiErrors.push(`${response.status()} ${response.url()}`);
  });
  try {
    await login(page, "integration-user", "INTEGRATION_USER_PASSWORD");

    await page.goto(`${APP}#/references`, { waitUntil: "networkidle" });
    await page.getByText("Справочники", { exact: true }).first().waitFor({ timeout: 20000 });
    await page.getByText("Шаблоны справочников").waitFor({ timeout: 20000 });
    step("references-screen", "экран «Справочники» открыт, панель шаблонов видна");

    const templateButton = page.getByRole("button", { name: "В конструктор" }).first();
    await templateButton.waitFor({ timeout: 20000 });
    await templateButton.click();
    await page.waitForURL(/#\/policy/, { timeout: 20000 });
    await page.getByText("Шаблон справочника загружен в конструктор").waitFor({ timeout: 20000 });
    step("template-handoff", "шаблон из «Справочников» загружен в конструктор (#/policy)");

    if (consoleErrors.length > 0) throw new Error(`console errors: ${consoleErrors.join(" | ")}`);
    if (apiErrors.length > 0) throw new Error(`api errors: ${apiErrors.join(" | ")}`);

    process.stdout.write("\n=== W7 REFERENCE UI ACCEPTANCE PROTOCOL ===\n");
    for (const entry of steps) process.stdout.write(`${entry}\n`);
    process.stdout.write("=== W7 REFERENCE UI ACCEPTANCE PASSED ===\n");
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  process.stderr.write(`W7 REFERENCE UI ACCEPTANCE FAILED: ${error.stack ?? error}\n`);
  process.exit(1);
});
