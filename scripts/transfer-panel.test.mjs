// The transfer list and notifications as people see them: waiting order,
// connection names, dismissing a failure, what was checked, and one way into
// the notification centre: `node --test scripts/transfer-panel.test.mjs`.
import assert from "node:assert/strict";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { withMockApp } from "./fixtures/mock-app.mjs";

test("transfers and notifications", { timeout: 90000 }, (t) => withMockApp(puppeteer, async ({ page, demo, shot, clickButton, text, waitText }) => {
  const seed = (rows, queue) => demo(async (rows, queue) => {
    window.__demo.seedTransfers(rows, queue);
    await window.__demo.useTransfers.getState().loadInitial();
    window.__demo.useTransfers.getState().setPanelOpen(true);
  }, rows, queue);
  const row = (id, status, extra = {}) => ({
    id, kind: "upload", source: `/src/${id}.bin`, destination: `/srv/${id}.bin`, size: 100, transferred: status === "done" ? 100 : 10, status, startedAt: 1000, profileId: "p-edge", ...extra,
  });
  const sections = () => page.$$eval('section[aria-label$=" transfers"]', (all) => all.map((s) => [s.getAttribute("aria-label").split(" ")[0], [...s.innerText.matchAll(/\/src\/(\w+)\.bin/g)].map((m) => m[1]).filter((x, i, a) => a.indexOf(x) === i)]));

  await t.test("rows are grouped, and Waiting follows the order they will run", async () => {
    await seed([
      row("one", "queued", { startedAt: 5 }), row("two", "queued", { startedAt: 9 }), row("three", "queued", { startedAt: 1 }),
      row("run", "transferring"), row("held", "paused"), row("ok", "done", { verified: "size" }), row("bad", "error", { error: "disk full" }),
    ], { waiting: ["two", "three", "one"] });
    await page.waitForSelector("[data-transfer-summary]");
    assert.deepEqual((await sections()).slice(0, 3), [["Active", ["run"]], ["Waiting", ["two", "three", "one"]], ["Paused", ["held"]]]);
    assert.deepEqual((await sections())[3][1].sort(), ["bad", "ok"]);
    assert.equal(await text("[data-transfer-counts]"), "1 active · 3 queued · 1 paused");
    assert.equal(await text("[data-transfer-summary]"), "1 file transferred · 1 failed");
    assert.ok((await page.$$eval("[data-transfer-profile]", (e) => e.map((x) => x.textContent))).every((n) => n === "web-edge"));
    assert.match(await page.evaluate(() => document.body.innerText), /Size confirmed on the server\. A matching size doesn't prove the contents match\./);
    await shot("transfer-sections");
  });

  await t.test("a failure stays through Clear finished until it is dismissed", async () => {
    await clickButton("body", "Clear finished");
    await page.waitForFunction(() => !window.__demo.useTransfers.getState().byId.ok);
    assert.ok(await demo(() => window.__demo.useTransfers.getState().byId.bad));
    await clickButton("body", "Dismiss /src/bad.bin");
    await page.waitForFunction(() => !window.__demo.useTransfers.getState().byId.bad);
  });

  await t.test("dismissing a failed upload preserves the result, not a pending or retryable row", async () => {
    await seed([row("asset", "error", { error: "disk full" })], { waiting: [] });
    await demo(() => window.__demo.useTransfers.setState({ uploadReports: [{
      id: "partial", sessionId: "demo", transferIds: ["asset"], destination: "/srv",
      files: 3, skipped: 2, skippedFolders: 1, directories: 1, verifiedDirectories: 0,
      bytes: 300, errors: [], retryItems: [], preparing: false, validation: "waiting",
    }] }));
    const result = "[data-upload-report]";
    await waitText(result, /Retry failed files/);
    await clickButton("body", "Dismiss /src/asset.bin");
    await page.waitForFunction(() => !document.querySelector("[data-upload-report]")?.innerText.includes("Retry failed files"));
    const summary = await text(result);
    assert.match(summary, /Upload failed/);
    assert.match(summary, /2 skipped · 1 failed \(of 3 files\)/);
    assert.match(summary, /Folders skipped: 1/);
    assert.match(summary, /Bytes sent: 10 \/ 300/);
    assert.doesNotMatch(summary, /in progress|disk full/);
    await clickButton("body", "Clear finished");
    await page.waitForSelector(result, { hidden: true });
  });

  await t.test("retrying a staged folder from Upload results publishes the original release", async () => {
    await demo(async () => {
      const { ipc } = await import("/src/lib/ipc.ts");
      const { useTransfers } = window.__demo;
      const original = { capabilities: ipc.capabilities, createDirectory: ipc.createDirectory,
        listDirectory: ipc.listDirectory, renamePath: ipc.renamePath, startDirectoryUpload: ipc.startDirectoryUpload };
      window.restoreUpload = () => Object.assign(ipc, original);
      window.published = [];
      ipc.capabilities = async () => ({ hasDirectories: true, canRename: true });
      ipc.createDirectory = async () => {};
      ipc.listDirectory = async () => [];
      ipc.renamePath = async (_sid, from, to) => window.published.push([from, to]);
      ipc.startDirectoryUpload = async () => { throw Error("Folder not available"); };
      await useTransfers.getState().enqueueUploads("demo", [{ kind: "directory", path: "/src/dist" }], "/srv", true);
      // The mock inventory contains one empty directory and no file rows.
      ipc.startDirectoryUpload = async () => [];
    });
    try {
      const result = "[data-upload-report]";
      await waitText(result, /Retry items that could not start/);
      const id = await demo(() => window.__demo.useTransfers.getState().uploadReports[0].id);
      await clickButton(result, "Retry items that could not start");
      await waitText(result, /Upload complete/);
      assert.deepEqual(await demo(() => window.published), [[`/srv/.faro-staging-${id}`, `/srv/release-${id}`]]);
      assert.equal((await page.$$(result)).length, 1);
      assert.ok((await text(result)).includes(`/srv/release-${id}`));
      await clickButton(result, "Dismiss");
      await page.waitForSelector(result, { hidden: true });
    } finally {
      await demo(() => window.restoreUpload());
    }
  });

  await t.test("a transfer from the last session says what it needs", async () => {
    await demo(async () => {
      const c = window.__demo.useConnections.getState();
      for (const s of [...c.sessions]) await c.disconnect(s.sessionId);
    });
    await seed([row("old", "paused", { restored: true, transferred: 0 }), row("gone", "paused", { restored: true, profileId: "deleted" })], { waiting: [] });
    await page.waitForFunction(() => document.querySelectorAll("[data-transfer-next]").length === 2);
    const next = await page.$$eval("[data-transfer-next]", (e) => e.map((x) => x.textContent));
    assert.ok(next.some((n) => /last session on web-edge\. Connect to resume it\. It starts from the beginning\./.test(n)), String(next));
    assert.ok(next.some((n) => /saved connection is gone/.test(n)));
    await clickButton('section[aria-label="Paused transfers"], body', "Connect");
    await waitText("body", /Ready to resume/);
  });

  await t.test("+N more opens the full list, and opening it marks only what it shows as read", async () => {
    await demo(() => {
      const s = window.__demo.useToasts.getState();
      s.toasts.forEach((t) => s.dismiss(t.id));
      s.clearHistory("all");
      for (let i = 1; i <= 60; i++) s.push({ variant: i % 10 === 0 ? "error" : "info", title: `Notice ${i}`, duration: 60000 });
    });
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => /^\+\d+ more$/.test(b.textContent.trim())));
    const errorsUnread = () => demo(() => { const s = window.__demo.useToasts.getState(); return s.history.filter((h) => h.variant === "error" && s.unreadIds.includes(h.id)).length; });
    assert.equal(await errorsUnread(), 6);
    await clickButton('[role="status"]', "+");
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => /^Show older \(/.test(b.textContent.trim())));
    await waitText("body", /Notice 60/);
    assert.equal(await page.evaluate(() => [...document.querySelectorAll("button")].some((b) => /^\+\d+ more$/.test(b.textContent.trim()))), false, "the cards make way for the list");
    await shot("notification-centre");
    await clickButton("body", "Show older");
    await waitText("body", /Notice 1\b/);
    assert.equal(await errorsUnread(), 0);
  });
}));
