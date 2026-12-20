import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";

test("Welcome, imports and foreground connections", { timeout: 120000 }, async t => {
  const executablePath = [
    process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome",
    "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find(p => p && existsSync(p));
  assert.ok(executablePath, "Install Chrome/Chromium or set CHROME_PATH");
  const server = process.env.FARO_URL ? null : await createServer({ mode: "mock",
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null } });
  let browser;
  try {
    await server?.listen();
    const url = process.env.FARO_URL || `http://127.0.0.1:${server.httpServer.address().port}/`;
    browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1200, height: 800 } });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.evaluateOnNewDocument(() => {
      if (sessionStorage.getItem("initialized")) return;
      sessionStorage.setItem("initialized", "1");
      sessionStorage.setItem("faro-mock-discovery", "{}");
      sessionStorage.setItem("faro-mock-fresh", "1");
      sessionStorage.setItem("faro-mock-found", "1");
    });
    await page.goto(url, { waitUntil: "networkidle0", timeout: 40000 });
    const local = '[data-file-pane="local"]';
    const remote = '[data-file-pane="remote"]';
    const folder = selector => page.$eval(selector, el => el.dataset.filePath);
    const panel = '[role="tabpanel"]:not(.hidden)';
    const setInput = async (selector, text) => {
      await page.$eval(selector, input => { input.focus(); input.select(); });
      await page.keyboard.type(text);
    };
    const clickButton = (selector, label) => page.$$eval(selector + " button", (buttons, label) => {
      const found = buttons.find(b => b.textContent.trim().startsWith(label));
      if (!found || found.disabled) throw Error("Missing enabled button " + label);
      found.click();
    }, label);
    await t.test("Browse local files focuses a usable listing and import preserves its path", async () => {
      await page.waitForSelector('[aria-label="Close welcome"]');
      assert.equal(await page.evaluate(() => window.__demo.useConnections.getState().profiles.length), 0);
      await clickButton('[role="dialog"]', "Browse local files");
      await page.waitForSelector(local + ':focus [data-idx="0"]');
      const start = await folder(local);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.waitForFunction((sel, path) => document.querySelector(sel)?.dataset.filePath !== path, {}, local, start);
      const chosen = await folder(local);
      const strip = "[data-no-connections]";
      assert.match(await page.$eval(strip, el => el.innerText), /New connection/);
      await clickButton(strip, "Import");
      await page.waitForSelector(panel + ' [data-testid="import-row"]');
      await clickButton(panel, "Cancel");
      await page.waitForSelector(panel, { hidden: true });
      assert.equal(await folder(local), chosen);
    });

    await t.test("editing a path clears the preview and late scans cannot revive it", async () => {
      await page.evaluate(() => window.__demo.useLayout.getState().openImport(undefined, "openssh"));
      const rows = panel + ' [data-testid="import-row"]';
      const input = panel + ' input[type="text"], ' + panel + ' input:not([type])';
      const scan = panel + ' [title="Re-scan"]';
      const canImport = () => page.$$eval(panel + " button", buttons =>
        buttons.some(b => b.textContent.trim().startsWith("Import") && !b.disabled));
      await page.waitForSelector(rows);
      assert.equal(await page.$$eval(rows, els => els.length), 8);
      assert.ok(await canImport());
      await page.evaluate(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        window.pending = [];
        window.saved = [];
        ipc.importOpenssh = path => new Promise((resolve, reject) => {
          window.pending.push({ path, fail: () => reject(Error("old failure")), finish: () =>
            resolve([{ previewId: "same", protocol: "sftp", name: path, username: "demo",
              host: "mock.invalid", port: 22, conflict: { name: "existing" } }]) });
        });
        ipc.saveImportedProfiles = async items => { window.saved.push(...items); return items.map((x, i) => ({ id: `saved-${i}`, name: x.name, needs: [] })); };
      });
      const run = async path => {
        await setInput(input, path);
        assert.equal(await page.$(rows), null);
        assert.equal(await canImport(), false);
        await page.click(scan);
        assert.equal(await canImport(), false);
        assert.equal(await page.evaluate(() => window.pending.at(-1).path), path);
      };
      await run("A");
      await run("B");
      await page.evaluate(() => window.pending[0].finish());
      assert.equal(await page.$(rows), null);
      assert.equal(await page.$eval(scan, b => b.disabled), true);
      await page.evaluate(() => window.pending[1].finish());
      const select = rows + " select";
      await page.waitForSelector(select);
      await page.select(select, "replace");
      assert.ok(await canImport());
      await run("C");
      await run("B");
      await page.evaluate(() => window.pending[3].finish());
      await page.waitForSelector(select);
      await page.evaluate(() => window.pending[2].fail());
      assert.equal(await page.$eval(select, el => el.value), "skip");
      assert.equal(await page.$(panel + ' [role="alert"]'), null);
      assert.equal(await canImport(), false);
      await page.select(select, "copy");
      await clickButton(panel, "Import");
      assert.deepEqual(await page.evaluate(() => window.saved.map(x => [x.name, x.resolution])), [["B", "copy"]]);
    });

    await page.evaluate(() => sessionStorage.removeItem("faro-mock-fresh"));
    await page.reload({ waitUntil: "networkidle0", timeout: 30000 });
    await page.waitForFunction(() => window.__demo?.useConnections.getState().activeProfileId === "p-api");
    await page.evaluate(() => {
      window.__demo.useLayout.getState().closeDialog();
      window.__demo.useSettings.getState().setRailExpanded(true);
    });
    const showLocal = async () => {
      await page.click('[aria-label="Local files"]');
      await page.waitForSelector(local + ':focus [data-idx="0"]');
    };
    const palette = async (name, id, servers = false) => {
      await page.keyboard.down("Control");
      await page.keyboard.press("k");
      await page.keyboard.up("Control");
      const combo = '[aria-label="Command palette"] [role="combobox"]';
      await page.waitForSelector(combo + ":focus");
      if (servers) {
        await page.keyboard.type("zqzzxyz");
        await page.waitForSelector('[data-palette-suggest="searchServers"]');
        await page.keyboard.press("Enter");
        await page.waitForSelector('[aria-label="Search servers"]');
      }
      await setInput(combo, name);
      const selector = servers ? `[data-server-id="${id}"]` : `[data-command-id="connect:${id}"]`;
      await page.waitForSelector(selector + '[aria-selected="true"]');
      await page.keyboard.press("Enter");
      await page.waitForSelector(combo, { hidden: true });
    };
    await t.test("palette and rail open the same server folder from Local", async () => {
      await showLocal();
      await palette("db-staging", "p-db");
      const db = '[aria-label="db-staging directory listing"]';
      await page.waitForSelector(db);
      assert.equal(await folder(remote), "/var/lib/pgsql/data");
      await showLocal();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      const chosen = await folder(local);
      await palette("db-staging", "p-db");
      await page.waitForSelector(db);
      await showLocal();
      assert.equal(await folder(local), chosen);
      await page.click('[data-rail-profile-id="p-db"] button[aria-label^="db-staging"]');
      await page.waitForSelector(db);
      assert.equal(await folder(remote), "/var/lib/pgsql/data");
      await showLocal();
      await palette("api-prod", "p-api", true);
      await page.waitForSelector('[aria-label="api-prod directory listing"]');
    });
    await t.test("failed and late foreground connections leave the chosen pane alone", async () => {
      await showLocal();
      const before = await folder(local);
      await page.evaluate(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        ipc.connect = async () => { throw Error("offline"); };
      });
      await palette("web-edge", "p-edge");
      await page.waitForFunction(() => !!window.__demo.useConnections.getState().connectFailures["p-edge"]);
      assert.equal(await folder(local), before);
      await page.evaluate(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        ipc.connect = () => new Promise(resolve => { window.finishConnect = () => resolve("sess-p-edge"); });
      });
      await palette("web-edge", "p-edge");
      await page.waitForFunction(() => !!window.finishConnect);
      await showLocal();
      await page.evaluate(() => window.finishConnect());
      await page.waitForFunction(() => !window.__demo.useConnections.getState().connecting);
      assert.equal(await folder(local), before);
      assert.equal(await page.evaluate(() => window.__demo.useConnections.getState().activeProfileId), "p-api");
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server?.close();
  }
});
