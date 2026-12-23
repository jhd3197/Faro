// After an import: what each connection still needs, and finishing it without
// leaving the list: `node --test scripts/import-results.test.mjs`.
import assert from "node:assert/strict";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { withMockApp } from "./fixtures/mock-app.mjs";

test("import results", { timeout: 90000 }, (t) => withMockApp(puppeteer, async ({ page, demo, shot, clickButton, text, waitText }) => {
  const result = (name) => page.evaluate((name) => [...document.querySelectorAll("[data-import-result]")].find((r) => r.innerText.includes(name))?.getAttribute("data-import-result"), name);
  const rowText = async (name) => text(`[data-import-result="${await result(name)}"]`);

  await t.test("one ready connection, one without its key and one to sign in to", async () => {
    await demo(async () => {
      const { ipc } = await import("/src/lib/ipc.ts");
      const real = ipc.saveImportedProfiles;
      // Send three known connections through the mock's own rules.
      ipc.saveImportedProfiles = async (_profiles, ...rest) => real([
        { name: "ready-box", profile: { protocol: "sftp", host: "10.1.0.1", port: 22, username: "me", auth: { kind: "agent" } } },
        { name: "needs-key", profile: { protocol: "sftp", host: "10.1.0.2", port: 22, username: "me", auth: { kind: "key", path: "/missing/id_ed25519" } } },
        { name: "team-drive", profile: { protocol: "gdrive", host: "", port: 443, username: "", auth: { kind: "agent" } } },
      ], ...rest);
      sessionStorage.setItem("faro-mock-found", "1");
      window.__demo.useLayout.getState().openImport(undefined, "openssh");
    });
    await page.waitForSelector('[data-testid="import-row"]');
    await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button, [role="tabpanel"] button')].find((b) => /^Import \(/.test(b.textContent.trim()) && !b.disabled).click());
    await page.waitForSelector("[data-import-results]");
    assert.match(await text("[data-import-results]"), /Imported 3 connections\. 2 still need something before they can connect\./);
    const order = await page.$$eval("[data-import-result]", (rows) => rows.map((r) => r.hasAttribute("data-ready")));
    assert.deepEqual(order, [false, false, true], "unfinished first");
    assert.match(await rowText("needs-key"), /No key file on this computer[\s\S]*Edit/);
    assert.match(await rowText("team-drive"), /Needs you to sign in[\s\S]*Sign in/);
    assert.match(await rowText("ready-box"), /Ready[\s\S]*Connect/);
    await shot("import-results");
    // It waits for the person instead of closing by itself.
    await new Promise((r) => setTimeout(r, 1300));
    assert.ok(await page.$("[data-import-results]"));
  });

  await t.test("Escape as the editor opens closes the editor, not the results under it", async () => {
    const key = await result("needs-key");
    // Focus reaches a new dialog a frame after it opens; press Escape before.
    const early = await page.evaluate(async (key) => {
      const editor = () => [...document.querySelectorAll('[role="dialog"]')].find((d) => !d.querySelector("[data-import-results]"));
      [...document.querySelectorAll(`[data-import-result="${key}"] button`)].find((b) => b.textContent.trim() === "Edit").click();
      for (let i = 0; i < 100 && !editor(); i++) await Promise.resolve();
      const early = !!editor() && !editor().contains(document.activeElement);
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      return early;
    }, key);
    assert.ok(early, "Escape was pressed before focus moved");
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length < 2);
    assert.ok(await page.$("[data-import-results]"), "the results are still open");
  });

  await t.test("finishing one in the editor updates the list, and Connect works from it", async () => {
    const key = await result("needs-key");
    await clickButton(`[data-import-result="${key}"]`, "Edit");
    await page.waitForFunction(() => [...document.querySelectorAll('[role="dialog"]')].some((d) => /needs-key/.test(d.innerHTML) && !d.querySelector("[data-import-results]")));
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("[data-import-results]"));
    assert.ok(await page.$(`[data-import-result="${key}"]:not([data-ready])`));
    await demo(async (id) => {
      const c = window.__demo.useConnections.getState();
      const p = c.profiles.find((x) => x.id === id);
      await c.saveProfile({ ...p, auth: { kind: "key", path: "/home/me/.ssh/id_ed25519" } });
    }, key);
    await page.waitForSelector(`[data-import-result="${key}"][data-ready]`);
    await waitText("[data-import-results]", /1 still needs something before it can connect/);
    const ready = await result("ready-box");
    await clickButton(`[data-import-result="${ready}"]`, "Connect");
    await waitText(`[data-import-result="${ready}"]`, /Connected/);
    await clickButton("[data-import-results]", "Done");
    await page.waitForSelector("[data-import-results]", { hidden: true });
  });
}));
