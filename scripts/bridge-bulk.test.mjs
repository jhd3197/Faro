// A bulk access change in the Agent Bridge matrix names its servers first and
// reports what really happened: `node --test scripts/bridge-bulk.test.mjs`.
import assert from "node:assert/strict";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { withMockApp } from "./fixtures/mock-app.mjs";

const dialog = '[data-testid="bulk-access"]';

test("bulk access changes", { timeout: 90000 }, (t) => withMockApp(puppeteer, async ({ page, demo, shot, clickButton, text, waitText, fill }) => {
  const select = (name) => page.click(`input[aria-label="Select ${name}"]`);
  const ids = (attr) => page.$$eval(`${dialog} [${attr}]`, (rows, attr) => rows.map((r) => [r.getAttribute(attr), r.innerText.replace(/\s+/g, " ").trim()]), attr);
  const access = (id) => demo((id) => window.__demo.useBridge.getState().status.profileAccess[id] ?? null, id);
  const level = (column, label) => page.evaluate((column, label) => {
    const group = [...document.querySelectorAll('[role="radiogroup"]')].find((g) => g.getAttribute("aria-label").startsWith(`${column} for `));
    [...group.querySelectorAll("button")].find((b) => b.textContent.trim() === label).click();
  }, column, label);
  await demo(async () => {
    const { ipc } = await import("/src/lib/ipc.ts");
    const bridge = window.__demo.useBridge.getState();
    const off = { read: "off", write: "off", exec: "off", sudo: "off" };
    for (const id of ["p-api", "p-db", "p-edge", "p-ftp"]) await bridge.setProfileAccess(id, off);
    const real = ipc.bridgeSetProfileAccess;
    ipc.bridgeSetProfileAccess = async (id, access) => {
      if (window.__refuse === id) throw { kind: "other", message: "couldn't write bridge.json" };
      return real(id, access);
    };
    window.__demo.useLayout.setState({ dialog: "agentBridge" });
  });
  await page.waitForSelector('input[aria-label="Select api-prod"]');

  await t.test("hidden targets are counted and named, unsupported ones are skipped", async () => {
    for (const name of ["api-prod", "db-staging", "legacy-ftp"]) await select(name);
    await fill('[aria-label="Filter servers"]', "legacy");
    await page.waitForSelector('input[aria-label="Select api-prod"]', { hidden: true });
    assert.match(await text("[data-bulk-count]"), /3 selected · 2 not shown/);
    await level("Run commands", "Ask");
    await page.waitForSelector(dialog);
    assert.deepEqual(await ids("data-bulk-change"), [
      ["p-api", "api-prod hidden by the filter Off → Ask"],
      ["p-db", "db-staging hidden by the filter Off → Ask"],
    ]);
    assert.deepEqual(await ids("data-bulk-skip"), [["p-ftp", "legacy-ftp can't run commands"]]);
    assert.match(await text(`${dialog} [data-dialog-confirm]`), /Change 2 servers/);
    await shot("bulk-preview");
  });

  await t.test("nothing changes on Cancel", async () => {
    await clickButton(dialog, "Cancel");
    await page.waitForSelector(dialog, { hidden: true });
    assert.equal(await access("p-api"), null);
    assert.match(await text("[data-bulk-count]"), /3 selected/);
  });

  await t.test("changed, skipped and failed are counted apart, and only the failure is retried", async () => {
    await demo(() => { window.__refuse = "p-db"; });
    await level("Run commands", "Ask");
    await page.waitForSelector(dialog);
    await page.click(`${dialog} [data-dialog-confirm]`);
    await waitText("[data-bulk-result]", /1 changed · 1 skipped · 1 failed/);
    assert.equal((await access("p-api")).exec, "ask");
    assert.equal(await access("p-db"), null);
    const rows = Object.fromEntries(await ids("data-bulk-change"));
    assert.match(rows["p-api"], /Changed$/);
    assert.match(rows["p-db"], /Failed Couldn't write bridge\.json\. Access is still read Off /);
    assert.equal(await demo(() => window.__demo.useToasts.getState().toasts.some((t) => /changed/.test(t.message ?? ""))), false, "no success while one failed");
    await shot("bulk-failed");
    await demo(() => { window.__refuse = null; });
    assert.match(await text(`${dialog} [data-dialog-confirm]`), /Try 1 server again/);
    await page.click(`${dialog} [data-dialog-confirm]`);
    await page.waitForSelector(dialog, { hidden: true });
    assert.equal((await access("p-db")).exec, "ask");
    const done = await demo(() => window.__demo.useToasts.getState().toasts.at(-1));
    assert.deepEqual([done.title, done.message], ["Run commands: Ask", "2 changed · 1 skipped."]);
  });

  await t.test("Show them brings the hidden rows back, and revoking names only servers with access", async () => {
    await clickButton("body", "Show them");
    await page.waitForSelector('input[aria-label="Select api-prod"]');
    assert.equal(await text("[data-bulk-count]"), "3 selected");
    await clickButton("body", "Revoke all access");
    await page.waitForSelector(dialog);
    assert.deepEqual((await ids("data-bulk-change")).map(([id]) => id), ["p-api", "p-db"]);
    assert.deepEqual(await ids("data-bulk-skip"), [["p-ftp", "legacy-ftp no access to revoke"]]);
    await page.click(`${dialog} [data-dialog-confirm]`);
    await page.waitForSelector(dialog, { hidden: true });
    assert.equal(await access("p-api"), null);
    assert.equal(await page.$("[data-bulk-count]"), null, "the selection ends with the revoke");
  });
}));
