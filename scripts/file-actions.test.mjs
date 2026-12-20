// File pane actions that depend on the keyboard, the connection and finished
// transfers, in the mock build: `node --test scripts/file-actions.test.mjs`.
// SHOT_DIR, when set, receives screenshots.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";

const SHOTS = process.env.SHOT_DIR;
const local = '[data-file-pane="local"]';
const remote = '[data-file-pane="remote"]';

test("file actions", { timeout: 120000 }, async (t) => {
  const executablePath = [
    process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome",
    "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((p) => p && existsSync(p));
  assert.ok(executablePath, "Install Chrome/Chromium or set CHROME_PATH");
  const server = await createServer({ mode: "mock", server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null } });
  let browser;
  try {
    await server.listen();
    browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"], defaultViewport: { width: 1280, height: 800 } });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`, { waitUntil: "networkidle0", timeout: 60000 });
    await page.waitForFunction(() => window.__demo?.useConnections.getState().profiles.length > 0);
    const demo = (fn, ...args) => page.evaluate(fn, ...args);
    const shot = async (name) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
    };
    const rowNamed = (pane, name) => page.evaluateHandle((pane, name) =>
      [...document.querySelectorAll(`${pane} [data-idx]`)].find((r) => r.dataset.path?.split(/[\\/]/).pop() === name), pane, name);
    const clickRow = async (pane, name, options) => (await rowNamed(pane, name)).click(options);
    const names = (pane) => page.$$eval(`${pane} [data-idx]`, (rows) => rows.map((r) => r.dataset.path.split(/[\\/]/).pop()));
    const selected = (pane) => page.$$eval(`${pane} [data-idx][aria-selected="true"]`, (rows) => rows.map((r) => r.dataset.path.split(/[\\/]/).pop()));
    const menuLabels = async () => {
      await page.waitForSelector('[role="menu"]');
      return page.$$eval('[role="menu"] [role="menuitem"]', (items) => items.map((i) => i.textContent.trim()));
    };
    const closeMenu = async () => {
      await page.keyboard.press("Escape");
      await page.waitForSelector('[role="menu"]', { hidden: true });
    };
    const shiftF10 = async () => {
      await page.keyboard.down("Shift");
      await page.keyboard.press("F10");
      await page.keyboard.up("Shift");
    };
    const connect = (id) => demo(async (id) => { await window.__demo.useConnections.getState().connect(id); }, id);
    const disconnectAll = () => demo(async () => {
      const c = window.__demo.useConnections.getState();
      for (const s of [...c.sessions]) await c.disconnect(s.sessionId);
    });
    const toasts = () => demo(() => window.__demo.useToasts.getState().toasts.map((t) => ({ title: t.title, message: t.message, action: t.action })));
    await demo(() => {
      window.__transferTick = 15;
      window.__demo.useSettings.getState().setBrowserLayout("dual");
    });
    await disconnectAll();
    await page.waitForSelector(`${local} [data-idx]`);
    // The drive's root only has folders.
    if (!(await names(local)).some((n) => /\.\w+$/.test(n))) {
      await clickRow(local, "Users", { count: 2 });
      await page.waitForFunction((local) => [...document.querySelectorAll(`${local} [data-idx]`)].some((r) => /\.\w+$/.test(r.dataset.path)), {}, local);
    }

    await t.test("before connecting, Upload and a drop say what is missing and keep the selection", async () => {
      const file = (await names(local)).find((n) => /\.\w+$/.test(n));
      await clickRow(local, file);
      const upload = () => page.$$eval(`${local} button`, (buttons) => buttons.find((b) => /^Upload 1/.test(b.textContent.trim())).click());
      await upload();
      await page.waitForFunction(() => window.__demo.useToasts.getState().toasts.some((t) => t.title === "Not connected"));
      const [notice] = (await toasts()).filter((t) => t.title === "Not connected");
      assert.match(notice.message, /upload this item/);
      assert.equal(notice.action.label, "Choose a server");
      assert.deepEqual(await selected(local), [file]);
      await shot("not-connected");
      await demo(() => window.__demo.useToasts.getState().toasts.forEach((t) => window.__demo.useToasts.getState().dismiss(t.id)));
      // The same for a drop on the empty server side.
      await demo((local, remote, file) => {
        const row = [...document.querySelectorAll(`${local} [data-idx]`)].find((r) => r.dataset.path.endsWith(file));
        const pane = document.querySelector(remote);
        const dataTransfer = new DataTransfer();
        row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
        for (const type of ["dragenter", "dragover", "drop"]) pane.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
        row.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer }));
      }, local, remote, file);
      await page.waitForFunction(() => window.__demo.useToasts.getState().toasts.some((t) => t.title === "Not connected"));
      assert.deepEqual(await selected(local), [file]);
      // The way forward lists the servers; picking one keeps folder and files.
      const folder = await page.$eval(local, (el) => el.dataset.filePath);
      await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Choose a server").click());
      await page.waitForFunction(() => document.querySelector('[role="listbox"] [role="option"]') && /Servers/i.test(document.body.innerText));
      await page.keyboard.type("web-edge");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => window.__demo.useConnections.getState().activeSessionId);
      await page.waitForSelector(`${remote} [data-idx]`);
      assert.equal(await page.$eval(local, (el) => el.dataset.filePath), folder);
      assert.deepEqual(await selected(local), [file]);
      await upload();
      await page.waitForFunction((file) => Object.values(window.__demo.useTransfers.getState().byId).some((t) => t.kind === "upload" && t.destination.endsWith(file)), {}, file);
    });

    await t.test("a finished upload appears, and neither pane loses its place", async () => {
      const file = (await names(local)).find((n) => /\.\w+$/.test(n));
      await page.waitForFunction((remote, file) => [...document.querySelectorAll(`${remote} [data-idx]`)].some((r) => r.dataset.path.endsWith(`/${file}`)), {}, remote, file);
      // Download something back while both sides have a selection and a filter.
      const sent = (await names(remote)).find((n) => /\.\w+$/.test(n) && n !== file);
      await clickRow(remote, sent);
      await page.type(`${remote} [data-pane-filter]`, sent.slice(0, 3));
      await clickRow(local, file);
      await demo((local) => { document.querySelector(local).__same = true; }, local);
      const listings = await demo(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        window.__listings = [];
        const real = ipc.browseDirectory;
        ipc.browseDirectory = (s, p) => { window.__listings.push(s); return real(s, p); };
        return typeof real;
      });
      assert.equal(listings, "function");
      await page.$$eval(`${remote} button`, (buttons) => buttons.find((b) => /^Download 1/.test(b.textContent.trim())).click());
      await page.waitForFunction((local, sent) => [...document.querySelectorAll(`${local} [data-idx]`)].some((r) => r.dataset.path.endsWith(sent)), {}, local, sent);
      assert.deepEqual(await selected(local), [file], "the destination keeps its selection");
      assert.deepEqual(await selected(remote), [sent]);
      assert.equal(await page.$eval(`${remote} [data-pane-filter]`, (i) => i.value), sent.slice(0, 3));
      assert.deepEqual([...new Set(await demo(() => window.__listings))], ["local"], "the source side is not listed again");
      assert.equal(await demo((local) => document.querySelector(local).__same, local), true);
      await page.$eval(`${remote} [title="Clear filter"]`, (b) => b.click());
    });

    await t.test("Shift+F10 and the menu key open the right-click menu of the selection", async () => {
      const all = await page.$$eval(`${remote} [data-idx]`, (rows) => rows.map((r) => r.dataset.path.split("/").pop()));
      const file = all.find((n) => /\.\w+$/.test(n));
      const folder = all.find((n) => !n.includes("."));
      assert.ok(file && folder, `a file and a folder in ${all}`);
      const compare = async (what, choose) => {
        const target = await choose();
        await clickRow(remote, target, { button: "right" });
        const mouse = await menuLabels();
        await closeMenu();
        await page.waitForFunction((remote) => document.activeElement === document.querySelector(remote), {}, remote);
        const before = await selected(remote);
        await shiftF10();
        assert.deepEqual(await menuLabels(), mouse, `${what}: Shift+F10`);
        if (what === "a folder") await shot("keyboard-menu");
        await closeMenu();
        assert.equal(await page.evaluate((remote) => document.activeElement === document.querySelector(remote), remote), true, `${what}: focus is back in the list`);
        assert.deepEqual(await selected(remote), before);
        await page.keyboard.press("ContextMenu");
        assert.deepEqual(await menuLabels(), mouse, `${what}: menu key`);
        assert.equal(await page.$$eval('[role="menu"]', (m) => m.length), 1);
        await closeMenu();
      };
      await compare("a file", async () => { await clickRow(remote, file); return file; });
      await compare("a folder", async () => { await clickRow(remote, folder); return folder; });
      await compare("several", async () => {
        await clickRow(remote, file);
        await page.keyboard.down("Control");
        await clickRow(remote, folder);
        await page.keyboard.up("Control");
        return folder;
      });
      assert.equal((await selected(remote)).length, 2);
      // Arrow keys still work from where the list was.
      await page.keyboard.press("ArrowDown");
      assert.equal((await selected(remote)).length, 1);
      // Nothing selected: the folder's own menu.
      await page.keyboard.press("Escape");
      await page.waitForFunction((remote) => !document.querySelector(`${remote} [aria-selected="true"]`), {}, remote);
      await shiftF10();
      const pane = await menuLabels();
      assert.ok(pane.some((l) => l.startsWith("New folder")) && pane.some((l) => l.startsWith("Refresh")), String(pane));
      assert.ok(!pane.some((l) => l.startsWith("Rename")));
      await closeMenu();
    });

    await t.test("a read-only web connection offers downloads and links; SFTP gets uploads back", async () => {
      await demo(async () => {
        const { ipc } = await import("/src/lib/ipc.ts");
        void ipc;
        window.__copied = [];
        navigator.clipboard.writeText = async (text) => { window.__copied.push(text); };
        await window.__demo.useConnections.getState().saveProfile({
          id: "p-http", name: "downloads", protocol: "http", host: "", port: 443, username: "", auth: { kind: "agent" }, endpoint: "https://files.example.com/pub/",
        });
        window.__demo.useTips.getState().reset();
      });
      await connect("p-http");
      await page.waitForSelector(`${remote} [data-read-only]`);
      await page.waitForFunction(() => /read-only/.test(document.querySelector('[data-tip="first-connect"]')?.textContent ?? ""));
      const buttons = (pane) => page.$$eval(`${pane} button`, (b) => b.map((x) => x.title || x.textContent.trim()));
      assert.ok(!(await buttons(remote)).some((b) => /^(New folder|Upload)/.test(b)), "no New folder or Upload in the toolbar");
      const file = (await names(remote)).find((n) => /\.\w+$/.test(n));
      await clickRow(remote, file, { button: "right" });
      const menu = await menuLabels();
      for (const gone of ["Rename", "Cut", "Delete", "Edit", "Paste", "Change permissions"]) assert.ok(!menu.some((l) => l.startsWith(gone)), `${gone} in ${menu}`);
      assert.match(menu[0], /^Download/);
      assert.ok(menu.includes("Copy link"));
      await shot("read-only-menu");
      await page.$$eval('[role="menu"] [role="menuitem"]', (items) => items.find((i) => i.textContent.trim() === "Copy link").click());
      const link = await demo(() => window.__copied.at(-1));
      assert.ok(link.startsWith("https://files.example.com/pub/") && link.endsWith(file), link);
      // Shortcuts explain instead of failing.
      await clickRow(remote, file);
      const before = await names(remote);
      for (const key of ["Delete", "F2"]) {
        await demo(() => window.__demo.useToasts.getState().toasts.forEach((t) => window.__demo.useToasts.getState().dismiss(t.id)));
        await page.keyboard.press(key);
        await page.waitForFunction(() => window.__demo.useToasts.getState().toasts.some((t) => /read-only/.test(t.title)));
        assert.equal(await page.$('[role="dialog"], [role="alertdialog"]'), null, key);
      }
      assert.deepEqual(await names(remote), before);
      // The local side says why it can't send anything there.
      await clickRow(local, (await names(local)).find((n) => /\.\w+$/.test(n)));
      const blocked = await page.$$eval(`${local} button`, (b) => { const u = b.find((x) => /^Upload 1/.test(x.textContent.trim())); return { disabled: u.disabled, title: u.title }; });
      assert.equal(blocked.disabled, true);
      assert.match(blocked.title, /downloads is read-only/);
      // Single view, then a server that takes uploads.
      await demo(() => window.__demo.useSettings.getState().setBrowserLayout("single"));
      await page.waitForSelector(`${remote} [data-read-only]`);
      assert.ok(!(await buttons(remote)).some((b) => /^Upload/.test(b)));
      await shot("read-only-single");
      await connect("p-edge");
      await page.waitForFunction((remote) => [...document.querySelectorAll(`${remote} button`)].some((b) => /^Upload/.test(b.title || b.textContent.trim())), {}, remote);
      assert.equal(await page.$(`${remote} [data-read-only]`), null);
      assert.match(await page.$eval('[data-tip="first-connect"]', (e) => e.textContent), /upload/);
    });

    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
