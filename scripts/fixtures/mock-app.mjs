// The whole app in the mock build, for browser tests. The test file imports
// puppeteer-core itself and passes it in: that import is how run-tests.mjs
// tells browser tests from unit tests.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createServer } from "vite";

const CHROME = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

/** Runs `use` with the app open, then fails on any uncaught page error.
 *  SHOT_DIR, when set, receives what `shot(name)` captures. `at` is another
 *  page that starts the app, such as a fixture with servers of its own. */
export async function withMockApp(puppeteer, use, viewport = { width: 1280, height: 820 }, at = "/") {
  const executablePath = CHROME.find((p) => p && existsSync(p));
  assert.ok(executablePath, "Install Chrome/Chromium or set CHROME_PATH");
  const server = await createServer({ mode: "mock", server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null } });
  let browser;
  try {
    await server.listen();
    browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"], defaultViewport: viewport });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}${at}`, { waitUntil: "networkidle0", timeout: 60000 });
    await page.waitForFunction(() => window.__demo?.useConnections.getState().profiles.length > 0);
    const demo = (fn, ...args) => page.evaluate(fn, ...args);
    const shot = async (name) => {
      if (!process.env.SHOT_DIR) return;
      mkdirSync(process.env.SHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.SHOT_DIR, `${name}.png`) });
    };
    /** Click the button in `scope` whose text or title starts with `label`. */
    const clickButton = (scope, label) => page.evaluate((scope, label) => {
      const all = [...document.querySelectorAll(`${scope} button`)];
      const found = all.find((b) => !b.disabled && (b.textContent.trim().startsWith(label) || b.title.startsWith(label) || b.getAttribute("aria-label")?.startsWith(label)));
      if (!found) throw Error(`No enabled button "${label}" in ${scope}: ${all.map((b) => b.textContent.trim() || b.title).join(" | ")}`);
      found.click();
    }, scope, label);
    const text = (selector) => page.$eval(selector, (e) => e.innerText);
    /** Until `selector` shows text matching `pattern`. */
    const waitText = (selector, pattern) => page.waitForFunction((s, p) => new RegExp(p).test(document.querySelector(s)?.innerText ?? ""), {}, selector, pattern.source);
    const fill = async (selector, value) => {
      await page.$eval(selector, (i) => { i.focus(); i.select(); });
      await page.keyboard.type(value);
    };
    await use({ page, demo, shot, clickButton, text, waitText, fill });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
}
