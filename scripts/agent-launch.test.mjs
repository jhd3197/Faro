// "Open an AI agent on this server": the terminal's shell menu lists the
// agents installed on this computer, a connection agents can't reach yet asks
// first, and the agent opens in a local tab that is left out of the saved
// workspace. Driven through the mock build (no Rust):
// `node --test scripts/agent-launch.test.mjs`.
//
// Starts `vite --mode mock` on AGENT_LAUNCH_PORT (default 1446) unless
// FARO_URL points at one already running.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.AGENT_LAUNCH_PORT || 1446);
const URL = process.env.FARO_URL || `http://127.0.0.1:${PORT}/`;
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

test("opening an AI agent on a connection", { timeout: 300_000, skip: !CHROME && "no Chrome/Edge" }, async (t) => {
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
    await page.waitForFunction(() => !!window.__demo.useConnections.getState().activeSessionId, { timeout: 15_000 });
    const demo = (fn, ...a) => page.evaluate(fn, ...a);
    const sid = await demo(() => window.__demo.useConnections.getState().activeSessionId);
    await demo(() => window.__demo.useLayout.getState().setTerminalOpen(true));
    await page.waitForSelector("[data-term-new-tab-menu]");

    // The dock is still settling right after it opens, and a click then can
    // be swallowed: try again until the menu is up.
    const openMenu = async () => {
      for (let i = 0; i < 10; i++) {
        await page.click("[data-term-new-tab-menu]");
        if (await page.waitForSelector('[role="menuitem"]', { timeout: 2_000 }).then(() => true, () => false)) break;
      }
      await page.waitForSelector('[role="menuitem"]', { timeout: 2_000 });
      await sleep(150);
      return page.$$eval('[role="menuitem"]', (els) => els.map((e) => e.textContent.trim()));
    };
    const pick = async (label) => {
      const items = await page.$$('[role="menuitem"]');
      for (const item of items) {
        if ((await item.evaluate((e) => e.textContent.trim())) === label) return item.click();
      }
      throw new Error(`no menu item "${label}"`);
    };
    // A pick made while the menu is still animating in can be lost: open it
    // again until the confirm dialog shows.
    const pickUntilDialog = async (label) => {
      for (let i = 0; i < 5; i++) {
        await openMenu();
        await pick(label);
        if (await page.waitForSelector('[data-testid="confirm-dialog"]', { timeout: 3_000 }).then(() => true, () => false)) return;
        await page.keyboard.press("Escape");
      }
      await page.waitForSelector('[data-testid="confirm-dialog"]', { timeout: 3_000 });
    };
    const agentTabs = () =>
      demo(() =>
        window.__demo.useTerminals
          .getState()
          .tabs.filter((x) => x.shell?.startsWith("agent:"))
          .map((x) => ({ title: x.title, shell: x.shell, sessionId: x.sessionId }))
      );

    await t.test("the menu lists installed agents only", async () => {
      const labels = await openMenu();
      assert.ok(labels.includes("Claude Code on this server"), labels.join(" | "));
      assert.ok(labels.includes("Codex CLI on this server"), labels.join(" | "));
      assert.ok(!labels.some((l) => l.startsWith("Gemini")), "Gemini is not installed in the mock");
      await page.keyboard.press("Escape");
    });

    await t.test("a connection without agent access asks first; No opens nothing", async () => {
      await demo((id) => window.__demo.useBridge.getState().setSessionAccess(id, false), sid);
      await pickUntilDialog("Claude Code on this server");
      const text = await page.$eval('[data-testid="confirm-dialog"]', (e) => e.textContent);
      assert.match(text, /Open Claude Code on /);
      assert.match(text, /Nothing is installed on the server/);
      // useDialog moves focus on the next frame. Until then Escape goes
      // to the previous control instead of the confirmation.
      await page.waitForSelector('[data-testid="confirm-dialog"]:focus-within', { visible: true, timeout: 5_000 });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="confirm-dialog"]', { hidden: true, timeout: 5_000 });
      assert.deepEqual(await agentTabs(), []);
      const allowed = await demo((id) => window.__demo.useBridge.getState().status.enabledSessions.includes(id), sid);
      assert.equal(allowed, false, "declining leaves agent access off");
    });

    await t.test("Yes allows the connection and opens the agent in a local tab", async () => {
      await pickUntilDialog("Claude Code on this server");
      const buttons = await page.$$('[data-testid="confirm-dialog"] button');
      for (const b of buttons) {
        if ((await b.evaluate((e) => e.textContent.trim())) === "Open agent") await b.click();
      }
      await page.waitForFunction(
        () => window.__demo.useTerminals.getState().tabs.some((x) => x.shell?.startsWith("agent:")),
        { timeout: 5_000 }
      );
      const tabs = await agentTabs();
      assert.equal(tabs.length, 1);
      assert.equal(tabs[0].shell, `agent:claude:${sid}`);
      assert.equal(tabs[0].sessionId, "local");
      assert.match(tabs[0].title, /^Claude Code · /);
      const allowed = await demo((id) => window.__demo.useBridge.getState().status.enabledSessions.includes(id), sid);
      assert.equal(allowed, true);
    });

    await t.test("an allowed connection opens straight away", async () => {
      await openMenu();
      await pick("Codex CLI on this server");
      await sleep(400);
      assert.equal(await page.$('[data-testid="confirm-dialog"]'), null);
      const tabs = await agentTabs();
      assert.deepEqual(tabs.map((x) => x.shell), [`agent:claude:${sid}`, `agent:codex:${sid}`]);
    });

    await t.test("the connection's menu has an AI agent group", async () => {
      const pid = await demo(
        (id) => window.__demo.useConnections.getState().sessions.find((s) => s.sessionId === id).profileId,
        sid
      );
      await page.click(`[data-rail-profile-id="${pid}"] button`, { button: "right" });
      await page.waitForSelector('[role="menuitem"]');
      await pick("AI agents");
      await page.waitForFunction(
        () => [...document.querySelectorAll('[role="menuitem"]')].some((e) => e.textContent.trim() === "Agent access…"),
        { timeout: 3_000 }
      );
      const labels = await page.$$eval('[role="menuitem"]', (els) => els.map((e) => e.textContent.trim()));
      for (const want of ["Claude Code", "Codex CLI", "Get Gemini CLI…", "Agent access…"]) {
        assert.ok(labels.includes(want), `${want} in ${labels.join(" | ")}`);
      }

      // From there, a connection agents can't reach asks what the agent may do.
      await demo((id) => window.__demo.useBridge.getState().setSessionAccess(id, false), sid);
      await pick("Claude Code");
      await page.waitForSelector('[data-testid="confirm-dialog"]');
      await page.click('[data-agent-access="read"]');
      for (const b of await page.$$('[data-testid="confirm-dialog"] button')) {
        if ((await b.evaluate((e) => e.textContent.trim())) === "Open agent") await b.click();
      }
      await page.waitForFunction(
        () => window.__demo.useTerminals.getState().tabs.filter((x) => x.shell?.startsWith("agent:")).length === 3,
        { timeout: 5_000 }
      );
      const access = await demo((p) => window.__demo.useBridge.getState().status.profileAccess[p], pid);
      assert.deepEqual(access, { read: "auto", write: "off", exec: "off", sudo: "off" }, "Look only was applied");
    });

    await t.test("the search box in the title bar holds still while pressed", async () => {
      const box = () =>
        page.$eval("[data-palette-entry]", (e) => {
          const r = e.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        });
      const before = await box();
      await page.mouse.move(before.x, before.y);
      await page.mouse.down();
      await sleep(250);
      const during = await box();
      await page.mouse.up();
      assert.ok(Math.abs(during.x - before.x) <= 8, `moved from ${before.x} to ${during.x} while pressed`);
      await page.waitForSelector('[role="dialog"] input, [cmdk-input], input[placeholder]', { timeout: 3_000 });
      await page.keyboard.press("Escape");
    });

    assert.deepEqual(errors, [], "no page errors");
  } finally {
    await browser?.close();
    if (server) {
      if (isWin) spawn("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(-server.pid);
    }
  }
});
