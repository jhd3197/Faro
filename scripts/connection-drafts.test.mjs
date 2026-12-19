import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";

test("connection tests use disposable credential drafts", { timeout: 90000 }, async (t) => {
  const executablePath = [
    process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome",
    "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((p) => p && existsSync(p));
  assert.ok(executablePath, "Install Chrome/Chromium or set CHROME_PATH");
  const server = await createServer({ mode: "mock", server: { host: "127.0.0.1", port: 0, strictPort: false } });
  let browser;
  try {
    await server.listen();
    browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1280, height: 850 } });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
    await page.waitForFunction(() => window.__demo?.useLayout);
    await page.evaluate(async () => {
      const { ipc } = await import("/src/lib/ipc.ts");
      window.writes = [];
      ipc.apiKeyStatus = async () => window.hasKey;
      ipc.setApiKey = async (key, value) => window.writes.push({ key, value });
      ipc.dynamicsAuthorize = async () => ({ accountLabel: "mock@example.invalid" });
      ipc.diagnoseConnection = async (profile, credential) => {
        window.checked = { profile, credential };
        if (window.deferCheck) await new Promise((resolve) => { window.finishCheck = resolve; });
        return window.failCheck
          ? { ok: false, steps: [{ ok: false, label: "Sign-in", detail: "Rejected", elapsedMs: 1 }] }
          : { ok: true, steps: [] };
      };
    });
    const open = async (prefill, hasKey = false) => {
      await page.evaluate((profile, saved) => {
        window.hasKey = saved;
        window.failCheck = false;
        window.deferCheck = false;
        window.checked = null;
        window.__demo.useLayout.getState().openNewConnection(profile);
      }, prefill, hasKey);
      await page.waitForSelector('[role="dialog"] nav button');
    };
    const click = (text) => page.$$eval('[role="dialog"] button', (buttons, label) => {
      const button = buttons.find((b) => b.textContent.trim() === label);
      if (!button || button.disabled) throw Error(`No enabled ${label} button`);
      button.click();
    }, text);
    const enter = async (...values) => {
      const fields = await page.$$('[role="dialog"] input[type="password"]');
      for (const [i, value] of values.entries()) await fields[i].type(value);
    };
    const check = async (expected, failed = false) => {
      await page.evaluate((fail) => { window.failCheck = fail; }, failed);
      await click("Test connection");
      await page.waitForFunction((text) => document.querySelector('[role="dialog"]').textContent.includes(text),
        {}, failed ? "Connection check stopped" : "Connection works");
      const { checked, writes } = await page.evaluate(() => ({ checked: window.checked, writes: window.writes }));
      assert.deepEqual(writes, []);
      assert.deepEqual(checked.credential, expected);
      assert.deepEqual(checked.profile.auth, { kind: "password", password: "" });
    };
    const close = async (action = "Cancel") => {
      await click(action);
      await page.waitForSelector('[role="dialog"] nav button', { hidden: true });
    };

    await t.test("Shopify uses only the visible mode, including a blank saved credential", async () => {
      await open({ protocol: "shopify", host: "demo.myshopify.com" }, true);
      await enter("test-token");
      await check({ kind: "apiKey", value: "test-token" });
      await click("Client ID + Secret");
      await page.waitForFunction(() => !document.body.textContent.includes("Connection works"));
      await check(undefined);
      await enter("demo-id", "demo-secret");
      await check({ kind: "apiKey", value: "demo-id:demo-secret" });
      await close();
    });
    await t.test("WordPress normalizes the draft even if the test fails", async () => {
      await open({ protocol: "wordpress", endpoint: "https://example.invalid", username: "demo" });
      await enter("abc def");
      await check({ kind: "apiKey", value: "abcdef" }, true);
      await close();
    });
    await t.test("Dynamics can switch to delegated sign-in without clearing a client key", async () => {
      await open({ protocol: "dynamics", host: "demo.crm.dynamics.com" }, true);
      await enter("tenant", "client", "secret");
      await check({ kind: "apiKey", value: "tenant:client:secret" });
      await click("Sign in with Microsoft");
      await click("Connect with Microsoft");
      await page.waitForFunction(() => document.body.textContent.includes("Connected as mock@example.invalid"));
      await check({ kind: "dynamicsDelegated" });
      await close();
    });
    await t.test("a late result cannot verify a changed draft and only Save writes", async () => {
      await open({ protocol: "hubspot" });
      await enter("pat-old");
      await page.evaluate(() => { window.deferCheck = true; });
      await click("Test connection");
      await page.waitForFunction(() => window.finishCheck);
      await enter("-changed");
      await page.evaluate(async () => {
        window.deferCheck = false;
        window.finishCheck();
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      assert.equal(await page.$('[role="dialog"] [role="status"]'), null);
      await check({ kind: "apiKey", value: "pat-old-changed" });
      await close("Save");
      const { writes, id } = await page.evaluate(() => ({ writes: window.writes, id: window.checked.profile.id }));
      assert.deepEqual(writes, [{ key: `hubspot:${id}`, value: "pat-old-changed" }]);
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
