// When a finished transfer lists a folder again, and the web address of a file
// on a plain HTTP connection: `node --test scripts/transfer-reload.test.mjs`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

async function load(rel) {
  const source = ts.transpileModule(readFileSync(new URL(`../${rel}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}
const { writesInto, createTransferReload, BATCH_MS, SETTLE_MS } = await load("src/lib/transferReload.ts");
const { httpFileLink } = await load("src/lib/httpLink.ts");

const row = (id, status, destination, extra = {}) => ({ id, status, destination, kind: "upload", profileId: "web", ...extra });

test("only the folder a transfer writes into is affected", () => {
  const up = row("1", "done", "/var/www/app/index.html");
  assert.equal(writesInto(up, "/var/www/app", "web"), true);
  assert.equal(writesInto(up, "/var/www", "web"), true, "a new subfolder shows up in its parent");
  assert.equal(writesInto(up, "/", "web"), true);
  assert.equal(writesInto(up, "/var/www/app-old", "web"), false);
  assert.equal(writesInto(up, "/var/www/app", "db"), false, "another connection");
  assert.equal(writesInto(up, "/var/www/app", null), false, "an upload leaves this computer alone");
  const down = { id: "2", status: "done", kind: "download", destination: "C:\\Users\\Demo\\a.txt", profileId: "web" };
  assert.equal(writesInto(down, "c:\\users\\demo\\", null), true);
  assert.equal(writesInto(down, "C:\\Users\\Other", null), false);
  assert.equal(writesInto(down, "/Users/Demo", "web"), false, "a download leaves the server alone");
});

test("login-relative remote folders match, and unknown ones are listed to be safe", () => {
  assert.equal(writesInto(row("1", "done", "./site/a.txt"), ".", "web"), true);
  assert.equal(writesInto(row("1", "done", "site/a.txt"), "./site", "web"), true);
  assert.equal(writesInto(row("1", "done", "site/a.txt"), "./other", "web"), false);
  assert.equal(writesInto(row("1", "done", "/home/demo/a.txt"), ".", "web"), true);
});

function clock() {
  let now = 0, next = 1;
  const due = new Map();
  return {
    timers: { set: (fn, ms) => (due.set(next, { at: now + ms, fn }), next++), clear: (id) => due.delete(id) },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...due]) if (t.at <= now) { due.delete(id); t.fn(); }
    },
  };
}

test("many files make few reloads, and the last one is always listed", () => {
  const c = clock();
  let reloads = 0;
  const watch = createTransferReload(() => reloads++, c.timers);
  const total = 100;
  const rows = (done) => Array.from({ length: total }, (_, i) => row(`f${i}`, i < done ? "done" : "transferring", `/www/f${i}`));
  watch.update(rows(0), "/www", "web");
  for (let i = 1; i <= total; i++) { watch.update(rows(i), "/www", "web"); c.advance(100); }
  const during = reloads;
  c.advance(BATCH_MS);
  assert.ok(during >= 3 && during <= 6, `about one every ${BATCH_MS} ms over 10 s, got ${during}`);
  assert.ok(reloads === during || reloads === during + 1);
  const before = reloads;
  watch.update(rows(total), "/www", "web");
  c.advance(BATCH_MS * 2);
  assert.equal(reloads, before, "nothing new, nothing listed");
});

test("the end of the last transfer is listed at once; history and other folders are not", () => {
  const c = clock();
  let reloads = 0;
  const watch = createTransferReload(() => reloads++, c.timers);
  watch.update([row("old", "done", "/www/old")], "/www", "web");
  c.advance(BATCH_MS);
  assert.equal(reloads, 0, "rows that were already finished");
  watch.update([row("old", "done", "/www/old"), row("a", "transferring", "/www/a"), row("b", "done", "/srv/b")], "/www", "web");
  c.advance(BATCH_MS);
  assert.equal(reloads, 0, "another folder");
  watch.update([row("a", "done", "/www/a")], "/www", "web");
  c.advance(SETTLE_MS);
  assert.equal(reloads, 1);
  watch.update([row("a", "done", "/www/a"), row("c", "transferring", "/www/c")], "/www", "web");
  watch.update([row("a", "done", "/www/a"), row("c", "done", "/www/c")], "/www", "web");
  watch.stop();
  c.advance(BATCH_MS);
  assert.equal(reloads, 1, "a closed pane lists nothing");
});

test("a file's web address matches what Faro requests and never carries a password", () => {
  const http = (endpoint) => ({ protocol: "http", endpoint });
  assert.equal(httpFileLink(http("https://files.example.com/pub/"), "/a b/c#1.txt"), "https://files.example.com/pub/a%20b/c%231.txt");
  assert.equal(httpFileLink(http("files.example.com/pub"), "/x.zip"), "https://files.example.com/pub/x.zip");
  assert.equal(httpFileLink(http("http://me:secret@files.example.com/"), "/x.zip"), "http://files.example.com/x.zip");
  assert.equal(httpFileLink(http("https://example.com/dl/tool.zip"), "/tool.zip"), "https://example.com/dl/tool.zip", "a connection to one file");
  assert.equal(httpFileLink({ protocol: "sftp", endpoint: "x" }, "/x"), null);
  assert.equal(httpFileLink(http(""), "/x"), null);
  assert.equal(httpFileLink(null, "/x"), null);
});
