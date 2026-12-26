// The compact server list with a real mouse and keyboard, in the mock app:
// `node --test scripts/server-list.test.mjs`. The rules for folders and drops
// have their own tests in server-tree.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { withMockApp } from "./fixtures/mock-app.mjs";

const START = ["edge", "scratch", "Acme/", "  Production/", "    web-1", "    web-2", "    db-1", "  Staging/", "    stage", "  media",
  "Northwind/", "  Production/", "    api-1", "    api-2", "  legacy", "Homelab/", "  nas"];

test("the compact server list", { timeout: 300_000 }, (t) => withMockApp(puppeteer, async ({ page, demo, shot, fill }) => {
  page.setDefaultTimeout(20_000);
  const row = (key) => `[data-row="${key}"]`;
  /** The list after the last action: rows, bottom line, what is saved. */
  let now;
  const look = async () => (now = await demo(() => window.listTest.look()));
  const fresh = async () => {
    await demo(() => window.listTest.reset());
    await look();
  };
  /** Until `n` servers are connected. */
  const sessions = async (n) => {
    await page.waitForFunction((n) => window.__demo.useConnections.getState().sessions.length === n, {}, n);
    await look();
  };
  /** `part` is how far down the row, `dx` how far in. */
  const spot = (key, part = 0.5, dx = 60) => [now.rows[key].x + dx, now.rows[key].y + now.rows[key].height * part];
  const click = async (key, options) => {
    await page.mouse.click(...spot(key), options);
    await look();
  };
  const press = async (key, ...held) => {
    for (const k of held) await page.keyboard.down(k);
    await page.keyboard.press(key);
    for (const k of held) await page.keyboard.up(k);
    await look();
  };
  const type = async (text) => {
    await page.keyboard.sendCharacter(text);
    await look();
  };
  /** Pick a row up and hold it over another one, or over a point. */
  const carry = async (key, to, { part, dx } = {}) => {
    const [x, y] = spot(key);
    const target = Array.isArray(to) ? to : spot(to, part, dx);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 3, y + 9);
    await page.mouse.move(...target, { steps: 2 });
    await look();
  };
  const letGo = async () => {
    await page.mouse.up();
    await look();
  };
  /** Drag a row onto another one. Returns what the label at the pointer said. */
  const drag = async (...args) => {
    await carry(...args);
    const { pill } = now;
    await letGo();
    return pill;
  };
  /** An item of a row's menu. */
  const choose = async (key, label) => {
    await page.mouse.click(...spot(key), { button: "right" });
    await page.waitForSelector("[role=menu]");
    await demo((label) => {
      const items = [...document.querySelectorAll("[role=menu] button")];
      const item = items.find((b) => b.innerText.split("\n")[0].trim() === label);
      if (!item) throw Error(`No "${label}" in the menu: ${items.map((b) => b.innerText).join(" | ")}`);
      item.click();
    }, label);
    await look();
  };
  /** Until the app says this somewhere. */
  const says = (text) => page.waitForFunction((text) => document.body.innerText.includes(text), {}, text);
  await look();

  await t.test("one line per server, folders inside folders", async () => {
    assert.equal(await demo(() => window.listTest.listByDefault), "classic", "nobody is moved to the new list");
    assert.deepEqual(now.tree, START);
    assert.deepEqual([...new Set(Object.values(now.rows).map((r) => r.height))], [24], "drops are worked out from the row height");
    assert.match(now.rows["/Acme"].text, /5/, "a folder counts the servers in the folders inside it");
    assert.match(now.rows["/Acme/Production"].text, /prod/);
    assert.doesNotMatch(now.rows["/Northwind/Production"].text, /prod/, "the mark is a setting, not the name");
    assert.equal(now.foot, "11 servers");
    await page.mouse.move(...spot("edge"));
    await look();
    assert.equal(now.foot, "deploy@198.51.100.7SFTP", "the address is in the bottom line");
    await shot("server-list");
  });

  await t.test("one click selects, the second one connects", async () => {
    await click("web-1");
    assert.deepEqual([now.picked, now.connects], [["web-1"], []]);
    await click("web-1", { clickCount: 2 });
    await sessions(1);
    await page.mouse.move(...spot("api-1"));
    await page.click(`${row("api-1")} [data-act=connect]`);
    await sessions(2);
    assert.deepEqual(now.connects, ["web-1", "api-1"]);
    assert.deepEqual(now.open, ["local", "web-1", "api-1*"]);
    assert.equal(await page.$("[data-production]"), null);
    // Open servers switch with one click, from either place.
    await click("web-1");
    assert.deepEqual(now.open, ["local", "web-1*", "api-1"]);
    assert.ok(await page.$("[data-production]"), "the server in front is marked as production");
    await page.click('[data-open-row="api-1"] button');
    await look();
    assert.deepEqual(now.open, ["local", "web-1", "api-1*"]);
    await page.hover('[data-open-row="api-1"]');
    await page.click('[aria-label="Disconnect api-1"]');
    await sessions(1);
    assert.deepEqual(now.open, ["local", "web-1*"]);
    assert.deepEqual(now.connects, ["web-1", "api-1"], "nothing connected twice");
  });

  await t.test("dragging: into a folder, between rows, several at once, a whole folder", async () => {
    await fresh();
    assert.equal(await drag("edge", "/Northwind"), "edge to Northwind");
    assert.equal(now.group.edge, "Northwind");
    assert.match(now.foot, /^Moved edge to Northwind/);
    assert.equal(await drag("legacy", "web-2", { part: 0.2 }), "legacy to Acme / Production");
    assert.match(now.foot, /^Moved legacy to Production\. Now production/);
    assert.deepEqual(now.tree.slice(1, 6), ["Acme/", "  Production/", "    web-1", "    legacy", "    web-2"]);

    await click("api-1");
    await page.keyboard.down("Control");
    await click("scratch");
    await page.keyboard.up("Control");
    assert.equal(await drag("scratch", "/Homelab"), "2 servers to Homelab");
    assert.deepEqual([now.group.scratch, now.group["api-1"]], ["Homelab", "Homelab"]);

    // How far in the pointer is says which level the line is on.
    assert.equal(await drag("/Acme/Staging", "/Northwind", { part: 0.1, dx: 12 }), "Staging (1) to the top level");
    assert.equal(now.group.stage, "Staging");
    assert.equal(now.saves, 4, "one save for each drop");

    await drag("/Acme", "/Homelab");
    assert.equal(now.group["web-1"], "Homelab/Acme/Production");
    assert.deepEqual(now.folders, { "Homelab/Acme/Production": { production: true } }, "the mark goes along");
    await drag("/Northwind", "/Homelab");
    assert.deepEqual(now.gateways, { "Homelab/Northwind": "edge" }, "and so does the SSH gateway");
  });

  await t.test("a drag can be called off, and a folder never lands inside itself", async () => {
    await fresh();
    await carry("nas", "/Acme");
    assert.equal(now.pill, "nas to Acme");
    await press("Escape");
    assert.equal(now.pill, "");
    await letGo();
    await drag("nas", [700, 400]);
    await drag("/Acme", "/Acme/Staging");
    assert.deepEqual([now.tree, now.saves], [START, 0]);
    assert.equal(await demo(() => document.body.style.userSelect), "");
  });

  await t.test("a closed folder opens for a drag, and closes again if nothing lands in it", async () => {
    await click("/Northwind");
    assert.ok(now.tree.includes("-Northwind/"));
    await carry("scratch", "/Northwind");
    await page.waitForSelector(row("api-1"));
    await press("Escape");
    await letGo();
    assert.ok(now.tree.includes("-Northwind/"));
    await click("/Northwind");
    assert.deepEqual(now.tree, START);
  });

  await t.test("undo, from the note and from the keyboard", async () => {
    await drag("/Acme", "/Homelab");
    await drag("edge", "/Northwind");
    await demo(() => [...document.querySelectorAll("[data-server-list-foot] button")].find((b) => b.textContent === "Undo").click());
    await look();
    assert.deepEqual([now.group.edge, now.group["web-1"]], [undefined, "Homelab/Acme/Production"]);
    await page.focus("[role=tree]");
    await press("z", "Control");
    assert.deepEqual(now.tree, START);
    assert.deepEqual(now.folders, { "Acme/Production": { production: true } });
  });

  await t.test("a change that cannot be saved is taken back", async () => {
    await demo(() => { window.listTest.failSave = true; });
    await drag("edge", "/Acme");
    await says("Couldn't save the server list");
    assert.deepEqual([now.tree, now.undoable], [START, 0]);
    await demo(() => { window.listTest.failSave = false; });
  });

  await t.test("the keyboard does all of it", async () => {
    await click("scratch");
    await press("ArrowDown");
    assert.equal(now.cursor, "/Acme");
    await press("ArrowLeft");
    assert.ok(now.tree.includes("-Acme/"));
    await press("ArrowRight");
    await press("ArrowRight");
    assert.equal(now.cursor, "/Acme/Production");
    await press("ArrowDown");
    await press("ArrowDown", "Shift");
    assert.deepEqual(now.picked, ["web-1", "web-2"]);
    await press("ArrowDown", "Alt");
    assert.deepEqual(now.tree.slice(4, 7), ["    db-1", "    web-1", "    web-2"]);
    await press("ArrowUp", "Alt");
    assert.deepEqual(now.tree, START);
    await press("Home");
    assert.equal(now.cursor, "edge");
    await press("F2");
    await type("edge-9");
    await press("Enter");
    await page.waitForFunction(() => document.activeElement.getAttribute("role") === "tree");
    await look();
    assert.equal(now.tree[0], "edge-9");
    await press("Enter");
    await sessions(1);
    await press("Delete");
    await says("Delete “edge-9”");
    await press("Escape");
    assert.ok(now.rows.edge, "Escape keeps it");
  });

  await t.test("the filter keeps what holds the words, and Enter connects the best match", async () => {
    await fresh();
    await press("/");
    assert.ok(await demo(() => document.activeElement.matches("[data-server-filter]")));
    await type("acme");
    assert.deepEqual(now.tree, START.slice(2, 10), "scratch.example.com has a, c, m and e too, but not acme");
    await press("Escape");
    await type("ftp");
    assert.deepEqual(now.tree, ["Northwind/", "  legacy"], "SFTP is not FTP");
    await press("Escape");
    await type("prod api");
    assert.deepEqual(now.tree, ["Northwind/", "  Production/", "    api-1", "    api-2"]);
    assert.equal(await page.$$eval("[role=tree] mark", (marks) => marks.map((m) => m.textContent).join()), "Prod,api,api");
    await press("ArrowDown");
    await press("Enter");
    await sessions(1);
    assert.deepEqual(now.connects, ["api-2"]);
    assert.equal(await page.$eval("[data-server-filter]", (e) => e.value), "");
    assert.deepEqual(now.tree, START);
    await fill("[data-server-filter]", "zzz");
    await says("No server matches the filter");
    await press("Escape");
    assert.deepEqual(now.tree, START);
  });

  await t.test("folders: new, production, renamed, removed", async () => {
    await fresh();
    // Left by folders that are gone. The next ones with these names don't get them.
    await demo(async () => {
      const { ipc } = await import("/src/lib/ipc.ts");
      for (const path of ["Acme/Backups", "Contoso"]) await ipc.setGroupGateway(path, "scratch");
    });
    await choose("/Acme", "New folder inside");
    await type("Staging");
    await press("Enter");
    await says("There is already a folder named “Staging” here");
    await press("a", "Control");
    await type("Backups");
    await press("Enter");
    await page.waitForSelector(row("/Acme/Backups"));
    await look();
    await choose("/Acme/Backups", "Mark as production");
    assert.match(now.rows["/Acme/Backups"].text, /prod/);

    await choose("/Northwind", "Mark as production");
    await choose("/Northwind/Production", "Not production");
    assert.match(now.rows["/Northwind/Production"].text, /not prod/);
    await click("/Northwind");
    await press("F2");
    await type("Contoso");
    await press("Enter");
    await page.waitForSelector(row("/Contoso"));
    await look();
    assert.equal(now.group["api-1"], "Contoso/Production");
    assert.deepEqual(now.gateways, { Contoso: "edge" });
    assert.deepEqual([now.folders.Contoso, now.folders["Contoso/Production"], now.folders.Northwind], [{ production: true }, { production: false }, undefined]);
    assert.ok(now.tree.includes("-Contoso/"), "a closed folder stays closed under its new name");

    await choose("/Acme", "Remove folder");
    assert.deepEqual(now.tree.slice(2), ["Production/", "  web-1", "  web-2", "  db-1", "Staging/", "  stage", "media", "Backups/", "-Contoso/", "Homelab/", "  nas"]);
    assert.equal(now.folders.Production.production, true, "what was in it keeps its mark");
  });

  await t.test("a folder outlives its last server", async () => {
    await click("nas");
    await press("Delete");
    await says("Delete “nas”");
    await demo(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Delete").click());
    await page.waitForSelector(row("nas"), { hidden: true });
    await look();
    assert.equal(now.tree.at(-1), "Homelab/");
  });

  await t.test("a restart shows the same list, and only a start connects by itself", async () => {
    await click("/Contoso"); // Open: the mock app forgets which ones were closed.
    const { tree } = now;
    await demo(async () => {
      const { profiles, saveProfile } = window.__demo.useConnections.getState();
      await saveProfile({ ...profiles.find((p) => p.id === "edge"), autoConnect: true });
    });
    await page.reload();
    await page.waitForSelector(row("edge"));
    await sessions(1);
    assert.deepEqual([now.tree, now.connects], [tree, ["edge"]]);
    assert.match(now.rows["/Backups"].text, /prod/, "an empty folder is kept, with its mark");

    // Whatever takes the list off the screen and puts one back doesn't.
    await demo(() => { const s = window.__demo.useConnections.getState(); return s.disconnect(s.sessions[0].sessionId); });
    const show = async (settings, selector) => {
      await demo((settings) => window.__demo.useSettings.setState(settings), settings);
      await page.waitForSelector(selector);
    };
    await show({ serverList: "classic", railExpanded: true }, '[data-rail-profile-id="edge"]');
    assert.equal(await page.$("[data-server-list]"), null);
    await show({ serverList: "compact" }, row("edge"));
    for (const zen of [true, false]) {
      await demo((zen) => window.__demo.useLayout.getState().setZen(zen), zen);
      await page.waitForSelector("[data-server-list]", { hidden: zen, visible: !zen });
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    await look();
    assert.deepEqual([now.tree, now.connects, now.sessions], [tree, ["edge"], 0]);
  });

  await t.test("a sorted view only files into folders", async () => {
    await fresh();
    await demo(() => window.__demo.useSettings.setState({ railSort: "za" }));
    await look();
    assert.deepEqual(now.tree.slice(0, 4), ["scratch", "edge", "Northwind/", "  legacy"]);
    await carry("scratch", "nas", { part: 0.1 });
    assert.equal(await page.$("[data-drop-line]"), null);
    await letGo();
    assert.equal(now.group.scratch, "Homelab");
  });

  await t.test('hidden with Ctrl+\\, and back with it, the arrow or "/"', async () => {
    const hidden = (hidden) => page.waitForSelector("[data-server-list]", { hidden, visible: !hidden });
    await press("\\", "Control");
    await hidden(true);
    await page.click("[data-show-server-list]");
    await hidden(false);
    await page.click('[aria-label="Hide the server list"]');
    await hidden(true);
    await press("/");
    await hidden(false);
    await page.waitForFunction(() => document.activeElement.matches("[data-server-filter]"));
  });
}, { width: 1100, height: 900 }, "/scripts/fixtures/server-list.html"));
