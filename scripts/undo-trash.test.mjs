// Trash for local deletes and undo / redo in the file panes (Plan 38), driven
// through the mock build (no Rust): `node --test scripts/undo-trash.test.mjs`.
//
// Starts `vite --mode mock` on UNDO_PORT (default 1437) unless FARO_URL points
// at one already running. Screenshots go to SHOT_DIR (default
// .shots/plan38).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.UNDO_PORT || 1437);
const URL = process.env.FARO_URL || `http://127.0.0.1:${PORT}/`;
const SHOTS = process.env.SHOT_DIR || path.join(ROOT, ".shots", "plan38");
const isWin = process.platform === "win32";

const CHROME = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));

async function waitForServer(url, ms = 90_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`mock server never came up at ${url}`);
}

test("trash and undo in the app", { timeout: 300_000, skip: !CHROME && "no Chrome/Edge" }, async (t) => {
  let server;
  if (!process.env.FARO_URL) {
    server = spawn("npx", ["vite", "--mode", "mock", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
      cwd: ROOT,
      shell: true,
      stdio: "ignore",
      detached: !isWin,
      env: { ...process.env, VITE_UI_LOCALE: "en" },
    });
  }
  let browser;
  try {
    await waitForServer(URL);
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      defaultViewport: { width: 1440, height: 900 },
      args: ["--hide-scrollbars", "--no-sandbox"],
    });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    for (let i = 0; i < 5; i++) {
      await page.goto(URL, { waitUntil: "networkidle0" });
      if (await page.waitForFunction(() => !!window.__demo, { timeout: 15_000 }).then(() => true, () => false)) break;
    }
    const shot = async (name) => {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
    };
    const demo = (fn, ...args) => page.evaluate(fn, ...args);
    const bin = await page.evaluate(() => (/win/i.test(navigator.platform || navigator.userAgent) ? "the Recycle Bin" : "the Trash"));
    await demo(() => {
      window.__demo.useSettings.getState().setRailExpanded(true);
      window.__demo.useLayout.getState().closeDialog?.();
      window.__demo.useSettings.getState().setPaneViewMode?.("details");
      window.__demo.useSettings.getState().setConfirmTrash(false);
    });
    await demo(() => window.__demo.focusProfile("p-api"));
    await demo(() => window.__demo.useSettings.getState().setBrowserLayout("dual"));

    const chord = async (key, ...mods) => {
      for (const m of mods) await page.keyboard.down(m);
      await page.keyboard.press(key);
      for (const m of [...mods].reverse()) await page.keyboard.up(m);
    };
    const clearToasts = () => demo(() => window.__demo.useToasts.setState({ toasts: [] }));
    const toast = (text) => page.waitForFunction((t) => document.body.innerText.includes(t), { timeout: 5000 }, text);
    const dialogTitle = () => page.$eval('[role="dialog"] [id]', (e) => e.textContent);

    // ---- local pane: the trash --------------------------------------------
    const local = '[data-file-pane][data-file-session="local"]';
    await page.waitForSelector(`${local} [data-idx="0"]`);
    const notes = `${local} [data-path$="notes.txt"]`;
    const budget = `${local} [data-path$="budget.xlsx"]`;
    if (!(await page.$(notes))) await page.click(`${local} [data-idx="0"]`, { clickCount: 2 });
    await page.waitForSelector(notes);

    await t.test("Delete moves a local file to the trash at once, the toast's Undo brings it back", async () => {
      await clearToasts();
      await page.click(notes);
      await page.keyboard.press("Delete");
      await page.waitForSelector(notes, { hidden: true });
      assert.equal(await page.$('[role="dialog"]'), null, "no confirm while 'Ask before moving to the trash' is off");
      await toast(`Moved notes.txt to ${bin}`);
      await shot("trash-toast-with-undo");
      const [undoBtn] = await page.$$eval("button", (bs) => bs.map((b, i) => [b.textContent, i]).filter(([t]) => t === "Undo"));
      assert.ok(undoBtn, "the toast has an Undo button");
      const buttons = await page.$$("button");
      await buttons[undoBtn[1]].click();
      await page.waitForSelector(notes);
      await toast(`Restored notes.txt from ${bin}`);
    });

    await t.test("Ctrl+Z restores, Ctrl+Shift+Z and Ctrl+Y trash again", async () => {
      await page.click(budget);
      await page.keyboard.press("Delete");
      await page.waitForSelector(budget, { hidden: true });
      await page.focus(local);
      await chord("KeyZ", "Control");
      await page.waitForSelector(budget);
      await chord("KeyZ", "Control", "Shift");
      await page.waitForSelector(budget, { hidden: true });
      await toast(`Redid move budget.xlsx to ${bin}`);
      await chord("KeyZ", "Control");
      await page.waitForSelector(budget);
      await chord("KeyY", "Control");
      await page.waitForSelector(budget, { hidden: true });
      await chord("KeyZ", "Control");
      await page.waitForSelector(budget);
    });

    await t.test("Shift+Delete asks, then deletes permanently", async () => {
      await page.click(budget);
      await chord("Delete", "Shift");
      await page.waitForSelector('[role="dialog"]:focus-within', { visible: true });
      assert.equal(await dialogTitle(), "Delete this file?");
      assert.match(await page.$eval('[role="dialog"]', (e) => e.textContent), /permanently deleted/);
      await shot("shift-delete-permanent-confirm");
      await page.keyboard.press("Escape");
      await page.waitForSelector('[role="dialog"]', { hidden: true });
    });

    await t.test("the row menu offers Delete and Delete permanently on this computer", async () => {
      await page.click(budget, { button: "right" });
      await page.waitForSelector('[role="menu"]');
      const labels = await page.$$eval('[role="menu"] [role="menuitem"]', (b) => b.map((x) => x.textContent));
      assert.ok(labels.includes("DeleteDelete"), labels.join("|"));
      assert.ok(labels.includes("Delete permanentlyShift+Delete"), labels.join("|"));
      await page.keyboard.press("Escape");
    });

    await t.test("with the setting on, Delete asks to move to the trash", async () => {
      await demo(() => window.__demo.useSettings.getState().setConfirmTrash(true));
      await page.click(budget);
      await page.keyboard.press("Delete");
      await page.waitForSelector('[role="dialog"]');
      assert.equal(await dialogTitle(), `Move this file to ${bin}?`);
      await shot("confirm-move-to-trash");
      const btns = await page.$$('[role="dialog"] button');
      const texts = await Promise.all(btns.map((b) => b.evaluate((x) => x.textContent)));
      await btns[texts.indexOf("Move to trash")].click();
      await page.waitForSelector(budget, { hidden: true });
      await page.focus(local);
      await chord("KeyZ", "Control");
      await page.waitForSelector(budget);
      await demo(() => window.__demo.useSettings.getState().setConfirmTrash(false));
    });

    await t.test("a drive with no trash asks before a permanent delete", async () => {
      await demo(() => (window.__trashUnavailable = "budget"));
      await page.click(budget);
      await page.keyboard.press("Delete");
      await page.waitForSelector('[role="dialog"]:focus-within', { visible: true });
      assert.match(await page.$eval('[role="dialog"]', (e) => e.textContent), new RegExp(`can't go to ${bin} on this drive`));
      assert.ok(await page.$(budget), "nothing deleted before the answer");
      await page.keyboard.press("Escape");
      await page.waitForSelector('[role="dialog"]', { hidden: true });
      await demo(() => (window.__trashUnavailable = undefined));
    });

    await t.test("partial Undo names the file that needs manual recovery", async () => {
      await clearToasts();
      await demo(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        const trash = ipc.trashPaths;
        ipc.trashPaths = async (...args) => {
          ipc.trashPaths = trash;
          const rows = await trash(...args);
          return rows.map(r => r.path.endsWith("budget.xlsx") ? { ...r, restore: null } : r);
        };
      });
      await page.click(notes);
      await page.keyboard.down("Control");
      await page.click(budget);
      await page.keyboard.up("Control");
      await page.keyboard.press("Delete");
      await toast("Undo (1 of 2)");
      await page.evaluate(() => [...document.querySelectorAll("button")]
        .find(b => b.textContent.trim() === "Undo (1 of 2)").click());
      await page.waitForSelector(notes);
      assert.equal(await page.$(budget), null);
      await toast("Restored 1 of 2 items");
      const result = await demo(() => window.__demo.useToasts.getState().toasts.at(-1));
      assert.ok(result.message.includes(bin));
      assert.match(result.message, /budget\.xlsx/);
      assert.doesNotMatch(result.message, /notes\.txt/);
    });

    // ---- remote pane: undo for rename, move, new folder ---------------------
    const DIR = "/var/www/api";
    const remote = `[data-file-pane][data-file-path="${DIR}"]`;
    const row = (name, dir = DIR) => `[data-file-pane] [data-path="${dir}/${name}"]`;

    await t.test("Undo a remote folder copy defaults to Keep and names the permanent deletion", async () => {
      await page.click(row("logs"));
      await chord("KeyC", "Control");
      await chord("KeyV", "Control");
      const copy = row("logs (2)");
      await page.waitForSelector(copy);
      await page.focus(remote);
      await chord("KeyZ", "Control");
      await page.waitForFunction(() => document.querySelector('[role="dialog"] button:focus')?.textContent === "Keep");
      assert.match(await page.$eval('[role="dialog"]', (e) => e.textContent), /\/var\/www\/api\/logs \(2\)/);
      await page.keyboard.press("Enter");
      await page.waitForSelector('[role="dialog"]', { hidden: true });
      assert.ok(await page.$(copy), "Keep leaves the copy in place");
      await page.focus(remote);
      await chord("KeyZ", "Control");
      await page.waitForSelector('[role="dialog"]');
      await page.$$eval('[role="dialog"] button', (bs) => bs.find((b) => b.textContent === "Delete permanently").click());
      await page.waitForSelector(copy, { hidden: true });
      assert.ok(await page.$(row("logs")), "the original folder remains");
    });

    await t.test("rename: Ctrl+Z puts the old name back, Ctrl+Shift+Z renames again", async () => {
      await page.click(row("server.js"));
      await page.keyboard.press("F2");
      await page.waitForSelector(`${remote} input[data-inline-rename]`);
      await page.$eval(`${remote} input[data-inline-rename]`, (i) => i.select());
      await page.keyboard.type("app.js");
      await page.keyboard.press("Enter");
      await page.waitForSelector(row("app.js"));
      await toast("Renamed server.js to app.js");
      await page.focus(remote);
      await chord("KeyZ", "Control");
      await page.waitForSelector(row("server.js"));
      await toast("Undid rename server.js → app.js");
      await chord("KeyZ", "Control", "Shift");
      await page.waitForSelector(row("app.js"));
      await chord("KeyZ", "Control");
      await page.waitForSelector(row("server.js"));
    });

    await t.test("a two-item move into a folder is undone in one step", async () => {
      await page.click(row("package.json"));
      await page.keyboard.down("Control");
      await page.click(row("README.md"));
      await page.keyboard.up("Control");
      await chord("KeyX", "Control");
      await page.click(row("logs"));
      await chord("KeyV", "Control");
      await page.waitForSelector(row("package.json"), { hidden: true });
      await page.waitForSelector(row("README.md"), { hidden: true });
      await page.focus(remote);
      await chord("KeyZ", "Control");
      await page.waitForSelector(row("package.json"));
      await page.waitForSelector(row("README.md"));
      await toast("Undid move 2 items to logs");
    });

    await t.test("the background menu names what Undo and Redo will do", async () => {
      const box = await page.$eval(remote, (e) => {
        const r = e.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.bottom - 20 };
      });
      await page.mouse.click(box.x, box.y, { button: "right" });
      await page.waitForSelector('[role="menu"]');
      const labels = await page.$$eval('[role="menu"] [role="menuitem"]', (b) => b.map((x) => x.textContent));
      assert.ok(labels.some((l) => l.startsWith("Redo move 2 items to logs")), labels.join("|"));
      // The move cleared the older redo; nothing is left to undo.
      assert.ok(!labels.some((l) => l.startsWith("Undo ")), labels.join("|"));
      await shot("background-menu-undo-redo");
      await page.keyboard.press("Escape");
    });

    await t.test("the palette lists the redo by name and runs it", async () => {
      const COMBO = '[aria-label="Command palette"] [role="combobox"]';
      await demo(() => window.__demo.useLayout.getState().setPaletteOpen(true));
      await page.waitForSelector(COMBO);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await page.focus(COMBO);
      await page.keyboard.type("redo");
      await sleep(150);
      await page.waitForFunction(() => document.body.innerText.includes("Redo: move 2 items to logs"), { timeout: 5000 });
      await shot("palette-redo");
      await page.keyboard.press("Enter");
      await page.waitForSelector(row("package.json"), { hidden: true });
      await toast("Redid move 2 items to logs");
    });

    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    if (server) {
      if (isWin) spawn("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" });
      else try { process.kill(-server.pid, "SIGKILL"); } catch {}
    }
  }
});
