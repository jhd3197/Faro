import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import ts from "typescript";

// The three places that report a finished batch (desktop alert, queue header,
// Upload results) must agree on what arrived.
function load(path, deps = {}, globals = {}) {
  const js = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, { exports, ...globals, require(name) {
    assert.ok(deps[name], `unexpected dependency ${name}`);
    return deps[name];
  } });
  return exports;
}
const summary = load("../src/lib/transferSummary.ts");
const { uploadOutcome } = load("../src/lib/uploadOutcome.ts", { "./transferSummary": summary });
const describe = (rows) => summary.describeTally(summary.tallyTransfers(rows));
const title = (rows) => summary.tallyTitle(summary.tallyTransfers(rows));
const row = (status, more) => ({ status, ...more });

/** notifications.ts with its stores and the OS replaced. */
async function alerts() {
  const sent = [];
  const opened = [];
  let onEvent, click, errors, syncChanged;
  const timers = new Set();
  const mod = load("../src/lib/notifications.ts", {
    "@tauri-apps/plugin-notification": {
      isPermissionGranted: async () => true, requestPermission: async () => "granted",
      sendNotification: (n) => sent.push(n),
      onAction: async (cb) => { click = cb; return { unregister() {} }; },
    },
    "@tauri-apps/api/window": { getCurrentWindow: () => ({ isFocused: async () => false, setFocus: async () => {} }) },
    "@/stores/settingsStore": { useSettings: { getState: () => ({ notifications: { enabled: true, unfocusedOnly: true } }) } },
    "@/stores/syncStore": { useSync: { getState: () => ({ pairs: [] }), subscribe: (cb) => { syncChanged = cb; return () => {}; } } },
    "@/lib/ipc": {
      onTransferEvent: async (cb) => { onEvent = cb; return () => {}; },
      onTransferProgressBatch: async () => () => {},
      onEditError: async (cb) => { errors = cb; return () => {}; },
    },
    "@/stores/layoutStore": { useLayout: { getState: () => ({ openSettings: () => opened.push("sync") }) } },
    "@/lib/settingsNav": { SETTINGS_ENTRY_POINTS: {} },
    "@/stores/transfersStore": { useTransfers: { getState: () => ({ setPanelOpen: () => opened.push("transfers") }) } },
    "@/stores/toastStore": { useToasts: { getState: () => ({ openCenter: () => opened.push("history") }) } },
    "@/lib/transferSummary": summary,
  }, {
    setTimeout: (fn) => { timers.add(fn); return fn; }, clearTimeout: (fn) => timers.delete(fn), document: {},
  });
  mod.initNotifications();
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setImmediate(r));
      for (const fn of [...timers]) { timers.delete(fn); fn(); }
    }
    await new Promise((r) => setImmediate(r));
  };
  await settle();
  return { sent, opened, settle, emit: (kind, t) => onEvent(kind, { id: "t", kind: "upload", source: "a", ...t }),
    click: (event) => click(event), failEdit: () => errors({ remotePath: "/a", message: "x" }),
    failSync: () => syncChanged({ pairs: [{ id: "p", name: "Site", state: "error" }] }) };
}
async function alertFor(rows) {
  const app = await alerts();
  rows.forEach((_, i) => app.emit("added", { id: `t${i}`, status: "queued" }));
  rows.forEach((t, i) => app.emit(
    t.status === "error" ? "error" : t.status === "canceled" ? "updated" : "done", { id: `t${i}`, ...t }));
  await app.settle();
  assert.equal(app.sent.length, 1, "one alert per batch");
  return app.sent[0];
}
const report = (files, more) => ({ preparing: false, files, directories: 0, verifiedDirectories: 0, errors: [], skipped: 0, canceled: false, ...more });

const CASES = {
  "all skipped": { rows: [row("skipped"), row("skipped")], title: "Transfers skipped", body: "2 skipped", upload: "Upload skipped" },
  "all canceled": { rows: [row("canceled")], title: "Transfers canceled", body: "1 canceled", upload: "Upload canceled" },
  "all done": { rows: [row("done"), row("done")], title: "Transfers complete", body: "2 files transferred", upload: "Upload complete" },
  mixed: { rows: [row("done"), row("skipped"), row("canceled")], title: "Transfers finished", body: "1 file transferred · 1 skipped · 1 canceled", upload: "Upload canceled" },
  failed: { rows: [row("done"), row("error")], title: "Transfers finished with errors", body: "1 file transferred · 1 failed", upload: "Upload partially complete" },
  "a folder stream": { rows: [row("done", { files: 300 })], files: 300, title: "Transfers complete", body: "300 files transferred", upload: "Upload complete" },
  "a stream that kept files": { rows: [row("done", { files: 12, kept: 3 })], files: 12, title: "Transfers finished", body: "12 files transferred · 3 skipped", upload: "Upload finished, some files skipped" },
  "a stream with no count": { rows: [row("done", { files: 40, uncounted: true })], files: 40, title: "Transfers complete", body: "1 folder transferred, existing files kept", upload: "Upload finished, existing files kept" },
};
for (const [name, c] of Object.entries(CASES)) {
  test(`the alert, queue and Upload results agree: ${name}`, async () => {
    assert.equal(describe(c.rows), c.body);
    assert.equal(title(c.rows), c.title);
    const alert = await alertFor(c.rows);
    assert.equal(alert.title, c.title);
    assert.equal(alert.body, c.body);
    const outcome = uploadOutcome(report(c.files ?? c.rows.length), c.rows);
    assert.equal(outcome.status, c.upload);
    assert.equal(summary.describeTally(outcome.tally), c.body);
  });
}

test("a failed folder stream is counted through the files that replaced it", async () => {
  const byId = { s: row("error", { recovery: "perFile", files: 2, replacedBy: ["a", "b"] }), a: row("done"), b: row("done") };
  assert.deepEqual([...summary.expandTransferIds(["s"], byId)], ["a", "b"]);
  assert.equal(describe(Object.values(byId)), "2 files transferred");
  assert.equal(describe([row("error", { recovery: "perFile", files: 2 })]), "", "not a failure while its files are being queued");

  const app = await alerts();
  app.emit("added", { id: "s", status: "queued", files: 2 });
  app.emit("error", { id: "s", ...byId.s, replacedBy: undefined });
  await app.settle();
  assert.equal(app.sent.length, 0, "no failure alert for work that is still going");
  for (const id of ["a", "b"]) app.emit("added", { id, status: "queued" });
  app.emit("updated", { id: "s", ...byId.s });
  for (const id of ["a", "b"]) app.emit("done", { id, status: "done" });
  await app.settle();
  assert.deepEqual(app.sent.map((n) => n.body), ["2 files transferred"]);
});

test("an item that could never be queued does not hold the batch open", async () => {
  const app = await alerts();
  app.emit("added", { id: "bad", status: "error" });
  app.emit("added", { id: "ok", status: "queued" });
  app.emit("done", { id: "ok", status: "done" });
  await app.settle();
  assert.deepEqual(app.sent.map((n) => n.body), ["1 file transferred · 1 failed"]);
});

test("only checks that ran are reported", () => {
  const checks = (...v) => summary.describeChecks(v.map((verified) => row("done", { verified })));
  assert.equal(checks("checksum", "checksum", "size"), "2 checksums matched · 1 file size confirmed");
  assert.equal(checks("sent"), "1 file sent, size not confirmed by the server");
  assert.equal(checks(undefined), "1 file sent, size not confirmed by the server");
  assert.equal(summary.describeChecks([row("error", { verified: "size" })]), "");
});

for (const order of [["transfers", "sync"], ["sync", "transfers"]]) {
  test(`an older ${order[0]} alert opens its own task after a ${order[1]} alert`, async () => {
    const app = await alerts();
    const fire = { sync: () => app.failSync(), transfers: () => { app.emit("added", { status: "queued" }); app.emit("done", { status: "done" }); } };
    for (const kind of order) { fire[kind](); await app.settle(); }
    assert.equal(new Set(app.sent.map((n) => n.id)).size, 2);
    app.click({ id: app.sent[0].id });
    app.click({ notification: { id: app.sent[1].id } });
    assert.deepEqual(app.opened, order);
  });
}
test("an alert the OS can't identify opens the history instead of guessing", async () => {
  const app = await alerts();
  app.failSync();
  await app.settle();
  for (const event of [undefined, {}, { id: 999 }]) app.click(event);
  assert.deepEqual(app.opened, ["history", "history", "history"]);
});
