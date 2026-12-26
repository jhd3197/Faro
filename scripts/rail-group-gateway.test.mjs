// A group's gateway (the SSH server its members connect through) belongs to the
// group's name. Renaming the group in the rail has to take it along, and the
// rail's ways of emptying a group must not leave it for the next group with
// that name: `node --test scripts/rail-group-gateway.test.mjs`.
import assert from "node:assert/strict";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { withMockApp } from "./fixtures/mock-app.mjs";

test("a group's gateway follows the group in the rail", { timeout: 300_000 }, (t) => withMockApp(puppeteer, async ({ page, demo, shot }) => {
  const header = (group) => `[data-rail-group="${group}"]`;
  const row = (id) => `[data-rail-profile-id="${id}"]`;
  const gateways = () => demo(async () => (await import("/src/lib/ipc.ts")).ipc.groupGateways());
  const groups = () => demo(() => Object.fromEntries(
    window.__demo.useConnections.getState().profiles.filter((p) => p.group).map((p) => [p.id, p.group])));
  /** File servers into groups, the way "Move to group" does. */
  const file = (moves) => demo(async (moves) => {
    const { profiles, saveProfiles } = window.__demo.useConnections.getState();
    await saveProfiles(profiles.filter((p) => p.id in moves).map((p) => ({ ...p, group: moves[p.id] })));
  }, moves);
  const menu = async (selector, item) => {
    await page.click(`${selector} button`, { button: "right" });
    await page.waitForSelector('[role="menu"]');
    await page.evaluate((item) => {
      const all = [...document.querySelectorAll('[role="menuitem"]')];
      const found = all.find((b) => b.textContent.trim().startsWith(item));
      if (!found) throw Error(`No "${item}" in the menu: ${all.map((b) => b.textContent.trim()).join(" | ")}`);
      found.click();
    }, item);
  };
  const rename = async (from, to) => {
    await menu(header(from), "Rename group");
    await page.waitForSelector("[data-inline-rename]");
    await page.keyboard.type(to); // the current name starts selected
    await page.keyboard.press("Enter");
  };
  const undo = async () => {
    await page.click('[aria-label="Undo organization"]');
    await page.waitForFunction(() => !window.__demo.useConnections.getState().reordering);
  };
  /** Run `use` on the editor's Group gateway field for this server. */
  const inEditor = async (id, use) => {
    await menu(row(id), "Edit…");
    const field = await page.waitForFunction(() =>
      [...document.querySelectorAll('[role="dialog"] label')].find((l) => l.textContent.startsWith("Group gateway"))?.querySelector("select"));
    await field.evaluate((select) => { select.closest("details").open = true; select.scrollIntoView({ block: "center" }); });
    // The saved gateways load just after the editor opens.
    await new Promise((r) => setTimeout(r, 100));
    const out = await use(field);
    await page.click('[role="dialog"] [aria-label="Close"]');
    await page.waitForSelector('[role="dialog"]', { hidden: true });
    return out;
  };
  const shownGateway = (id, name) => inEditor(id, async (field) => {
    if (name) await shot(name);
    return field.evaluate((select) => select.selectedOptions[0].textContent);
  });
  const NONE = "No group gateway / inherit parent";

  await demo(() => window.__demo.useSettings.getState().setRailExpanded(true));
  await file({ "p-db": "Acme", "p-edge": "Acme/Production" });
  await page.waitForSelector(header("Acme"));
  await inEditor("p-db", (field) => field.select("p-api"));
  assert.deepEqual(await gateways(), { Acme: "p-api" });

  await t.test("renaming takes the gateway and the nested groups along", async () => {
    await page.click(`${header("Acme/Production")} button`); // close it
    await rename("Acme", "Globex");
    await page.waitForSelector(header("Globex"));
    assert.deepEqual(await groups(), { "p-db": "Globex", "p-edge": "Globex/Production" });
    assert.deepEqual(await gateways(), { Globex: "p-api" }, "nothing stays under the old name");
    assert.equal(await shownGateway("p-db", "renamed-group-gateway"), "api-prod");
    assert.deepEqual(await demo(() => window.__demo.useSettings.getState().railCollapsedGroups), []);
  });

  await t.test("undo gives the group its old name and gateway back", async () => {
    await undo();
    await page.waitForSelector(header("Acme"));
    assert.deepEqual(await groups(), { "p-db": "Acme", "p-edge": "Acme/Production" });
    assert.deepEqual(await gateways(), { Acme: "p-api" });
  });

  await t.test("a gateway left under an unused name doesn't replace the group's own", async () => {
    await demo(async () => (await import("/src/lib/ipc.ts")).ipc.setGroupGateway("Globex", "p-edge"));
    await rename("Acme", "Globex");
    await page.waitForSelector(header("Globex"));
    assert.deepEqual(await gateways(), { Globex: "p-api" });
  });

  await t.test("nor does it get the servers of a new group", async () => {
    await demo(async () => (await import("/src/lib/ipc.ts")).ipc.setGroupGateway("Hooli", "p-edge"));
    await file({ "p-cf": "Hooli" });
    await page.waitForSelector(header("Hooli"));
    assert.equal(await shownGateway("p-cf"), NONE);
    assert.deepEqual(await gateways(), { Globex: "p-api" });
  });

  await t.test("the empty folders of the compact list count as groups", async () => {
    const folders = (folders) => demo(async (folders) => {
      await (await import("/src/lib/ipc.ts")).ipc.organizeProfiles({ profiles: [], gateways: {}, folders });
    }, folders);
    const set = (group, id) => demo(async (group, id) => (await import("/src/lib/ipc.ts")).ipc.setGroupGateway(group, id), group, id);
    await folders({ "Globex/Archive": { order: 90 }, Umbrella: { order: 91 } });
    await set("Globex/Archive", "p-edge");
    await set("Umbrella", "p-edge");
    // One inside the group takes its own gateway along.
    await rename("Globex", "Initech");
    await page.waitForSelector(header("Initech"));
    assert.deepEqual(await gateways(), { Initech: "p-api", "Initech/Archive": "p-edge", Umbrella: "p-edge" });
    await undo();
    // One with the new name is there to join, and keeps its own.
    await rename("Globex", "Umbrella");
    await page.waitForSelector(header("Umbrella"));
    assert.deepEqual(await gateways(), { Umbrella: "p-edge", "Umbrella/Archive": "p-edge" });
    await undo();
    // One that stays behind goes on using the group's.
    await set("Globex/Archive", null);
    await file({ "p-edge": "Globex" });
    await rename("Globex", "Globex/EU");
    await page.waitForSelector(header("Globex/EU"));
    assert.deepEqual(await gateways(), { Globex: "p-api", "Globex/EU": "p-api", Umbrella: "p-edge" });
    await undo();
    await undo();
    await folders({ "Globex/Archive": null, Umbrella: null });
    assert.deepEqual(await gateways(), { Globex: "p-api" });
  });

  await t.test("spaces around a slash don't make another group", async () => {
    await file({ "p-edge": "Globex / Production" });
    await page.waitForSelector(header("Globex / Production"));
    await rename("Globex", "Initech");
    await page.waitForSelector(header("Initech"));
    assert.deepEqual(await groups(), { "p-db": "Initech", "p-edge": "Initech/Production", "p-cf": "Hooli" });
    assert.deepEqual(await gateways(), { Initech: "p-api" });
    await undo();
    await undo();
    assert.equal((await groups())["p-edge"], "Globex/Production");
  });

  await t.test("a new group with the old name starts without a gateway", async () => {
    await file({ "p-cf": "Acme" });
    await page.waitForSelector(header("Acme"));
    assert.equal(await shownGateway("p-cf"), NONE);
  });

  await t.test("renaming onto a group with its own gateway keeps that one", async () => {
    await inEditor("p-cf", (field) => field.select("p-edge"));
    assert.deepEqual(await gateways(), { Acme: "p-edge", Globex: "p-api" });
    await rename("Globex", "Acme");
    await page.waitForSelector(header("Globex"), { hidden: true });
    assert.deepEqual(await groups(), { "p-cf": "Acme", "p-db": "Acme", "p-edge": "Acme/Production" });
    assert.deepEqual(await gateways(), { Acme: "p-edge" });
    await undo();
    assert.deepEqual(await groups(), { "p-cf": "Acme", "p-db": "Globex", "p-edge": "Globex/Production" });
    assert.deepEqual(await gateways(), { Acme: "p-edge", Globex: "p-api" });
  });

  await t.test("a group emptied in the rail drops its gateway, and undo restores it", async () => {
    await menu(header("Acme"), "Ungroup servers");
    await page.waitForSelector(header("Acme"), { hidden: true });
    assert.deepEqual(await gateways(), { Globex: "p-api" });
    await undo();
    await page.waitForSelector(header("Acme"));
    assert.deepEqual(await gateways(), { Acme: "p-edge", Globex: "p-api" });
    // Globex/Production still uses Globex's gateway after Globex's own servers leave.
    await menu(header("Globex"), "Ungroup servers");
    await page.waitForSelector(header("Globex"), { hidden: true });
    assert.deepEqual(await gateways(), { Acme: "p-edge", Globex: "p-api" });
  });

  await t.test("so does one whose last server is deleted", async () => {
    await menu(row("p-cf"), "Delete…");
    await page.waitForSelector('[data-testid="confirm-dialog"]:focus-within');
    await page.evaluate(() => [...document.querySelectorAll('[data-testid="confirm-dialog"] button')].find((b) => b.textContent.trim() === "Delete").click());
    await page.waitForSelector(header("Acme"), { hidden: true });
    assert.deepEqual(await gateways(), { Globex: "p-api" });
  });

  await t.test("a rename that can't be saved says why and changes nothing", async () => {
    const before = await groups();
    const history = await demo(() => window.__demo.useConnections.getState().organizationHistory.length);
    await demo(async () => {
      const { ipc } = await import("/src/lib/ipc.ts");
      ipc.renameGroup = async () => { throw "Group settings could not be read"; };
    });
    await rename("Globex/Production", "Initech");
    await page.waitForFunction(() => document.querySelector("[data-rail-group] [role=alert]")?.textContent === "Group settings could not be read");
    await page.keyboard.press("Escape");
    await page.waitForSelector("[data-inline-rename]", { hidden: true });
    assert.deepEqual(await groups(), before);
    assert.equal(await demo(() => window.__demo.useConnections.getState().organizationHistory.length), history);
  });
}));
