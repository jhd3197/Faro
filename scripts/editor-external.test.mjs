import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { create } from "zustand";
import ts from "typescript";

// Exercise the real edit store with a fake external editor and IPC boundary.
const source = ts.transpileModule(
  readFileSync(new URL("../src/stores/editorStore.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

async function harness() {
  const edit = { editId: "e1", sessionId: "s1", remotePath: "/site.js", localTempPath: "/tmp/site.js" };
  const events = {};
  const calls = [];
  const ipc = {
    startEdit: async () => edit,
    stopEdit: async (id, discard) => {
      calls.push(["stop", id, discard]);
      return discard === "draft" ? null : "draft";
    },
    retryEdit: async (id) => {
      events.saving(id);
      events.saved({ ...edit, bytes: 9 });
    },
    copyPath: async (...args) => calls.push(["copy", ...args]),
  };
  const dialog = { save: async () => "/backup/site.js" };
  const deps = {
    zustand: { create },
    "@tauri-apps/plugin-dialog": dialog,
    "@/lib/ipc": {
      ipc,
      onEditSaving: async (cb) => { events.saving = cb; },
      onEditSaved: async (cb) => { events.saved = cb; },
      onEditError: async (cb) => { events.error = cb; },
    },
    "./settingsStore": { useSettings: { getState: () => ({}) } },
    "./toastStore": { toast: { info() {}, success() {}, error() {}, warning() {} } },
    "@/lib/format": { baseName: (path) => path.split("/").pop(), fmtSize: String },
    "@/lib/types": { LOCAL_SESSION: "local" },
  };
  const exports = {};
  vm.runInNewContext(source, { exports, require: (name) => deps[name] });
  const state = exports.useEditor.getState;
  await state().startEditing(edit.sessionId, edit.remotePath);
  return { state, current: () => state().edits.e1, events, edit, calls, ipc, dialog };
}

test("an offline save stays available after Stop and can be copied and retried", async () => {
  const { state, current, events, edit, calls } = await harness();
  events.saving("e1");
  await state().stopEditing("e1");
  assert.equal(calls.length, 0, "cannot clean up during upload");
  events.error({ ...edit, message: "offline" });
  await state().stopEditing("e1");
  assert.equal(current().lastError, "offline");
  assert.equal(current().unsent, "draft");
  await state().saveEditCopy("e1");
  assert.deepEqual(calls[1], ["copy", "local", edit.localTempPath, "/backup/site.js"]);
  assert.equal(current().unsent, "draft", "exporting a copy does not discard the edit");
  await state().retryEditing("e1");
  assert.equal(current().unsent, null);
  assert.equal(current().lastError, null);
  assert.equal(current().lastBytes, 9);
});

test("a stop before watcher events requires a second, revision-specific discard", async () => {
  const { state, current, calls } = await harness();
  await state().stopEditing("e1");
  assert.equal(current().unsent, "draft");
  await state().stopEditing("e1", current().unsent);
  assert.deepEqual(calls, [["stop", "e1", undefined], ["stop", "e1", "draft"]]);
  assert.equal(current(), undefined);
});

test("cancellation, copy errors and failed stop requests leave the edit accessible", async () => {
  const { state, current, calls, ipc, dialog } = await harness();
  dialog.save = async () => null;
  await state().saveEditCopy("e1");
  assert.equal(calls.length, 0);
  dialog.save = async () => "/full/site.js";
  ipc.copyPath = async () => { throw new Error("disk full"); };
  ipc.stopEdit = async () => { throw new Error("file locked"); };
  await state().saveEditCopy("e1");
  await state().stopEditing("e1");
  assert.equal(current().busy, false);
  assert.equal(current().localTempPath, "/tmp/site.js");
});
