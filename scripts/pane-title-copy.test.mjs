import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { createServer } from "vite";
import puppeteer from "puppeteer-core";

// Clicking a remote pane's title copies the server name and says so.

const CHROME = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((p) => p && existsSync(p));

test("pane title copies the server name", { timeout: 120000 }, async () => {
  assert.ok(CHROME, "Install Chrome/Chromium or set CHROME_PATH");
  const server = await createServer({
    mode: "mock",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  let browser;
  try {
    await server.listen();
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: ["--no-sandbox"],
      defaultViewport: { width: 1400, height: 900 },
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
    await page.waitForSelector("[data-pane-title]");
    // Record what lands on the clipboard instead of asking for permission.
    await page.evaluate(() => {
      window.__copied = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (t) => void window.__copied.push(t) },
      });
    });
    const titles = await page.$$eval("[data-pane-title]", (els) => els.map((e) => e.textContent.trim()));
    const names = await page.evaluate(() => window.__demo.useConnections.getState().profiles.map((p) => p.name));
    const index = titles.findIndex((t) => names.some((n) => t.endsWith(n)));
    assert.notEqual(index, -1, `no remote pane title among: ${titles.join(", ")}`);
    const name = names.find((n) => titles[index].endsWith(n));

    await (await page.$$("[data-pane-title]"))[index].click();
    await page.waitForFunction(
      (n) => window.__demo.useToasts.getState().toasts.some((t) => t.title === "Name copied" && t.message === n),
      {},
      name,
    );
    assert.deepEqual(await page.evaluate(() => window.__copied), [name]);
  } finally {
    await browser?.close();
    await server.close();
  }
});
