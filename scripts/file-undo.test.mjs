// Undo / redo history and its guards (Plan 38), against an in-memory fake
// backend. Pure: `node --test scripts/file-undo.test.mjs`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = ts.transpileModule(readFileSync(path.join(ROOT, "packages/file-ui/src/lib/fileUndo.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const U = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

const SID = "s1";

/** A tiny tree: path → { kind, size, modified, trashable }. */
function fakeFs({ trash = false } = {}) {
  const files = new Map();
  const bin = new Map();
  let seq = 0;
  let clock = 1000;
  const parent = (p) => U.parentDir(p);
  const fs = {
    files,
    bin,
    add(p, kind = "file", size = 1) {
      files.set(p, { kind, size, modified: clock++ });
    },
    touch(p) {
      const f = files.get(p);
      f.size += 1;
      f.modified = clock++;
    },
    async listDirectory(_s, dir) {
      return [...files.entries()]
        .filter(([p]) => parent(p) === dir)
        .map(([p, f]) => ({ name: U.leafName(p), path: p, kind: f.kind, size: f.size, modified: f.modified }));
    },
    async rename(_s, from, to) {
      if (!files.has(from)) throw new Error(`${from} missing`);
      for (const [p, f] of [...files.entries()]) {
        if (p === from || p.startsWith(from + "/")) {
          files.delete(p);
          files.set(to + p.slice(from.length), f);
        }
      }
    },
    async renameNoReplace(s, from, to) {
      if (files.has(to)) throw new Error(`${to} exists`);
      return fs.rename(s, from, to);
    },
    async remove(_s, p, recursive) {
      const kids = [...files.keys()].filter((k) => k.startsWith(p + "/"));
      if (kids.length && !recursive) throw new Error("not empty");
      for (const k of kids) files.delete(k);
      files.delete(p);
    },
    async mkdir(_s, p) {
      if (files.has(p)) throw new Error("exists");
      fs.add(p, "directory", 0);
    },
    async copy(_s, from, to) {
      if (files.has(to)) throw new Error("exists");
      const f = files.get(from);
      files.set(to, { ...f, modified: clock++ });
    },
  };
  if (trash) {
    fs.canTrash = () => true;
    fs.trash = async (_s, paths) =>
      paths.map((p) => {
        if (!files.has(p)) return { path: p, ok: false, restore: null, error: { kind: "notFound", message: "gone" } };
        const tok = `t${++seq}`;
        bin.set(tok, { path: p, f: files.get(p) });
        files.delete(p);
        return { path: p, ok: true, restore: tok };
      });
    fs.restoreTrashed = async (_s, tokens) =>
      tokens.map((t) => {
        const it = bin.get(t);
        if (!it) return { token: t, ok: false, error: { message: "unknown" } };
        if (files.has(it.path)) return { token: t, ok: false, error: { message: `${it.path} already exists` } };
        files.set(it.path, it.f);
        bin.delete(t);
        return { token: t, ok: true, path: it.path };
      });
  }
  return fs;
}

const yes = async () => true;
const no = async () => false;

beforeEach(() => U.resetUndo());

test("describe names the operation", () => {
  assert.equal(U.describe({ kind: "rename", from: "/a/x.txt", to: "/a/y.txt" }), "rename x.txt → y.txt");
  assert.equal(
    U.describe({ kind: "move", pairs: [{ from: "/a/1", to: "/b/1" }, { from: "/a/2", to: "/b/2" }], dest: "/b" }),
    "move 2 items to b"
  );
  assert.equal(U.describe({ kind: "trash", items: [{ path: "C:\\x\\f.txt", restore: "t" }] }, "the Recycle Bin"), "move f.txt to the Recycle Bin");
});

test("rename: undo, then redo", async () => {
  const fs = fakeFs();
  fs.add("/a/y.txt");
  U.recordOp(SID, { kind: "rename", from: "/a/x.txt", to: "/a/y.txt" });
  const u = await U.undoLast(fs, yes);
  assert.ok(u.ok, u.message);
  assert.ok(fs.files.has("/a/x.txt") && !fs.files.has("/a/y.txt"));
  assert.deepEqual(u.touched, ["/a"]);
  assert.equal(U.peekUndo(), null);
  const r = await U.redoLast(fs, yes);
  assert.ok(r.ok, r.message);
  assert.ok(fs.files.has("/a/y.txt"));
  assert.equal(U.peekUndo().kind, "rename");
});

test("undo never replaces: a taken old name keeps the entry", async () => {
  const fs = fakeFs();
  fs.add("/a/y.txt");
  fs.add("/a/x.txt"); // someone made a new x.txt since
  U.recordOp(SID, { kind: "rename", from: "/a/x.txt", to: "/a/y.txt" });
  const u = await U.undoLast(fs, yes);
  assert.equal(u.ok, false);
  assert.match(u.message, /already exists/);
  assert.ok(fs.files.has("/a/y.txt"));
  assert.equal(U.peekUndo().kind, "rename", "entry stays so it can be retried");
});

test("move: a partial undo keeps the stuck item on the stack", async () => {
  const fs = fakeFs();
  fs.add("/b/1");
  fs.add("/b/2");
  fs.add("/a/2"); // blocks moving 2 back
  U.recordOp(SID, { kind: "move", pairs: [{ from: "/a/1", to: "/b/1" }, { from: "/a/2", to: "/b/2" }], dest: "/b" });
  const u = await U.undoLast(fs, yes);
  assert.equal(u.ok, false);
  assert.match(u.message, /part of/);
  assert.ok(fs.files.has("/a/1"));
  assert.deepEqual(U.peekUndo().pairs, [{ from: "/a/2", to: "/b/2" }]);
  assert.deepEqual(U.peekRedo().pairs, [{ from: "/a/1", to: "/b/1" }]);
});

test("copy: unchanged copies go, a changed one asks first", async () => {
  const fs = fakeFs();
  fs.add("/a/f");
  await fs.copy(SID, "/a/f", "/b/f");
  const [listed] = await fs.listDirectory(SID, "/b");
  U.recordOp(SID, { kind: "copy", pairs: [{ from: "/a/f", to: "/b/f", stamp: U.stampOf(listed) }] });
  fs.touch("/b/f");
  const declined = await U.undoLast(fs, no);
  assert.equal(declined.ok, false);
  assert.ok(fs.files.has("/b/f"), "a declined undo keeps the changed copy");
  assert.ok(U.peekUndo());
  const forced = await U.undoLast(fs, yes);
  assert.ok(forced.ok, forced.message);
  assert.ok(!fs.files.has("/b/f"));
  assert.ok(fs.files.has("/a/f"), "the original is never touched");
});

for (const missingTime of [false, true]) {
  test(`remote copy: protect nested edits with ${missingTime ? "missing" : "unchanged"} folder timestamps`, async () => {
    const fs = fakeFs();
    fs.add("/dest/photos", "directory");
    fs.add("/dest/photos/album", "directory");
    fs.add("/dest/photos/album/edited.jpg");
    if (missingTime) delete fs.files.get("/dest/photos").modified;
    const [folder] = await fs.listDirectory(SID, "/dest");
    U.recordOp(SID, { kind: "copy", pairs: [{ from: "/src/photos", to: folder.path, stamp: U.stampOf(folder) }] });
    fs.touch("/dest/photos/album/edited.jpg");

    let prompt;
    const kept = await U.undoLast(fs, async (question, permanent) => {
      prompt = { question, permanent };
      return false;
    });
    assert.equal(prompt?.permanent, true);
    assert.match(prompt.question, /Permanently delete/);
    assert.match(prompt.question, /\/dest\/photos/);
    assert.equal(kept.ok, false);
    assert.equal(kept.canceled, true);
    assert.ok(fs.files.has("/dest/photos/album/edited.jpg"));
    assert.deepEqual(U.historySizes(), { past: 1, future: 0 });

    const confirmed = await U.undoLast(fs, yes);
    assert.ok(confirmed.ok, confirmed.message);
    assert.equal(fs.files.size, 0);
  });
}

test("remote copy: confirm the whole mixed batch before removing anything", async () => {
  const fs = fakeFs();
  fs.add("/dest/notes.txt");
  fs.add("/dest/photos", "directory");
  const pairs = (await fs.listDirectory(SID, "/dest")).map((e) =>
    ({ from: "/src/" + e.name, to: e.path, stamp: U.stampOf(e) }));
  U.recordOp(SID, { kind: "copy", pairs });
  const questions = [];
  const result = await U.undoLast(fs, async (question) => {
    questions.push(question);
    return false;
  });
  assert.equal(result.ok, false);
  assert.equal(questions.length, 1);
  for (const { to } of pairs) {
    assert.ok(questions[0].includes(to));
    assert.ok(fs.files.has(to));
  }
});

test("remote copy: an unconfirmed file removal cannot become a recursive folder removal", async () => {
  const fs = fakeFs();
  fs.add("/dest/item");
  const [file] = await fs.listDirectory(SID, "/dest");
  U.recordOp(SID, { kind: "copy", pairs: [{ from: "/src/item", to: file.path, stamp: U.stampOf(file) }] });
  const list = fs.listDirectory;
  fs.listDirectory = async (...args) => {
    const entries = await list(...args);
    fs.add("/dest/item", "directory");
    fs.add("/dest/item/new.txt");
    return entries;
  };
  const result = await U.undoLast(fs, no);
  assert.equal(result.ok, false);
  assert.ok(fs.files.has("/dest/item/new.txt"));
});

test("copy undo on a trash-capable connection trashes the copies", async () => {
  const fs = fakeFs({ trash: true });
  fs.add("/a/f");
  await fs.copy(SID, "/a/f", "/b/f");
  const [listed] = await fs.listDirectory(SID, "/b");
  U.recordOp(SID, { kind: "copy", pairs: [{ from: "/a/f", to: "/b/f", stamp: U.stampOf(listed) }] });
  let asked = false;
  const u = await U.undoLast(fs, async () => (asked = true));
  assert.ok(u.ok, u.message);
  assert.equal(asked, false, "an unchanged copy needs no question");
  assert.equal(fs.bin.size, 1);
});

test("mkdir: undo removes only an empty folder", async () => {
  const fs = fakeFs();
  fs.add("/a/new", "directory", 0);
  fs.add("/a/new/file");
  U.recordOp(SID, { kind: "mkdir", path: "/a/new" });
  const u = await U.undoLast(fs, yes);
  assert.equal(u.ok, false);
  assert.ok(fs.files.has("/a/new/file"));
  await fs.remove(SID, "/a/new/file", false);
  const u2 = await U.undoLast(fs, yes);
  assert.ok(u2.ok, u2.message);
  assert.ok(!fs.files.has("/a/new"));
});

test("trash: restore, redo trashes again with fresh tokens", async () => {
  const fs = fakeFs({ trash: true });
  fs.add("/a/f");
  const [t] = await fs.trash(SID, ["/a/f"]);
  U.recordOp(SID, { kind: "trash", items: [{ path: "/a/f", restore: t.restore }] });
  const u = await U.undoLast(fs, yes);
  assert.ok(u.ok, u.message);
  assert.ok(fs.files.has("/a/f"));
  const r = await U.redoLast(fs, yes);
  assert.ok(r.ok, r.message);
  assert.ok(!fs.files.has("/a/f"));
  const again = U.peekUndo();
  assert.notEqual(again.items[0].restore, t.restore);
  assert.ok((await U.undoLast(fs, yes)).ok);
});

test("trash without restore tokens is not recorded", () => {
  assert.equal(U.recordOp(SID, { kind: "trash", items: [{ path: "/a/f", restore: null }] }), 0);
  assert.equal(U.peekUndo(), null);
});

for (const available of [0, 1, 2]) {
  test(`trash restores only the ${available} of 2 items with a token`, async () => {
    const fs = fakeFs({ trash: true });
    const paths = ["/a/one.txt", "/b/two.txt"];
    paths.forEach(p => fs.add(p));
    const items = (await fs.trash(SID, paths)).map(({ path, restore }, i) =>
      ({ path, restore: i < available ? restore : null }));
    const bin = "the Recycle Bin";
    const recovery = U.trashRecovery(items, bin);
    const id = U.recordOp(SID, { kind: "trash", items });
    assert.equal(!!id, available > 0);
    for (const [i, path] of paths.entries()) {
      assert.equal(recovery.instructions.includes(path), i >= available);
    }
    if (!available) {
      assert.match(recovery.instructions, /Open the Recycle Bin/);
      assert.equal(U.peekUndo(), null);
      assert.equal(fs.bin.size, 2);
      return;
    }
    const out = await U.undoLast(fs, yes, bin);
    assert.equal(fs.files.size, available);
    assert.equal(fs.bin.size, 2 - available);
    assert.equal(out.ok, available === 2);
    if (available === 1) {
      assert.equal(recovery.undoLabel, "Undo (1 of 2)");
      assert.match(out.message, /Restored 1 of 2 items/);
      assert.match(out.message, /Open the Recycle Bin.*manually/);
      assert.ok(out.message.includes(paths[1]) && !out.message.includes(paths[0]));
      assert.deepEqual(out.touched, ["/a"]);
    } else {
      assert.match(out.message, /Restored 2 items/);
      assert.equal(recovery.instructions, "");
    }
    assert.equal(U.peekUndo(), null);
    assert.deepEqual(U.peekRedo().items.map(i => i.path), paths.slice(0, available));
    assert.ok((await U.redoLast(fs, yes, bin)).ok);
    assert.equal(U.peekUndo().items.length, available);
  });
}

test("restore counts acknowledgements, retries missing results and never redoes a failed restore", async () => {
  const items = [{ path: "/a/one", restore: "t1" }, { path: "/b/two", restore: "t2" }];
  U.recordOp(SID, { kind: "trash", items });
  const fs = { restoreTrashed: async () => [{ token: "t1", ok: true }, { token: "t1", ok: true }] };
  const out = await U.undoLast(fs, yes, "the Trash");
  assert.equal(out.ok, false);
  assert.match(out.message, /Restored 1 of 2 items/);
  assert.ok(out.message.includes("/b/two"));
  assert.deepEqual(U.peekUndo().items, [items[1]]);
  assert.deepEqual(U.peekRedo().items, [items[0]]);
  fs.restoreTrashed = async () => [{ token: "t2", ok: false, error: { message: "Filename taken" } }];
  const failed = await U.undoLast(fs, yes, "the Trash");
  assert.match(failed.message, /Filename taken/);
  assert.equal(failed.ok, false);
  assert.deepEqual(U.peekUndo().items, [items[1]]);
  fs.restoreTrashed = async () => [{ token: "t2", ok: true }];
  assert.ok((await U.undoLast(fs, yes)).ok);
  fs.trash = async () => [{ path: "/b/two", ok: true, restore: null }];
  const redone = await U.redoLast(fs, yes, "the Trash");
  assert.match(redone.message, /Open the Trash/);
  assert.equal(U.peekUndo(), null, "no unusable Undo entry after a tokenless redo");
});

test("a new operation clears redo; onlyId refuses a stale toast", async () => {
  const fs = fakeFs();
  fs.add("/a/y");
  const first = U.recordOp(SID, { kind: "rename", from: "/a/x", to: "/a/y" });
  U.recordOp(SID, { kind: "mkdir", path: "/a/d" });
  fs.add("/a/d", "directory", 0);
  const stale = await U.undoLast(fs, yes, "the trash", first);
  assert.equal(stale.ok, false);
  assert.ok(fs.files.has("/a/d"), "nothing ran");
  await U.undoLast(fs, yes);
  assert.ok(U.peekRedo());
  U.recordOp(SID, { kind: "mkdir", path: "/a/e" });
  assert.equal(U.peekRedo(), null);
});

test("dropSession forgets a closed connection", () => {
  U.recordOp("gone", { kind: "mkdir", path: "/x" });
  U.recordOp(SID, { kind: "mkdir", path: "/y" });
  U.dropSession("gone");
  assert.equal(U.peekUndo().sessionId, SID);
  assert.deepEqual(U.historySizes(), { past: 1, future: 0 });
});

test("history is capped at 50", () => {
  for (let i = 0; i < 60; i++) U.recordOp(SID, { kind: "mkdir", path: `/d${i}` });
  assert.equal(U.historySizes().past, 50);
  assert.equal(U.peekUndo().path, "/d59");
});

test("Windows paths split on either separator", () => {
  assert.equal(U.parentDir("C:\\Users\\a\\f.txt"), "C:\\Users\\a");
  assert.equal(U.parentDir("C:\\f.txt"), "C:\\");
  assert.equal(U.leafName("C:/Users/a/f.txt"), "f.txt");
  assert.equal(U.parentDir("/f"), "/");
});
