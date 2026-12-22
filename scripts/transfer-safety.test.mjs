import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";

test("transfer and sync safety in the mock app", { timeout: 90000 }, async (t) => {
  const executablePath = [
    process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome",
    "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find(p => p && existsSync(p));
  assert.ok(executablePath, "Install Chrome/Chromium or set CHROME_PATH");
  const server = await createServer({ mode: "mock", server: {
    host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null,
  } });
  let browser;
  try {
    await server.listen();
    browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1280, height: 900 } });
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`, { waitUntil: "networkidle0", timeout: 30000 });
    await page.waitForFunction(() => window.__demo?.useConnections.getState().activeSessionId);
    const dialog = '[role="dialog"]';
    const click = label => page.$$eval(dialog + " button", (buttons, label) => {
      const button = buttons.find(b => b.textContent.trim().startsWith(label));
      if (!button || button.disabled) throw Error("No enabled button for " + label);
      button.click();
    }, label);
    await t.test("unreadable destination requires an explicit overwrite", async () => {
      await page.evaluate(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        const { useSettings, useTransfers } = window.__demo;
        useSettings.setState({ promptOnOverwrite: true, overwritePolicy: "overwrite" });
        window.downloads = [];
        const list = ipc.listDirectory;
        ipc.listDirectory = async (...args) => {
          if (args[1] === "C:/target") throw Error("Listing unavailable");
          return list(...args);
        };
        ipc.startDownload = async (...args) => { window.downloads.push(args); return "copy"; };
        window.startBatch = () => {
          window.batch = useTransfers.getState().enqueueDownloads("demo", [{ kind: "file", path: "/notes.txt" }], "C:/target");
        };
        window.startBatch();
      });
      await page.waitForSelector(dialog + " button:focus");
      const text = await page.$eval(dialog, el => el.innerText);
      assert.match(text, /Couldn't check the destination/);
      assert.match(text, /Skip/);
      assert.doesNotMatch(text, /Keep both|Remember/);
      assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), "Cancel transfer");
      await page.keyboard.press("Escape");
      await page.evaluate(() => window.batch);
      assert.equal(await page.evaluate(() => window.downloads.length), 0);
      await page.evaluate(() => window.startBatch());
      await page.waitForSelector(dialog);
      await click("Allow overwrite");
      await page.evaluate(() => window.batch);
      assert.deepEqual(await page.evaluate(() => window.downloads), [["demo", "/notes.txt", "C:/target", "overwrite"]]);
    });
    await t.test("a background mirror remains visible and protects quit until it settles", async () => {
      await page.evaluate(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        window.__demo.useSettings.getState().setBrowserLayout("dual");
        window.__demo.useTransfers.setState({ byId: {}, panelOpen: false });
        const plan = ipc.syncPlan;
        ipc.syncPlan = async (...args) => ({ ...await plan(...args), strategy: args[4] });
        window.startedPlans = [];
        ipc.syncExecute = (_id, plan) => new Promise((resolve, reject) => {
          window.startedPlans.push(plan);
          window.failPlan = () => reject(Error("Copy interrupted"));
          window.finishPlan = () => resolve([]);
        });
      });
      const open = async () => {
        await page.waitForSelector('[aria-label="Sync folders"]');
        await page.click('[aria-label="Sync folders"]');
        await page.waitForSelector(dialog);
      };
      const run = async () => {
        await click("Mirror");
        await click("Plan");
        await page.waitForSelector('input[aria-label="Copy dist/app.js"]');
        await click("Execute");
        await page.waitForSelector("[data-sync-running]");
        assert.doesNotMatch(await page.$eval(dialog, el => el.innerText), /Cancel|Stop/);
      };
      await open();
      await run();
      assert.equal(await page.evaluate(() => window.startedPlans[0].strategy), "mirror");
      await click("Run in background");
      await page.waitForSelector(dialog, { hidden: true });
      assert.match(await page.$eval("[data-sync-running]", el => el.innerText), /Sync in progress/);
      await page.evaluate(() => { void window.__demo.requestClose(); });
      await page.waitForSelector("[data-quit-gate] button:focus");
      assert.match(await page.$eval("[data-quit-list]", el => el.innerText), /Syncing/);
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-quit-gate]", { hidden: true });
      await open();
      assert.doesNotMatch(await page.$eval(dialog, el => el.innerText), /Execute|Nothing planned|Cancel/);
      await page.waitForSelector(dialog + " button:focus");
      await page.keyboard.press("Escape");
      await page.waitForSelector(dialog, { hidden: true });
      await page.evaluate(() => window.failPlan());
      await page.waitForFunction(() => document.body.textContent.includes("Directory sync failed"));
      await page.waitForSelector("[data-sync-running]", { hidden: true });
      await open();
      await run();
      await click("Run in background");
      await open();
      await page.evaluate(() => window.finishPlan());
      await page.waitForSelector("[data-sync-running]", { hidden: true });
      await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.innerText.includes("Nothing planned"));
      assert.equal(await page.evaluate(() => window.startedPlans.length), 2);
      await click("Cancel");
    });
    await t.test("Re-plan sync follows the original run, never a saved parent in the opposite direction", async () => {
      await page.evaluate(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        const { useSync } = await import("/src/stores/syncStore.ts");
        const { useConnections, useTransfers } = window.__demo;
        const { activeProfileId: profileId } = useConnections.getState();
        const parent = {
          id: "parent", workerId: "worker-1", name: "Parent", profileId, running: true, enabled: true,
          localRoot: "C:/site", remoteRoot: "/www", direction: "remoteToLocal", strategy: "mirror",
        };
        useSync.setState({ pairs: [parent] });
        window.syncActions = [];
        ipc.folderSyncSyncNow = async (id, workerId) => {
          window.syncActions.push([id, workerId]);
          return [parent];
        };
        const plan = ipc.syncPlan;
        ipc.syncPlan = async (id, ...args) => {
          window.syncActions.push(args);
          return plan(id, ...args);
        };
        window.stoppedSync = (syncOrigin, download = false) => {
          const local = "C:/site/blog/a.txt", remote = "/www/blog/a.txt";
          useTransfers.setState({ panelOpen: true, byId: {
            stopped: { id: "stopped", status: "error", kind: download ? "download" : "upload", size: 4,
              transferred: 0, profileId, source: download ? remote : local, destination: download ? local : remote,
              recovery: "replan", syncOrigin },
          } });
        };
        window.stoppedSync({ kind: "manual", localPath: "C:/site/blog", remotePath: "/www/blog",
          direction: "localToRemote", strategy: "additive" });
      });
      const replan = async () => {
        const button = await page.waitForFunction(() =>
          [...document.querySelectorAll("button")].find(b => b.textContent === "Re-plan sync"));
        await button.evaluate(b => b.click());
      };
      await replan();
      await page.waitForSelector(dialog);
      assert.deepEqual(await page.evaluate(() => window.syncActions), [], "manual recovery only opens a preview");
      await click("Plan");
      await page.waitForSelector('input[aria-label="Copy dist/app.js"]');
      assert.deepEqual(await page.evaluate(() => window.syncActions), [["C:/site/blog", "/www/blog", "localToRemote", "additive"]]);
      await click("Cancel");
      await page.waitForSelector(dialog, { hidden: true });

      await page.evaluate(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        const original = ipc.capabilities;
        window.restoreCapabilities = () => { ipc.capabilities = original; };
        ipc.capabilities = async (...args) => ({ ...await original(...args), readOnly: true });
      });
      try {
        await replan();
        await page.waitForFunction(() => document.querySelector('[role="dialog"] [role="alert"]')?.textContent.includes("read-only"));
        assert.equal(await page.$$eval(dialog + " button", buttons =>
          buttons.find(b => b.textContent.trim() === "Plan")?.disabled), true);
        assert.equal(await page.evaluate(() => window.syncActions.length), 1);
        await click("Cancel");
        await page.waitForSelector(dialog, { hidden: true });
      } finally {
        await page.evaluate(() => window.restoreCapabilities());
      }

      await page.evaluate(() => window.stoppedSync());
      await page.waitForSelector("[data-transfer-next]");
      await page.evaluate(() => window.stoppedSync({ kind: "pair", pairId: "parent", workerId: "worker-1" }, true));
      await replan();
      assert.deepEqual(await page.evaluate(() => window.syncActions.at(-1)), ["parent", "worker-1"]);
      await page.evaluate(async () => {
        const { useSync } = await import("/src/stores/syncStore.ts");
        useSync.setState(s => ({ pairs: [{ ...s.pairs[0], workerId: "worker-2" }] }));
      });
      await page.waitForSelector("[data-transfer-next]");
      assert.equal(await page.evaluate(() => document.body.innerText.includes("Re-plan sync")), false);
      await page.evaluate(() => window.__demo.useTransfers.setState({ byId: {}, panelOpen: false }));
    });
    await t.test("Folder Sync shows unfinished paths and clears the error after retry", async () => {
      await page.evaluate(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        const pair = {
          id: "partial", name: "Site", enabled: true, state: "error", mode: "full",
          direction: "localToRemote", strategy: "additive", running: true, inFlight: 0,
          localRoot: "C:/site", remoteRoot: "/site", lastSynced: Date.now() - 60000,
          lastError: "Sync incomplete. 1 complete, 2 of 3 unfinished. Use Sync now to retry.",
          unfinishedPaths: ["assets/a.png", "b.txt"],
        };
        ipc.folderSyncList = async () => [pair];
        ipc.folderSyncSyncNow = async id => [{ ...pair, id, lastError: null, unfinishedPaths: [], state: "idle" }];
        window.__demo.useLayout.getState().openSettings({ section: "sync" });
      });
      const row = '[data-sync-pair="partial"]';
      await page.waitForSelector(row + " summary");
      await page.click(row + " summary");
      const before = await page.$eval(row, el => el.innerText);
      assert.match(before, /2 of 3 unfinished/);
      assert.match(before, /assets\/a.png/);
      assert.match(before, /b.txt/);
      assert.doesNotMatch(before, /Synced /);
      await page.click(row + ' [title="Sync now"]');
      await page.waitForFunction(row => document.querySelector(row)?.innerText.includes("Synced "), {}, row);
      assert.doesNotMatch(await page.$eval(row, el => el.innerText), /unfinished/i);
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
