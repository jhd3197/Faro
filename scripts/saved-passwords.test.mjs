import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { createServer } from "vite";
import puppeteer from "puppeteer-core";

const CHROME = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));

// Saved passwords live in the OS keychain. Without one they last until Faro
// closes, and any an older version left in profiles.json go only when the
// user says so.
test("saved passwords", { timeout: 120000 }, async (t) => {
  assert.ok(CHROME, "Install Chrome/Chromium or set CHROME_PATH");
  const server = await createServer({ mode: "mock", server: { host: "127.0.0.1", port: 0, strictPort: false } });
  let browser;
  try {
    await server.listen();
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: ["--no-sandbox"],
      defaultViewport: { width: 1200, height: 800 },
    });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const url = `http://127.0.0.1:${server.httpServer.address().port}/`;
    const ready = () => page.waitForFunction(() => window.__demo?.useLayout && document.body.innerText.includes("Faro"));
    const start = async (storage) => {
      await page.evaluate((s) => sessionStorage.setItem("faro-mock-passwords", JSON.stringify(s)), storage);
      await page.reload();
      await ready();
    };
    const openSettings = (section) => page.evaluate((s) => window.__demo.useLayout.getState().openSettings({ section: s }), section);
    const settingsRow = () =>
      page.waitForFunction(() => {
        const row = [...document.querySelectorAll("[data-row]")].find((r) => r.innerText.includes("Saved passwords"));
        return row?.innerText;
      }).then((h) => h.jsonValue());
    const dialog = "[data-exposed-passwords]";
    const shot = async (name) => {
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
    };

    await page.goto(url);
    await ready();

    await t.test("with a keychain there is nothing to ask", async () => {
      await openSettings("connections");
      const row = await settingsRow();
      assert.match(row, /Kept in your system's keychain/);
      assert.equal(await page.$(dialog), null);
      assert.equal(await page.$("[data-row] input[type=checkbox][aria-label*=keychain]"), null, "no way to turn it off");
      await shot("keychain");
    });

    const old = { keychain: false, exposed: ["Web server", "Backups", "Old NAS"] };

    await t.test("old passwords wait for an answer", async () => {
      await start(old);
      await page.waitForSelector(dialog);
      const text = await page.$eval(dialog, (el) => el.innerText);
      for (const name of old.exposed) assert.ok(text.includes(name), name);
      await shot("dialog");

      // Backing up first leaves them where they are.
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Back up first");
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-settings-heading="backup"]');
      assert.equal(await page.$(dialog), null);
      await openSettings("connections");
      const row = await settingsRow();
      assert.match(row, /Kept until you close Faro/);
      assert.match(row, /Web server, Backups, Old NAS/);
      await shot("settings");

      // It asks again at the next launch, and removing them ends it.
      await start(old);
      await page.waitForSelector(dialog);
      await page.click("[data-remove-exposed]");
      await page.waitForFunction((d) => !document.querySelector(d), {}, dialog);
      await openSettings("connections");
      assert.doesNotMatch(await settingsRow(), /Web server/);
    });

    await t.test("the editor says a password won't be saved", async () => {
      await start({ keychain: false, exposed: [] });
      await page.evaluate(() => window.__demo.useLayout.getState().openDialog("newConnection"));
      const field = await page.waitForSelector('[role="dialog"] input[type="password"]');
      assert.equal(await page.$("[data-password-not-saved]"), null, "nothing typed yet");
      await field.type("secret");
      await page.waitForSelector("[data-password-not-saved]");
      await shot("editor");
      await page.setViewport({ width: 420, height: 800 });
      await shot("editor-narrow");
    });

    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
