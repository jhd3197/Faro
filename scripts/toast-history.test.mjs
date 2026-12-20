import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { create } from "zustand";

// A fresh module instance per launch, with only notification storage shared.
function load(path, localStorage, deps = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, {
    exports, localStorage, navigator: { platform: "Win32" }, setTimeout() {},
    require(name) {
      assert.ok(deps[name], `unexpected dependency ${name}`);
      return deps[name];
    },
  });
  return exports;
}

function launch(storage) {
  const ui = load("../packages/file-ui/src/lib/fileUndo.ts", storage);
  const ipc = { trashPaths: async (_, paths) => paths.map(path => ({ path, ok: true, restore: "token" })) };
  const notifications = load("../src/stores/toastStore.ts", storage, {
    zustand: { create }, "@/lib/ipc": { ipc }, "@/stores/layoutStore": {},
  });
  const trash = load("../src/lib/localTrash.ts", storage, {
    "@faro/file-ui": { ...ui, LOCAL_SESSION: "local" }, "./ipc": { ipc }, "@/stores/toastStore": notifications,
  });
  return { ...ui, ...notifications, ...trash, ipc };
}

test("trash alerts distinguish manual recovery from partial Undo", async () => {
  const app = launch({ getItem() {}, setItem() {} });
  const paths = ["/a/report.txt", "/b/photo.png"];
  for (const available of [0, 1, 2]) {
    app.ipc.trashPaths = async () => paths.map((path, i) => ({
      path, ok: true, restore: i < available ? "token" + i : null,
    }));
    await app.trashLocal(paths, "2 files");
    const card = app.useToasts.getState().toasts.at(-1);
    assert.equal(card.action?.label, [undefined, "Undo (1 of 2)", "Undo"][available]);
    assert.equal(!!card.message, available < 2);
    for (const [i, path] of paths.entries()) assert.equal(!!card.message?.includes(path), i >= available);
  }
});

test("a trash notification keeps its message but never undoes a new launch's operation", async () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  const first = launch(storage);
  first.toast.info("Settings", undefined, { label: "Open", settings: { section: "general" } });
  await first.trashLocal(["/cat.txt"], "cat.txt");
  const { history, toasts } = first.useToasts.getState();
  assert.equal(toasts.at(-1).action.fileUndo, 1);
  assert.equal(history[0].action.fileUndo, 1, "Undo is available in the current session");
  const key = "faro.notifications.v1";
  assert.equal(JSON.parse(data.get(key))[0].action, undefined);

  // Simulate the history an older version left on disk, including the old id.
  data.set(key, JSON.stringify(history));
  const next = launch(storage);
  const id = next.recordOp("local", { kind: "rename", from: "/a", to: "/b" });
  assert.equal(id, history[0].action.fileUndo);
  const [old, settings] = next.useToasts.getState().history;
  assert.equal(old.title, history[0].title);
  assert.equal(old.action, undefined);
  assert.equal(settings.action.settings.section, "general");
  assert.equal(next.peekUndo().to, "/b");
});
