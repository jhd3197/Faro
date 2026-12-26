// The compact server list's rows: building the tree from `group` and
// `sortOrder`, moving rows and folders, where a drop lands, and the folder
// settings (production, empty folders) that travel along. Pure rules, no
// browser: `node --test scripts/server-tree.test.mjs`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = ts.transpileModule(readFileSync(path.join(ROOT, "src/lib/serverTree.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const t = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

/** "id" or "id@group" or "id@group#order", already in display order. */
const servers = (...specs) =>
  specs.map((spec) => {
    const [, id, group, order] = /^([^@#]+)(?:@([^#]*))?(?:#(\d+))?$/.exec(spec);
    return { id, ...(group ? { group } : {}), ...(order ? { sortOrder: Number(order) } : {}) };
  });
/** The whole tree as indented text, folders ending in a slash. */
const draw = (tree) =>
  t.visibleRows(tree, () => true).map(({ key, depth }) => "  ".repeat(depth) + (t.isFolder(key) ? `${t.folderName(key)}/` : key));
/** What would be read back after saving a tree. */
const saved = (tree, folders = {}, change = {}) => ({
  servers: t.layoutOf(tree).servers,
  folders: t.movedFolders(folders, { moves: [], ...change, tree }),
});
const reload = (state) => t.buildTree([...state.servers].sort((a, b) => a.sortOrder - b.sortOrder), state.folders);

const shop = () =>
  t.buildTree(
    servers(
      "edge#0", "scratch#1",
      "web1@Acme/Production#2", "web2@Acme/Production#3", "stage@Acme/Staging#4", "media@Acme#5",
      "api@Northwind/Production#6", "logs@Northwind#7"
    )
  );

test("a slash in a group name nests it", () => {
  assert.deepEqual(draw(shop()), [
    "edge", "scratch",
    "Acme/", "  Production/", "    web1", "    web2", "  Staging/", "    stage", "  media",
    "Northwind/", "  Production/", "    api", "  logs",
  ]);
});

test("odd group names still show every server once", () => {
  const tree = t.buildTree(servers("a@ Acme / Prod ", "b@Acme/Prod", "c@/", "d@Acme//Prod/", "e@ "));
  assert.deepEqual(draw(tree), ["c", "e", "Acme/", "  Prod/", "    a", "    b", "    d"]);
});

test("a list that was never arranged looks like Classic: loose servers, then folders", () => {
  const tree = t.buildTree(servers("acme@Acme", "bravo", "cdn@Northwind", "delta", "zeta@Acme"));
  assert.deepEqual(draw(tree), ["bravo", "delta", "Acme/", "  acme", "  zeta", "Northwind/", "  cdn"]);
});

test("a saved order keeps servers between folders", () => {
  const tree = t.buildTree(servers("a@One#0", "b#1", "c@Two#2", "d#3"));
  assert.deepEqual(draw(tree), ["One/", "  a", "b", "Two/", "  c", "d"]);
});

test("a server filed into a folder from Classic doesn't pull the folder up", () => {
  // Classic changes the group and keeps the position, so Acme is split in two.
  const tree = t.buildTree(servers("a#0", "moved@Acme#1", "b#2", "w@Acme#3", "x@Acme#4", "n@Nw#5"));
  assert.deepEqual(draw(tree), ["a", "b", "Acme/", "  moved", "  w", "  x", "Nw/", "  n"]);
});

test("new servers go under the last loose one, new folders at the end", () => {
  const tree = t.buildTree(servers("a#0", "x@One#1", "y@Two#2", "new", "fresh@Three", "new2@One"));
  assert.deepEqual(draw(tree), ["a", "new", "One/", "  x", "  new2", "Two/", "  y", "Three/", "  fresh"]);
  // With a loose server at the bottom, that is where the next one goes.
  assert.deepEqual(draw(t.buildTree(servers("x@One#0", "a#1", "new"))), ["One/", "  x", "a", "new"]);
});

test("a duplicate shares its original's position and stays next to it", () => {
  const tree = t.buildTree(servers("a#0", "x@One#1", "x copy@One#1", "b#2"));
  assert.deepEqual(draw(tree), ["a", "One/", "  x", "  x copy", "b"]);
});

test("empty folders keep their place", () => {
  const folders = { "Acme/Empty": { order: 4 }, Later: {}, First: { order: 0 } };
  const tree = t.buildTree(servers("a#1", "b#2", "w@Acme#3", "x@Acme#5"), folders);
  assert.deepEqual(draw(tree), ["First/", "a", "b", "Acme/", "  w", "  Empty/", "  x", "Later/"]);
  assert.deepEqual(draw(reload(saved(tree, folders))), draw(tree), "and still do after a save");
  // An entry for a folder that has servers changes nothing.
  assert.deepEqual(draw(t.buildTree(servers("w@Acme#0", "a#1"), { Acme: { production: true } })), ["Acme/", "  w", "a"]);
});

test("empty folders keep their order among themselves, nested ones too", () => {
  const start = t.buildTree(servers("a#0", "b#1"), { One: {}, Two: {}, "Two/In": {}, "Two/Out": {} });
  assert.deepEqual(draw(start), ["a", "b", "One/", "Two/", "  In/", "  Out/"]);
  const outFirst = t.moveRows(start, ["/Two/Out"], "/Two", "/Two/In").tree;
  const { tree } = t.moveRows(outFirst, ["/Two"], "/", "b");
  assert.deepEqual(draw(tree), ["a", "Two/", "  Out/", "  In/", "b", "One/"]);
  assert.deepEqual(draw(reload(saved(tree))), draw(tree));
});

test("rows on screen: closed folders and a filter", () => {
  const tree = shop();
  const closed = new Set(["/Acme"]);
  assert.deepEqual(t.visibleRows(tree, (k) => !closed.has(k)).map((r) => r.key), [
    "edge", "scratch", "/Acme", "/Northwind", "/Northwind/Production", "api", "logs",
  ]);
  const keep = new Set(["web2", ...t.trail(tree, "web2")]);
  assert.deepEqual(t.visibleRows(tree, () => false, keep), [
    { key: "/Acme", depth: 0 }, { key: "/Acme/Production", depth: 1 }, { key: "web2", depth: 2 },
  ]);
  const counts = t.folderCounts(tree);
  assert.deepEqual([counts.get("/Acme"), counts.get("/Acme/Production"), counts.get("/Northwind")], [4, 2, 2]);
  assert.equal(t.folderCounts(tree, keep).get("/Acme"), 1);
});

test("inside means inside, not a name that starts the same", () => {
  const tree = t.buildTree(servers("a@Acme", "b@Acme 2", "c@Acme/Prod"));
  assert.equal(t.holds(tree, "/Acme", "a"), true);
  assert.equal(t.holds(tree, "/Acme", "/Acme/Prod"), true);
  assert.equal(t.holds(tree, "/Acme", "c"), true);
  assert.equal(t.holds(tree, "/Acme", "b"), false);
  assert.equal(t.holds(tree, "/Acme", "/Acme 2"), false);
  assert.equal(t.holds(tree, "/", "b"), true);
});

test("a selection drops what its folders already hold", () => {
  const tree = shop();
  assert.deepEqual(t.topmost(tree, ["web2", "/Acme", "edge", "logs", "/Acme/Staging"]), ["edge", "/Acme", "logs"]);
  assert.deepEqual(t.serversOf(tree, ["/Acme/Production", "web1", "edge"]), ["web1", "web2", "edge"]);
});

test("several servers move together, in list order", () => {
  const { tree, moves } = t.moveRows(shop(), ["logs", "edge", "web2"], "/Acme/Staging", "stage");
  assert.deepEqual(moves, []);
  assert.deepEqual(draw(tree), [
    "scratch",
    "Acme/", "  Production/", "    web1", "  Staging/", "    edge", "    web2", "    logs", "    stage", "  media",
    "Northwind/", "  Production/", "    api",
  ]);
  assert.deepEqual(draw(reload(saved(tree))), draw(tree), "the saved fields give the same rows back");
});

test("a folder moves with everything in it", () => {
  const { tree, moves } = t.moveRows(shop(), ["/Acme"], "/Northwind", "/Northwind/Production");
  assert.deepEqual(moves, [{ from: "Acme", to: "Northwind/Acme" }]);
  assert.deepEqual(draw(tree), [
    "edge", "scratch",
    "Northwind/",
    "  Acme/", "    Production/", "      web1", "      web2", "    Staging/", "      stage", "    media",
    "  Production/", "    api", "  logs",
  ]);
  const web1 = t.layoutOf(tree).servers.find((s) => s.id === "web1");
  assert.equal(web1.group, "Northwind/Acme/Production");
  assert.deepEqual(draw(reload(saved(tree))), draw(tree));
});

test("a folder can't go inside itself", () => {
  const before = shop();
  for (const into of ["/Acme", "/Acme/Staging"]) {
    const { tree, moves } = t.moveRows(before, ["/Acme", "edge"], into, null);
    assert.equal(tree, before);
    assert.deepEqual(moves, []);
  }
});

test("a folder dropped beside its namesake joins it", () => {
  const { tree, moves } = t.moveRows(shop(), ["/Acme/Production"], "/Northwind", null);
  assert.deepEqual(moves, [{ from: "Acme/Production", to: "Northwind/Production" }]);
  assert.deepEqual(draw(tree).slice(-6), ["Northwind/", "  Production/", "    api", "    web1", "    web2", "  logs"]);
});

test("reordering inside a folder leaves every path alone", () => {
  const { tree, moves } = t.moveRows(shop(), ["/Acme/Staging"], "/Acme", "/Acme/Production");
  assert.deepEqual(moves, []);
  assert.deepEqual(draw(tree).slice(2, 9), ["Acme/", "  Staging/", "    stage", "  Production/", "    web1", "    web2", "  media"]);
});

test("renaming a folder keeps its place and moves what is under it", () => {
  const { tree, moves } = t.renameFolder(shop(), "/Acme", "Globex");
  assert.deepEqual(moves, [{ from: "Acme", to: "Globex" }]);
  assert.deepEqual(draw(tree).slice(2, 6), ["Globex/", "  Production/", "    web1", "    web2"]);
  assert.equal(t.layoutOf(tree).servers.find((s) => s.id === "stage").group, "Globex/Staging");
  assert.equal(t.movedPath("Acme/Production", moves), "Globex/Production");
  assert.equal(t.movedPath("Acme 2", moves), "Acme 2");
  // Names typed with spaces are the same folder, and stay as typed if unmoved.
  assert.equal(t.movedPath("Acme / Production", moves), "Globex/Production");
  assert.equal(t.movedPath("Clients / Acme", moves), "Clients / Acme");
  assert.deepEqual(t.movedEntries({ "Acme / Production": "bastion", "Clients / Acme": "other" }, { moves }), {
    "Globex/Production": "bastion",
    "Clients / Acme": "other",
  });
});

test("a new folder can take rows with it in the same change", () => {
  const empty = t.addFolder(shop(), "/Acme", "Archive");
  assert.deepEqual(draw(empty.tree).slice(2, 10), ["Acme/", "  Production/", "    web1", "    web2", "  Staging/", "    stage", "  media", "  Archive/"]);
  assert.deepEqual(empty.moves, []);
  assert.deepEqual(draw(reload(saved(empty.tree))), draw(empty.tree), "it keeps its place without a server in it");
  assert.equal(draw(shop()).includes("  Archive/"), false);

  const filled = t.addFolder(shop(), t.ROOT, "Clients", ["/Northwind", "scratch"]);
  assert.deepEqual(draw(filled.tree).slice(-6), ["Clients/", "  scratch", "  Northwind/", "    Production/", "      api", "    logs"]);
  assert.deepEqual(filled.moves, [{ from: "Northwind", to: "Clients/Northwind" }]);
  // The name of a folder that is already there: the rows join it.
  assert.deepEqual(draw(t.addFolder(shop(), "/Acme", "Staging", ["edge"]).tree).slice(4, 8), ["    web2", "  Staging/", "    stage", "    edge"]);
});

test("removing a folder leaves its servers and folders one level up", () => {
  const { tree, moves } = t.removeFolder(shop(), "/Acme");
  assert.deepEqual(moves, [
    { from: "Acme/Production", to: "Production" },
    { from: "Acme/Staging", to: "Staging" },
  ]);
  assert.deepEqual(draw(tree), [
    "edge", "scratch", "Production/", "  web1", "  web2", "Staging/", "  stage", "media",
    "Northwind/", "  Production/", "    api", "  logs",
  ]);
  assert.deepEqual(draw(t.removeFolder(t.buildTree([], { A: {}, B: {} }), "/A").tree), ["B/"]);
});

test("removing a folder that holds one with its own name loses nothing", () => {
  const folders = { Acme: { production: true }, "Acme/Acme": { production: false } };
  const change = t.removeFolder(t.buildTree(servers("top@Acme#0", "in@Acme/Acme#1", "last#2")), "/Acme");
  assert.deepEqual(draw(change.tree), ["top", "Acme/", "  in", "last"]);
  assert.deepEqual(t.layoutOf(change.tree).servers.map((s) => s.group), [undefined, "Acme", undefined]);
  assert.deepEqual(t.movedFolders(folders, change), { Acme: { production: false } }, "with the inner folder's settings");
});

test("sorting puts servers first, then folders, one level or all", () => {
  const az = (rows) => [...rows].sort((a, b) => t.folderName(a).localeCompare(t.folderName(b), undefined, { numeric: true }));
  const tree = t.buildTree(servers("b10#0", "z@Zoo#1", "b2#2", "y@Alpha#3", "x@Alpha#4"));
  assert.deepEqual(draw(t.sortTree(tree, az)), ["b2", "b10", "Alpha/", "  x", "  y", "Zoo/", "  z"]);
  assert.deepEqual(draw(t.sortTree(tree, az, "/Alpha")), ["b10", "Zoo/", "  z", "b2", "Alpha/", "  x", "  y"]);
});

test("a folder a move empties stays, with its settings", () => {
  const folders = { "Acme/Staging": { production: false }, Acme: { production: true } };
  const change = t.moveRows(shop(), ["stage"], "/", null);
  assert.deepEqual(t.movedFolders(folders, change), { "Acme/Staging": { production: false, order: 4 }, Acme: { production: true } });
  assert.deepEqual(draw(reload(saved(change.tree, folders))), draw(change.tree));
});

test("settings follow a folder, and the one already there wins", () => {
  const folders = { "Acme/Production": { production: true }, "Northwind/Production": { production: false }, Gone: { production: true } };
  const renamed = t.renameFolder(shop(), "/Acme", "Globex");
  assert.deepEqual(t.movedFolders(folders, renamed), {
    "Globex/Production": { production: true },
    "Northwind/Production": { production: false },
  });
  const joined = t.moveRows(shop(), ["/Acme/Production"], "/Northwind", null);
  assert.deepEqual(t.movedFolders(folders, joined), { "Northwind/Production": { production: false } });
  assert.deepEqual(t.movedEntries({ Acme: "bastion", "Acme 2": "other" }, renamed), { Globex: "bastion", "Acme 2": "other" });
});

test("production comes from the nearest folder with an answer", () => {
  let folders = t.markProduction({}, "Acme", true);
  assert.deepEqual(folders, { Acme: { production: true } });
  assert.equal(t.isProduction(folders, "Acme/Web/EU"), true);
  assert.equal(t.isProduction(folders, "Acme 2"), false);
  assert.equal(t.isProduction(folders, undefined), false);
  folders = t.markProduction(folders, "Acme/Staging", false);
  assert.equal(t.isProduction(folders, "Acme/Staging/Old"), false);
  // Back to what the folder above says: nothing left to store.
  assert.deepEqual(t.markProduction(folders, "Acme/Staging", true), { Acme: { production: true } });
  assert.deepEqual(t.markProduction({ New: { order: 2, production: true } }, "New", false), { New: { order: 2 } });
});

test("a folder keeps the gateway it had when it leaves the folder that gave it", () => {
  const gateways = { Acme: "bastion", Northwind: "jump" };
  const out = (change) => t.movedGateways(gateways, change);
  assert.deepEqual(out(t.renameFolder(shop(), "/Acme", "Globex")), { Globex: "bastion", Northwind: "jump" });
  // Still under Acme, whatever it is called.
  assert.deepEqual(out(t.renameFolder(shop(), "/Acme/Production", "Live")), gateways);
  assert.deepEqual(out(t.moveRows(shop(), ["/Acme/Production"], t.ROOT, null)), { ...gateways, Production: "bastion" });
  // Northwind has one: that is the one its servers use now.
  assert.deepEqual(out(t.moveRows(shop(), ["/Acme/Staging"], "/Northwind", null)), gateways);
  // Taking a folder away takes its gateway, but not from the folders it held.
  assert.deepEqual(out(t.removeFolder(shop(), "/Acme")), { Northwind: "jump", Production: "bastion", Staging: "bastion" });
  // Servers on their own always use what the folder they are in uses.
  assert.deepEqual(out(t.moveRows(shop(), ["media"], t.ROOT, null)), gateways);
});

test("a gateway left by a folder that is gone has no say", () => {
  const saved = { Acme: "bastion", Globex: "old", "Globex/Staging": "old", Staging: "old" };
  const out = (tree, change) => t.movedGateways(t.entriesIn(tree, saved), change);
  assert.deepEqual(out(shop(), t.renameFolder(shop(), "/Acme", "Globex")), { Globex: "bastion" });
  assert.deepEqual(out(shop(), t.moveRows(shop(), ["/Acme/Staging"], t.ROOT, null)), { Acme: "bastion", Staging: "bastion" });
  assert.deepEqual(out(shop(), t.removeFolder(shop(), "/Acme")), { Production: "bastion", Staging: "bastion" });
  // An empty folder is there, so its gateway is no leftover.
  const empty = t.addFolder(shop(), t.ROOT, "Globex").tree;
  assert.deepEqual(out(empty, t.renameFolder(empty, "/Acme", "Globex")), { Globex: "old" });
  assert.deepEqual(t.entriesIn(shop(), { "Acme / Staging": "a", "Acme/Old": "b" }), { "Acme / Staging": "a" });
});

test("only what changed is sent to be saved", () => {
  const was = { Acme: { production: true }, New: { order: 2 }, Same: { production: false } };
  const is = { Acme: { production: false }, Same: { production: false }, Old: { order: 1 } };
  assert.deepEqual(t.changedEntries(was, is), { Acme: { production: false }, New: null, Old: { order: 1 } });
  assert.deepEqual(t.changedEntries({ a: "x" }, { a: "x" }), {});
});

// ---- where a drop lands ----------------------------------------------------

const rowsOf = (tree, open = () => true) => t.visibleRows(tree, open);
/** Aim at a row by key; `part` 0 = its top edge, 1 = its bottom edge. */
const aim = (tree, carried, key, part, depth = 0, open) => {
  const rows = rowsOf(tree, open);
  const row = key === null ? rows.length : rows.findIndex((r) => r.key === key);
  const { into, before, onto } = t.aimDrop(tree, rows, carried, { row, part, depth });
  return `${into}${onto ? " onto" : ` < ${before ?? "end"}`}`;
};

test("drop on the middle of a folder files into it", () => {
  assert.equal(aim(shop(), ["edge"], "/Northwind", 0.5), "/Northwind onto");
  assert.equal(aim(shop(), ["edge"], "/Northwind", 0.1), "/ < /Northwind");
  // Its lower edge, while it is open, is its first row.
  assert.equal(aim(shop(), ["edge"], "/Northwind", 0.9), "/Northwind < /Northwind/Production");
  // Closed, it is the row after it.
  const closed = (k) => k !== "/Acme";
  assert.equal(aim(shop(), ["edge"], "/Acme", 0.9, 0, closed), "/ < /Northwind");
});

test("drop between rows picks the half the pointer is on", () => {
  assert.equal(aim(shop(), ["logs"], "web2", 0.2, 2), "/Acme/Production < web2");
  assert.equal(aim(shop(), ["logs"], "web1", 0.8, 2), "/Acme/Production < web2");
  assert.equal(aim(shop(), ["logs"], "edge", 0.1), "/ < edge");
});

test("under a folder's last row, sliding left leaves the folder", () => {
  const tree = shop();
  assert.equal(aim(tree, ["edge"], "web2", 0.9, 2), "/Acme/Production < end");
  assert.equal(aim(tree, ["edge"], "web2", 0.9, 1), "/Acme < /Acme/Staging");
  // Only as far as the next row allows.
  assert.equal(aim(tree, ["edge"], "web2", 0.9, 0), "/Acme < /Acme/Staging");
  assert.equal(aim(tree, ["edge"], "media", 0.9, 1), "/Acme < end");
  assert.equal(aim(tree, ["edge"], "media", 0.9, 0), "/ < /Northwind");
  // Below everything, on any level.
  assert.equal(aim(tree, ["edge"], null, 0, 0), "/ < end");
  assert.equal(aim(tree, ["edge"], null, 0, 3), "/Northwind < end");
});

test("a dragged folder is never a place to drop", () => {
  const tree = shop();
  for (const key of ["/Acme", "/Acme/Production", "web1", "media"]) {
    for (const part of [0.1, 0.5, 0.9]) {
      const where = aim(tree, ["/Acme"], key, part, 2);
      assert.ok(!where.startsWith("/Acme"), `${key} at ${part} gave ${where}`);
    }
  }
  // Anywhere over itself means where it already is.
  assert.equal(aim(tree, ["/Acme"], "web1", 0.5, 0), "/ < /Northwind");
});

test("an empty list still takes a drop", () => {
  assert.equal(aim(t.buildTree([]), [], null, 0), "/ < end");
});

test("dropping where a row already is changes nothing", () => {
  const tree = shop();
  const before = t.layoutOf(tree);
  for (const { key, depth } of rowsOf(tree)) {
    const rows = rowsOf(tree);
    const row = rows.findIndex((r) => r.key === key);
    for (const part of [0.05, 0.95]) {
      const drop = t.aimDrop(tree, rows, [key], { row, part, depth });
      const after = t.moveRows(tree, [key], drop.into, drop.before);
      assert.deepEqual(t.layoutOf(after.tree), before, `${key} at ${part}: ${drop.into} < ${drop.before}`);
    }
  }
});

test("1,000 servers build and list quickly", () => {
  const many = Array.from({ length: 1000 }, (_, i) => ({ id: `s${i}`, group: `G${Math.floor(i / 20)}/Sub ${i % 4 ? "a" : "b"}`, sortOrder: i }));
  const start = performance.now();
  for (let i = 0; i < 10; i += 1) t.visibleRows(t.buildTree(many), () => true);
  const each = (performance.now() - start) / 10;
  assert.ok(each < 40, `${each.toFixed(1)} ms per build`);
});
