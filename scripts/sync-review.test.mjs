// Reviewing folder sync: long plans, a pair that couldn't be saved, conflicts
// and removing a pair: `node --test scripts/sync-review.test.mjs`.
import assert from "node:assert/strict";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { withMockApp } from "./fixtures/mock-app.mjs";

test("folder sync review", { timeout: 90000 }, (t) => withMockApp(puppeteer, async ({ page, demo, shot, clickButton, text, waitText, fill }) => {
  await demo(async () => {
    const { ipc } = await import("/src/lib/ipc.ts");
    window.__ipc = ipc;
    await window.__demo.useConnections.getState().connect("p-edge");
    window.__demo.useSettings.getState().setBrowserLayout("dual");
  });

  await t.test("every folder and recovery move of a long plan can be read and searched", async () => {
    await demo(() => {
      const n = (i) => String(i).padStart(3, "0");
      const many = Array.from({ length: 201 }, (_, i) => i + 1);
      window.__ipc.syncPlan = async (_session, localRoot, remoteRoot, direction, strategy) => ({
        direction, strategy, localRoot, remoteRoot, totalBytes: 0, copies: [],
        directories: many.map((i) => `${remoteRoot.replace(/\/$/, "")}/folder-${n(i)}`),
        deletes: many.map((i) => ({ relative: `old/move-${n(i)}.txt`, path: `${remoteRoot.replace(/\/$/, "")}/old/move-${n(i)}.txt`, size: 1 })),
      });
    });
    await clickButton("body", "Sync folders");
    const panel = '[role="dialog"]';
    await page.waitForSelector(panel);
    await clickButton(panel, "Plan");
    await page.waitForSelector("[data-sync-plan]");
    const count = (what) => page.$eval("[data-sync-plan]", (e, what) => new Set(e.innerText.match(new RegExp(`${what}-\\d{3}`, "g"))).size, what);
    assert.equal(await count("folder"), 200);
    await shot("sync-plan-long");
    await clickButton("[data-sync-plan]", "Show more folders (1 remaining)");
    await clickButton("[data-sync-plan]", "Show more moves (1 remaining)");
    assert.deepEqual([await count("folder"), await count("move")], [201, 201]);
    await fill('[aria-label="Find a path in this plan"]', "move-201");
    await page.waitForFunction(() => !/folder-001/.test(document.querySelector("[data-sync-plan]").innerText));
    assert.match(await text("[data-sync-plan]"), /move-201/);
    assert.match(await text("[data-sync-plan]"), /1 of 201/i);
    assert.match(await text(panel), /201 new folders/);
    await clickButton(panel, "Cancel");
    await page.waitForSelector(panel, { hidden: true });
  });

  const pairs = () => demo(() => window.__pairs);
  await t.test("a pair that couldn't be saved keeps the form, and trying again adds one pair", async () => {
    await demo(() => {
      window.__pairs = [];
      const view = (p) => ({ running: false, state: "idle", inFlight: 0, lastSynced: null, lastError: null, ...p });
      window.__ipc.folderSyncList = async () => window.__pairs;
      window.__ipc.folderSyncUpsert = async (pair) => {
        if (window.__refuseSave) throw { kind: "other", message: "The disk is full." };
        window.__pairs = [...window.__pairs.filter((p) => p.id !== pair.id), view(pair)];
        return window.__pairs;
      };
      window.__ipc.folderSyncSetEnabled = async (id, enabled) => (window.__pairs = window.__pairs.map((p) => (p.id === id ? { ...p, enabled } : p)));
      window.__ipc.folderSyncSyncNow = async () => window.__pairs;
      window.__ipc.folderSyncRemove = async (id) => (window.__pairs = window.__pairs.filter((p) => p.id !== id));
      window.__refuseSave = true;
      window.__demo.useLayout.getState().openSettings({ section: "sync" });
    });
    // Settings moves focus to the section on the next frame. On a busy machine
    // that could land in the middle of typing.
    await page.waitForSelector('[data-settings-section="sync"]:focus');
    await clickButton("body", "Add folder");
    await fill('input[aria-label="Name"]', "Site");
    await fill('input[aria-label="Local folder"]', "C:\\work\\site");
    await fill('input[aria-label="Remote path"]', "/srv/site");
    await clickButton("body", "Start syncing");
    await page.waitForSelector("[data-sync-form-error]");
    assert.match(await text("[data-sync-form-error]"), /couldn’t save this folder pair\. The disk is full\.[\s\S]*Nothing is syncing yet/);
    assert.equal(await page.$eval('input[aria-label="Name"]', (i) => i.value), "Site");
    assert.deepEqual(await pairs(), []);
    await shot("sync-save-failed");
    await clickButton("body", "Try again");
    await page.waitForFunction(() => document.querySelectorAll("[data-sync-form-error]").length === 1);
    await demo(() => { window.__refuseSave = false; });
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Try again" && !b.disabled));
    await clickButton("body", "Try again");
    await page.waitForSelector('input[aria-label="Name"]', { hidden: true });
    assert.equal((await pairs()).length, 1);
    assert.equal((await pairs())[0].name, "Site");
  });

  await t.test("a conflict shows both versions, compares them, and says where the other one goes", async () => {
    await demo(async () => {
      window.__resolved = [];
      const file = (modified, size) => ({ kind: "file", modified, size });
      window.__ipc.folderSyncConflicts = async () => window.__resolved.length ? [] : [{ identity: "a", relative: "app/config.yml", revision: 1, state: { local: file(1782000000, 120), remote: file(1782003600, 140) } }];
      window.__ipc.folderSyncCompare = async () => ({ local: "port: 80\n", remote: "port: 8080\n" });
      window.__ipc.folderSyncResolve = async (_id, conflict, local) => { window.__resolved.push([conflict.relative, local]); };
      window.__pairs = window.__pairs.map((p) => ({ ...p, twoWay: true, enabled: true, state: "error", lastError: "1 conflict needs a choice", lastSynced: 2 }));
      await window.__demo.useSync.getState().refresh();
    });
    await page.waitForSelector("[data-sync-conflict]");
    const row = await text("[data-sync-conflict]");
    assert.match(row, /120 B/);
    assert.match(row, /140 B/);
    assert.equal(row.match(/20\d\d/g)?.length >= 2 || row.match(/\d{1,2}:\d{2}/g)?.length >= 2, true, `two times in ${row}`);
    assert.match(await text("[data-sync-conflicts]"), /\/srv\/site\/\.faro-sync-recovery[\s\S]*C:\\work\\site\\\.faro-sync-recovery/);
    await shot("sync-conflict");
    await clickButton("[data-sync-conflict]", "Compare");
    const compare = '[data-testid="sync-compare"]';
    await waitText(compare, /port: 80[\s\S]*port: 8080/);
    await shot("sync-compare");
    await clickButton(compare, "Decide later");
    await page.waitForSelector(compare, { hidden: true });
    assert.deepEqual(await demo(() => window.__resolved), []);
    await clickButton("[data-sync-conflict]", "Compare");
    await page.waitForSelector(compare);
    await clickButton(compare, "Use remote");
    await page.waitForFunction(() => window.__resolved.length === 1);
    assert.deepEqual(await demo(() => window.__resolved), [["app/config.yml", false]]);
  });

  await t.test("removing a pair says what is forgotten and offers a pause", async () => {
    const dialog = '[data-testid="remove-sync-pair"]';
    const open = async () => { await clickButton("body", "Remove this sync pair"); await page.waitForSelector(dialog); };
    await open();
    assert.match(await text(dialog), /Remove “Site”\?[\s\S]*comparison history and conflict choices are cleared[\s\S]*No files are deleted/);
    await shot("sync-remove");
    await clickButton(dialog, "Cancel");
    await page.waitForSelector(dialog, { hidden: true });
    assert.equal((await pairs()).length, 1);
    await open();
    await clickButton(dialog, "Pause instead");
    await page.waitForSelector(dialog, { hidden: true });
    await page.waitForFunction(() => window.__pairs[0].enabled === false);
    await open();
    await clickButton(dialog, "Remove pair");
    await page.waitForSelector(dialog, { hidden: true });
    assert.deepEqual(await pairs(), []);
  });
}));
