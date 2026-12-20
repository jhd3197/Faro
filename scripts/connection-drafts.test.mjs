import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";

test("connection editor defaults and diagnostic drafts", { timeout: 90000 }, async (t) => {
  const executablePath = [
    process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome",
    "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((p) => p && existsSync(p));
  assert.ok(executablePath, "Install Chrome/Chromium or set CHROME_PATH");
  const server = await createServer({ mode: "mock", server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  let browser;
  try {
    await server.listen();
    browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1280, height: 850 } });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem("faro-mock-discovery", "{}");
      sessionStorage.setItem("faro-mock-fresh", "1");
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
    await page.waitForFunction(() => window.__demo?.useLayout);
    await page.evaluate(async () => {
      const { ipc } = await import("/src/lib/ipc.ts");
      window.writes = [];
      ipc.apiKeyStatus = async () => window.hasKey;
      ipc.setApiKey = async (key, value) => window.writes.push({ key, value });
      ipc.dynamicsAuthorize = async () => ({ accountLabel: "mock@example.invalid" });
      ipc.diagnoseConnection = async (profile, credential) => {
        window.checked = { profile, credential };
        const failed = window.failCheck;
        if (window.deferCheck) await new Promise((resolve) => { window.finishCheck = resolve; });
        return failed
          ? { ok: false, steps: [{ ok: false, label: "Sign-in", detail: "Rejected", elapsedMs: 1 }] }
          : { ok: true, steps: [] };
      };
    });
    // Tests share a page. A failed assertion before close() would otherwise
    // leave the previous draft mounted and suppress the next test's toasts.
    t.afterEach(() => page.evaluate(() => {
      const layout = window.__demo.useLayout.getState();
      if (layout.dialog === "newConnection") layout.closeDialog();
      if (layout.editProfileId) layout.openEditProfile(null);
    }));
    const open = async (prefill, hasKey = false) => {
      await page.evaluate((profile, saved) => {
        window.hasKey = saved;
        window.failCheck = false;
        window.deferCheck = false;
        window.checked = null;
        window.__demo.useLayout.getState().openNewConnection(profile);
      }, prefill, hasKey);
      // useDialog moves focus on the next frame. Wait for that handoff so it
      // cannot steal keystrokes from the first credential field.
      await page.waitForSelector('[role="dialog"]:focus-within nav button', { visible: true });
    };
    const click = (text) => page.$$eval('[role="dialog"] button', (buttons, label) => {
      const button = buttons.find((b) => b.textContent.trim() === label);
      if (!button || button.disabled) throw Error(`No enabled ${label} button`);
      button.click();
    }, text);
    const enter = async (...values) => {
      const fields = await page.$$('[role="dialog"] input[type="password"]');
      for (const [i, value] of values.entries()) await fields[i].type(value);
    };
    const check = async (expected, failed = false) => {
      await page.evaluate((fail) => { window.failCheck = fail; }, failed);
      await click("Test connection");
      await page.waitForFunction((text) => document.querySelector('[role="dialog"]').textContent.includes(text),
        {}, failed ? "Connection check stopped" : "Connection works");
      const { checked, writes } = await page.evaluate(() => ({ checked: window.checked, writes: window.writes }));
      assert.deepEqual(writes, []);
      assert.deepEqual(checked.credential, expected);
      assert.deepEqual(checked.profile.auth, { kind: "password", password: "" });
    };
    const close = async (action = "Cancel") => {
      await click(action);
      await page.waitForSelector('[role="dialog"] nav button', { hidden: true });
    };
    const portSelector = '[role="dialog"] input[type="number"]';
    const port = () => page.$eval(portSelector, (field) => field.valueAsNumber);
    const replace = (selector, value) => page.$eval(selector, (field, next) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, next);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
    const defer = async () => {
      await page.evaluate(() => { window.deferCheck = true; window.finishCheck = null; });
      await click("Test connection");
      await page.waitForFunction(() => window.finishCheck);
      await page.evaluate(() => { window.deferCheck = false; });
    };
    const finish = () => page.evaluate(async () => {
      window.finishCheck();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const assertCleared = async () => {
      const text = await page.$eval('[role="dialog"]', (dialog) => dialog.textContent);
      assert.doesNotMatch(text, /Connection works|Connection check stopped|Connection diagnostics|Testing…/);
    };

    await t.test("Welcome and New connection use the same FTP port", async () => {
      await page.waitForSelector('[aria-label="Close welcome"]');
      await page.$$eval('[role="dialog"] button', (buttons) =>
        buttons.find((b) => b.textContent.startsWith("FTP / FTPS")).click());
      await page.waitForSelector(portSelector);
      assert.equal(await port(), 21);
      await click("SFTP");
      assert.equal(await port(), 22);
      await close();
      await open();
      await click("FTP");
      assert.equal(await port(), 21);
      await click("FTPS");
      assert.equal(await port(), 21);
      await replace(portSelector, "2121");
      await click("FTP");
      assert.equal(await port(), 2121);
      await close();
    });
    await t.test("configured SSH, explicit and saved ports survive editing", async () => {
      await page.evaluate(() => {
        sessionStorage.removeItem("faro-mock-fresh");
        window.__demo.useSettings.setState({ defaultPort: 2222 });
      });
      await open({ protocol: "sftp" });
      assert.equal(await port(), 2222);
      await click("FTP");
      assert.equal(await port(), 21);
      await click("SFTP");
      assert.equal(await port(), 2222);
      await close();
      await open({ protocol: "ftp", port: 8021 });
      await click("FTPS");
      assert.equal(await port(), 8021);
      await close();
      await page.evaluate(async () => {
        const { useConnections, useLayout, useSettings } = window.__demo;
        useSettings.setState({ defaultPort: 22 });
        await useConnections.getState().saveProfile({
          id: "imported", name: "Imported", protocol: "ftp", host: "files.example.invalid",
          port: 9021, username: "demo", auth: { kind: "password", password: "" },
        });
        useLayout.getState().openEditProfile("imported");
      });
      await page.waitForSelector(portSelector);
      await click("FTPS");
      assert.equal(await port(), 9021);
      await close("Save");
      assert.equal(await page.evaluate(() => window.__demo.useConnections.getState().profiles
        .find((p) => p.id === "imported").port), 9021);
    });
    const serverDraft = { protocol: "sftp", host: "one.example.invalid", username: "demo" };
    for (const [field, change] of [
      ["host", () => replace('input[placeholder="example.com"]', "two.example.invalid")],
      ["port", () => replace(portSelector, "2022")],
      ["protocol", () => click("FTP")],
      ["username", () => replace('input[placeholder="root"]', "other")],
      ["password", () => enter("changed")],
      ["route", () => click("Jump host")],
    ]) {
      await t.test(`${field} edits invalidate finished and pending checks`, async () => {
        await open(serverDraft);
        await check(undefined);
        await change();
        await assertCleared();
        await close();
        await open(serverDraft);
        await defer();
        await change();
        await assertCleared();
        await finish();
        await assertCleared();
        await close();
      });
    }
    await t.test("an older success cannot replace a newer failure, even after undoing the edit", async () => {
      await open(serverDraft);
      await defer();
      await replace(portSelector, "2022");
      await replace(portSelector, "22");
      await check(undefined, true);
      await finish();
      const text = await page.$eval('[role="dialog"]', (dialog) => dialog.textContent);
      assert.match(text, /Connection check stopped/);
      assert.doesNotMatch(text, /Connection works/);
      await close();
    });

    await t.test("Shopify uses only the visible mode, including a blank saved credential", async () => {
      await open({ protocol: "shopify", host: "demo.myshopify.com" }, true);
      await enter("test-token");
      await check({ kind: "apiKey", value: "test-token" });
      await click("Client ID + Secret");
      await page.waitForFunction(() => !document.body.textContent.includes("Connection works"));
      await check(undefined);
      await enter("demo-id", "demo-secret");
      await check({ kind: "apiKey", value: "demo-id:demo-secret" });
      await close();
    });
    await t.test("WordPress normalizes the draft even if the test fails", async () => {
      await open({ protocol: "wordpress", endpoint: "https://example.invalid", username: "demo" });
      await enter("abc def");
      await check({ kind: "apiKey", value: "abcdef" }, true);
      await close();
    });
    await t.test("Dynamics can switch to delegated sign-in without clearing a client key", async () => {
      await open({ protocol: "dynamics", host: "demo.crm.dynamics.com" }, true);
      await enter("tenant", "client", "secret");
      await check({ kind: "apiKey", value: "tenant:client:secret" });
      await click("Sign in with Microsoft");
      await click("Connect with Microsoft");
      await page.waitForFunction(() => document.body.textContent.includes("Connected as mock@example.invalid"));
      await check({ kind: "dynamicsDelegated" });
      await close();
    });
    await t.test("a late result cannot verify a changed draft and only Save writes", async () => {
      await open({ protocol: "hubspot" });
      await enter("pat-old");
      await defer();
      await enter("-changed");
      await finish();
      assert.equal(await page.$('[role="dialog"] [role="status"]'), null);
      await check({ kind: "apiKey", value: "pat-old-changed" });
      await close("Save");
      const { writes, id } = await page.evaluate(() => ({ writes: window.writes, id: window.checked.profile.id }));
      assert.deepEqual(writes, [{ key: `hubspot:${id}`, value: "pat-old-changed" }]);
    });

    // Programmatic button.click() bypasses overlays. Hit-test the actual centre
    // and drive the mouse there, without scrolling the footer into view.
    const hit = async (label) => {
      const point = await page.evaluate((text) => {
        const button = text === "Connect after saving"
          ? [...document.querySelectorAll('[role="dialog"] label')].find((l) => l.textContent.trim() === text)?.control
          : [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === text || b.title === text);
        if (!button || button.disabled) throw Error(`No enabled ${text} button`);
        if (button.closest('[aria-label="Notifications"]')) button.scrollIntoView({ block: "nearest" });
        const rect = button.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const target = document.elementFromPoint(x, y);
        return { x, y, reachable: button.contains(target), target: target?.outerHTML.slice(0, 120) };
      }, label);
      assert.ok(point.reachable, `${label} covered at (${point.x}, ${point.y}) by ${point.target}`);
      await page.mouse.click(point.x, point.y);
    };
    await page.evaluate(async () => {
      const { ipc } = await import("/src/lib/ipc.ts");
      ipc.openExternalUrl = async (url) => { window.openedUrl = url; };
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text) => { window.copied = text; },
      } });
      localStorage.setItem("faro.editor.connectAfterSave", "0");
    });
    // A 900×600 native window at 150% webview zoom has 600×400 CSS pixels.
    for (const [width, height, fontSize] of [[900, 600, 13], [900, 600, 18], [600, 400, 13]]) {
      await page.setViewport({ width, height });
      for (const editing of [false, true]) {
        await t.test(`${editing ? "Edit" : "New"} connection keeps notifications clear of controls at ${width}×${height}, ${fontSize}px`, async () => {
          await page.evaluate((size) => {
            document.documentElement.style.fontSize = size + "px";
            const { toasts, dismiss, push } = window.__demo.useToasts.getState();
            toasts.forEach(({ id }) => dismiss(id));
            push({ id: "connected", title: "Connected", message: "Existing session", variant: "success", duration: 0 });
            window.openedUrl = null;
            window.copied = null;
          }, fontSize);
          await page.waitForFunction(() => document.querySelector(".z-toast")?.innerText.includes("Connected"));
          const showEditor = async () => {
            if (editing) await page.evaluate(() => window.__demo.useLayout.getState().openEditProfile("imported"));
            else await open(serverDraft);
            await page.waitForSelector(portSelector);
            await page.$eval('[role="dialog"]', (d) => Promise.all(d.getAnimations().map((a) => a.finished)));
          };
          await showEditor();
          await hit("Test connection");
          await page.waitForFunction(() => document.querySelector('[role="dialog"]').textContent.includes("Connection works"));
          await page.evaluate(() => {
            const { push } = window.__demo.useToasts.getState();
            push({ title: "Upload complete", variant: "info", duration: 0 });
            push({ title: "Destination changed", variant: "warning", duration: 0 });
            push({ title: "Guide available", variant: "info", duration: 0,
              action: { label: "Open guide", url: "https://example.invalid/guide" } });
            push({ title: "Transfer failed", variant: "error", message: "Retry later.\n".repeat(30), duration: 0 });
          });
          const notices = '[role="dialog"] [aria-label="Notifications"]';
          await page.waitForSelector(notices + ' [role="alert"]');
          const stack = await page.$eval(notices, (el) => ({
            text: el.textContent, scrollable: el.scrollHeight > el.clientHeight,
            floating: document.querySelector(".z-toast")?.textContent,
          }));
          assert.equal(stack.floating, "");
          assert.doesNotMatch(stack.text, /Connected|Upload complete/);
          assert.match(stack.text, /Destination changed/);
          assert.ok(stack.scrollable);
          await hit("Copy details");
          assert.match(await page.evaluate(() => window.copied), /Transfer failed/);
          await hit("Open guide");
          assert.equal(await page.evaluate(() => window.openedUrl), "https://example.invalid/guide");
          await hit("Dismiss");
          await page.waitForFunction((selector) => !document.querySelector(selector).textContent.includes("Destination changed"), {}, notices);
          await hit("Connect after saving");
          assert.equal(await page.evaluate(() => localStorage.getItem("faro.editor.connectAfterSave")), "1");
          await hit("Connect after saving");
          await hit("Cancel");
          await page.waitForSelector(portSelector, { hidden: true });
          await showEditor();
          await hit("Save");
          await page.waitForSelector(portSelector, { hidden: true });
          await page.waitForFunction(() => document.querySelector(".z-toast")?.innerText.includes("Connected"));
          assert.ok(await page.evaluate(() => window.__demo.useToasts.getState().history.some((t) => t.id === "connected")));
        });
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
