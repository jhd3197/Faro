// Undo / redo for file operations (Plan 38). One history for every pane in
// the window, like Explorer: Ctrl+Z in either pane undoes the latest
// operation. Kept in memory only.
//
// Every inverse is guarded so an undo never costs the user work:
// - a rename / move goes back only if the moved item is still there and the
//   old name is free (never replaces anything);
// - undoing a copy asks before permanently deleting a folder or removing
//   a file whose size or modification time changed or couldn't be checked;
// - a new folder is removed only while it is empty;
// - a trashed item comes back only if its old path is free.
//
// No runtime imports (types only), so the node tests can load this file on
// its own.

import type { DirEntry, SessionId } from "../types";

export interface Stamp {
  size: number;
  modified?: number;
  kind: DirEntry["kind"];
}

export interface CopyPair {
  from: string;
  to: string;
  /** How `to` looked right after the copy; null when it wasn't listed. */
  stamp: Stamp | null;
}

export interface TrashedItem {
  path: string;
  /** Host token to restore it; null when the host can't restore. */
  restore: string | null;
}

export type UndoOp =
  | { kind: "rename"; from: string; to: string }
  | { kind: "move"; pairs: { from: string; to: string }[]; dest: string }
  | { kind: "copy"; pairs: CopyPair[]; duplicate?: boolean }
  | { kind: "mkdir"; path: string }
  | { kind: "trash"; items: TrashedItem[] };

export type UndoEntry = UndoOp & { id: number; sessionId: SessionId };

/** What running an inverse needs from the host. A subset of the adapter. */
export interface UndoRunner {
  listDirectory(sessionId: SessionId, path: string): Promise<DirEntry[]>;
  rename(sessionId: SessionId, from: string, to: string): Promise<void>;
  /** Rename that refuses when `to` exists. Without it the runner checks the
   *  listing first, which leaves a small race. */
  renameNoReplace?(sessionId: SessionId, from: string, to: string): Promise<void>;
  remove(sessionId: SessionId, path: string, recursive: boolean): Promise<void>;
  mkdir(sessionId: SessionId, path: string): Promise<void>;
  copy?(sessionId: SessionId, from: string, to: string): Promise<void>;
  canTrash?(sessionId: SessionId): boolean;
  trash?(sessionId: SessionId, paths: string[]): Promise<TrashResult[]>;
  restoreTrashed?(sessionId: SessionId, tokens: string[]): Promise<RestoreResult[]>;
}

export interface TrashResult {
  path: string;
  ok: boolean;
  restore?: string | null;
  error?: { kind?: string; message?: string } | null;
}

export interface RestoreResult {
  token: string;
  path?: string | null;
  ok: boolean;
  error?: { kind?: string; message?: string } | null;
}

export interface UndoOutcome {
  /** Short sentence for a toast: "Undid rename a.txt → b.txt". */
  message: string;
  ok: boolean;
  /** The user chose to keep the copies. No failure to report. */
  canceled?: boolean;
  /** Folders whose listing changed, so panes showing them can reload. */
  touched: string[];
}

// ---- path helpers (no imports) ---------------------------------------------

function isWin(p: string) {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}
export function parentDir(p: string): string {
  const i = isWin(p) ? Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) : p.lastIndexOf("/");
  if (i < 0) return ".";
  if (i === 0) return "/";
  if (isWin(p) && i === 2) return p.slice(0, 3);
  return p.slice(0, i);
}
export function leafName(p: string): string {
  const i = isWin(p) ? Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) : p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}
function sameName(a: string, b: string, path: string) {
  return isWin(path) ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function count(n: number, one: string, many = one + "s") {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

// ---- describing ------------------------------------------------------------

/** "rename a.txt → b.txt", "move 3 items to www". */
export function describe(op: UndoOp, trashName = "the trash"): string {
  switch (op.kind) {
    case "rename":
      return `rename ${leafName(op.from)} → ${leafName(op.to)}`;
    case "move":
      return op.pairs.length === 1
        ? `move ${leafName(op.pairs[0].from)} to ${leafName(op.dest) || op.dest}`
        : `move ${count(op.pairs.length, "item")} to ${leafName(op.dest) || op.dest}`;
    case "copy":
      if (op.duplicate) return `duplicate ${leafName(op.pairs[0]?.from ?? "")}`;
      return op.pairs.length === 1 ? `paste ${leafName(op.pairs[0].to)}` : `paste ${count(op.pairs.length, "item")}`;
    case "mkdir":
      return `new folder ${leafName(op.path)}`;
    case "trash":
      return op.items.length === 1
        ? `move ${leafName(op.items[0].path)} to ${trashName}`
        : `move ${count(op.items.length, "item")} to ${trashName}`;
  }
}

/** Whether an undo for this op can run at all (trash needs tokens). */
export function canUndo(op: UndoOp): boolean {
  if (op.kind === "trash") return op.items.some((i) => i.restore);
  if (op.kind === "move") return op.pairs.length > 0;
  if (op.kind === "copy") return op.pairs.length > 0;
  return true;
}

/** OS trash can accept an item without giving Faro a way to put it back. */
export function trashRecovery(items: TrashedItem[], trashName: string) {
  const manual = items.filter(i => !i.restore);
  const available = items.length - manual.length;
  return {
    undoLabel: manual.length ? `Undo (${available} of ${items.length})` : "Undo",
    instructions: manual.length ? manualRestore(manual, trashName) : "",
  };
}

function manualRestore(items: TrashedItem[], trashName: string): string {
  const what = items.length === 1 ? "this item" : "these items";
  return `Open ${trashName} to restore ${what} manually.\n${items.map(i => i.path).join("\n")}`;
}

/** A stamp describes only the entry itself. A directory's timestamp cannot
 *  tell us whether files inside it have been edited. */
export function stampOf(e: DirEntry): Stamp {
  return { size: e.size, modified: e.modified, kind: e.kind };
}
export function unchanged(stamp: Stamp | null, now: DirEntry | undefined): boolean {
  if (!now) return false;
  if (!stamp) return false;
  if (stamp.kind !== now.kind || stamp.modified == null) return false;
  if (stamp.kind === "directory") return stamp.modified === now.modified;
  return stamp.size === now.size && stamp.modified === now.modified;
}

// ---- history ---------------------------------------------------------------

const CAP = 50;
let past: UndoEntry[] = [];
let future: UndoEntry[] = [];
let nextId = 1;
let version = 0;
const listeners = new Set<() => void>();
const appliedListeners = new Set<(touched: string[], sessionId: SessionId) => void>();

function emit() {
  version++;
  for (const l of listeners) l();
}

export function subscribeUndo(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
export function undoVersion(): number {
  return version;
}
/** Called after an undo or redo changed folders, so panes can reload. */
export function onUndoApplied(l: (touched: string[], sessionId: SessionId) => void): () => void {
  appliedListeners.add(l);
  return () => appliedListeners.delete(l);
}

/** Record a finished operation. Clears redo. Returns the entry id. */
export function recordOp(sessionId: SessionId, op: UndoOp): number {
  if (!canUndo(op)) return 0;
  const entry = { ...op, id: nextId++, sessionId } as UndoEntry;
  past.push(entry);
  if (past.length > CAP) past = past.slice(past.length - CAP);
  future = [];
  emit();
  return entry.id;
}

export function peekUndo(): UndoEntry | null {
  return past[past.length - 1] ?? null;
}
export function peekRedo(): UndoEntry | null {
  return future[future.length - 1] ?? null;
}

/** Forget a connection's history (its session closed). */
export function dropSession(sessionId: SessionId): void {
  const before = past.length + future.length;
  past = past.filter((e) => e.sessionId !== sessionId);
  future = future.filter((e) => e.sessionId !== sessionId);
  if (past.length + future.length !== before) emit();
}

/** Test hook: how deep each stack is. */
export function historySizes(): { past: number; future: number } {
  return { past: past.length, future: future.length };
}

/** Test hook: start over. */
export function resetUndo(): void {
  past = [];
  future = [];
  nextId = 1;
  emit();
}

// ---- running ---------------------------------------------------------------

type Ask = (question: string, permanent: boolean) => Promise<boolean>;

interface Step {
  canceled?: boolean;
  /** The part that succeeded, as an op for the other stack. Null: nothing did. */
  done: UndoOp | null;
  /** The part that could not run and stays where it was. Null: all ran. */
  left: UndoOp | null;
  problems: string[];
  touched: string[];
}

async function listing(r: UndoRunner, sid: SessionId, dir: string, cache: Map<string, DirEntry[] | null>) {
  if (!cache.has(dir)) {
    try {
      cache.set(dir, await r.listDirectory(sid, dir));
    } catch {
      cache.set(dir, null);
    }
  }
  return cache.get(dir) ?? null;
}

async function findEntry(r: UndoRunner, sid: SessionId, path: string, cache: Map<string, DirEntry[] | null>) {
  const list = await listing(r, sid, parentDir(path), cache);
  return list?.find((e) => sameName(e.name, leafName(path), path));
}

async function safeRename(r: UndoRunner, sid: SessionId, from: string, to: string, cache: Map<string, DirEntry[] | null>) {
  if (!(await findEntry(r, sid, from, cache))) throw new Error(`${leafName(from)} is no longer there`);
  // A case-only rename ("Notes" ↔ "notes" on Windows) is the same entry.
  const caseOnly = parentDir(from) === parentDir(to) && sameName(leafName(from), leafName(to), to);
  if (!caseOnly && (await findEntry(r, sid, to, cache))) throw new Error(`${leafName(to)} already exists`);
  if (r.renameNoReplace && !caseOnly) await r.renameNoReplace(sid, from, to);
  else await r.rename(sid, from, to);
  cache.delete(parentDir(from));
  cache.delete(parentDir(to));
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** Move pairs back (`back`) or forward again. */
async function runPairs(
  r: UndoRunner,
  sid: SessionId,
  pairs: { from: string; to: string }[],
  back: boolean
): Promise<{ ok: { from: string; to: string }[]; failed: { from: string; to: string }[]; problems: string[] }> {
  const cache = new Map<string, DirEntry[] | null>();
  const ok: { from: string; to: string }[] = [];
  const failed: { from: string; to: string }[] = [];
  const problems: string[] = [];
  for (const p of pairs) {
    const [src, dst] = back ? [p.to, p.from] : [p.from, p.to];
    try {
      await safeRename(r, sid, src, dst, cache);
      ok.push(p);
    } catch (e) {
      failed.push(p);
      problems.push(errText(e));
    }
  }
  return { ok, failed, problems };
}

async function removeCreated(
  r: UndoRunner, sid: SessionId, paths: string[], confirmedFolders: "trash" | ReadonlySet<string>
): Promise<{ ok: string[]; failed: string[]; problems: string[] }> {
  const ok: string[] = [];
  const failed: string[] = [];
  const problems: string[] = [];
  if (confirmedFolders === "trash") {
    const res = await r.trash!(sid, paths);
    for (const t of res) {
      if (t.ok) ok.push(t.path);
      else {
        failed.push(t.path);
        problems.push(t.error?.message ?? `couldn't remove ${leafName(t.path)}`);
      }
    }
    return { ok, failed, problems };
  }
  for (const p of paths) {
    try {
      // Never upgrade a file removal to recursive based on a later listing.
      await r.remove(sid, p, confirmedFolders.has(p));
      ok.push(p);
    } catch (err) {
      failed.push(p);
      problems.push(errText(err));
    }
  }
  return { ok, failed, problems };
}

async function invert(r: UndoRunner, e: UndoEntry, ask: Ask, trashName: string): Promise<Step> {
  const sid = e.sessionId;
  switch (e.kind) {
    case "rename": {
      const res = await runPairs(r, sid, [{ from: e.from, to: e.to }], true);
      return {
        done: res.ok.length ? e : null,
        left: res.ok.length ? null : e,
        problems: res.problems,
        touched: [parentDir(e.from), parentDir(e.to)],
      };
    }
    case "move": {
      const res = await runPairs(r, sid, e.pairs, true);
      return {
        done: res.ok.length ? { kind: "move", pairs: res.ok, dest: e.dest } : null,
        left: res.failed.length ? { kind: "move", pairs: res.failed, dest: e.dest } : null,
        problems: res.problems,
        touched: [e.dest, ...e.pairs.map((p) => parentDir(p.from))],
      };
    }
    case "copy": {
      const cache = new Map<string, DirEntry[] | null>();
      const present: CopyPair[] = [];
      const folders = new Set<string>();
      let changed = false;
      for (const p of e.pairs) {
        const now = await findEntry(r, sid, p.to, cache);
        if (!now) continue; // already gone: nothing to undo for it
        present.push(p);
        if (now.kind === "directory") folders.add(p.to);
        if (!unchanged(p.stamp, now)) changed = true;
      }
      if (present.length === 0) {
        return { done: null, left: null, problems: ["the copies are already gone"], touched: [] };
      }
      const paths = present.map((p) => p.to);
      const permanent = !(r.trash && r.canTrash?.(sid));
      if (changed || (permanent && folders.size > 0)) {
        const copies = paths.length === 1 ? "this copy" : `these ${paths.length} copies`;
        const warning = folders.size > 0
          ? "Files inside may have changed since you copied them."
          : "The copy may have changed.";
        const question = permanent
          ? `Permanently delete ${copies}${folders.size ? " and everything inside" : ""}?`
          : `Move ${copies} to ${trashName}?`;
        const yes = await ask(`${warning} ${question}\n\n${paths.join("\n")}`, permanent);
        if (!yes) return { canceled: true, done: null, left: e, problems: [], touched: [] };
      }
      const res = await removeCreated(r, sid, paths, permanent ? folders : "trash");
      const okSet = new Set(res.ok);
      const failed = present.filter((p) => !okSet.has(p.to));
      return {
        done: res.ok.length ? { kind: "copy", pairs: present.filter((p) => okSet.has(p.to)), duplicate: e.duplicate } : null,
        left: failed.length ? { kind: "copy", pairs: failed, duplicate: e.duplicate } : null,
        problems: res.problems,
        touched: [...new Set(present.map((p) => parentDir(p.to)))],
      };
    }
    case "mkdir": {
      try {
        // Non-recursive: a folder that has gained files is left alone.
        await r.remove(sid, e.path, false);
        return { done: e, left: null, problems: [], touched: [parentDir(e.path)] };
      } catch (err) {
        return { done: null, left: e, problems: [`${leafName(e.path)} isn't empty or can't be removed (${errText(err)})`], touched: [] };
      }
    }
    case "trash": {
      const withToken = e.items.filter((i) => i.restore);
      if (!r.restoreTrashed || withToken.length === 0) {
        return { done: null, left: null, problems: [], touched: [] };
      }
      const res = await r.restoreTrashed(sid, withToken.map((i) => i.restore!));
      // Count a positive acknowledgement once, even for an incomplete or
      // duplicated reply. Only failed requests can be retried through Undo.
      const okTokens = new Set(res.filter(x => x.ok).map(x => x.token));
      const back: TrashedItem[] = [];
      const stuck: TrashedItem[] = [];
      for (const item of withToken) {
        if (okTokens.delete(item.restore!)) back.push(item);
        else stuck.push(item);
      }
      return {
        done: back.length ? { kind: "trash", items: back } : null,
        left: stuck.length ? { kind: "trash", items: stuck } : null,
        problems: res.filter((x) => !x.ok).map((x) => x.error?.message ?? "couldn't restore an item"),
        touched: [...new Set(back.map((i) => parentDir(i.path)))],
      };
    }
  }
}

async function replay(r: UndoRunner, e: UndoEntry): Promise<Step> {
  const sid = e.sessionId;
  switch (e.kind) {
    case "rename": {
      const res = await runPairs(r, sid, [{ from: e.from, to: e.to }], false);
      return { done: res.ok.length ? e : null, left: res.ok.length ? null : e, problems: res.problems, touched: [parentDir(e.from), parentDir(e.to)] };
    }
    case "move": {
      const res = await runPairs(r, sid, e.pairs, false);
      return {
        done: res.ok.length ? { kind: "move", pairs: res.ok, dest: e.dest } : null,
        left: res.failed.length ? { kind: "move", pairs: res.failed, dest: e.dest } : null,
        problems: res.problems,
        touched: [e.dest, ...e.pairs.map((p) => parentDir(p.from))],
      };
    }
    case "copy": {
      if (!r.copy) return { done: null, left: e, problems: ["this connection can't copy in place"], touched: [] };
      const done: CopyPair[] = [];
      const left: CopyPair[] = [];
      const problems: string[] = [];
      const cache = new Map<string, DirEntry[] | null>();
      for (const p of e.pairs) {
        try {
          if (await findEntry(r, sid, p.to, cache)) throw new Error(`${leafName(p.to)} already exists`);
          await r.copy(sid, p.from, p.to);
          cache.delete(parentDir(p.to));
          const now = await findEntry(r, sid, p.to, cache);
          done.push({ ...p, stamp: now ? stampOf(now) : null });
        } catch (err) {
          left.push(p);
          problems.push(errText(err));
        }
      }
      return {
        done: done.length ? { kind: "copy", pairs: done, duplicate: e.duplicate } : null,
        left: left.length ? { kind: "copy", pairs: left, duplicate: e.duplicate } : null,
        problems,
        touched: [...new Set(e.pairs.map((p) => parentDir(p.to)))],
      };
    }
    case "mkdir": {
      try {
        await r.mkdir(sid, e.path);
        return { done: e, left: null, problems: [], touched: [parentDir(e.path)] };
      } catch (err) {
        return { done: null, left: e, problems: [errText(err)], touched: [] };
      }
    }
    case "trash": {
      if (!r.trash) return { done: null, left: e, problems: ["the trash isn't available"], touched: [] };
      const res = await r.trash(sid, e.items.map((i) => i.path));
      const ok = res.filter((t) => t.ok).map((t) => ({ path: t.path, restore: t.restore ?? null }));
      const okPaths = new Set(ok.map((i) => i.path));
      const left = e.items.filter((i) => !okPaths.has(i.path));
      return {
        done: ok.length ? { kind: "trash", items: ok } : null,
        left: left.length ? { kind: "trash", items: left } : null,
        problems: res.filter((t) => !t.ok).map((t) => t.error?.message ?? `couldn't trash ${leafName(t.path)}`),
        touched: [...new Set(e.items.map((i) => parentDir(i.path)))],
      };
    }
  }
}

let running = false;

async function step(
  r: UndoRunner,
  dir: "undo" | "redo",
  ask: Ask,
  trashName: string,
  onlyId?: number
): Promise<UndoOutcome> {
  const from = dir === "undo" ? past : future;
  const entry = from[from.length - 1];
  if (!entry) return { ok: false, message: dir === "undo" ? "Nothing to undo" : "Nothing to redo", touched: [] };
  if (onlyId !== undefined && entry.id !== onlyId) {
    return { ok: false, message: "Something else changed since, so that can't be undone from here", touched: [] };
  }
  if (running) return { ok: false, message: "An undo is still running", touched: [] };
  running = true;
  const label = describe(entry, trashName);
  let res: Step;
  try {
    res = dir === "undo" ? await invert(r, entry, ask, trashName) : await replay(r, entry);
  } catch (e) {
    res = { done: null, left: entry, problems: [errText(e)], touched: [] };
  } finally {
    running = false;
  }
  if (res.canceled) return { ok: false, canceled: true, message: "Undo canceled", touched: [] };
  // Rewrite the stacks: what ran moves to the other stack, what didn't stays.
  if (dir === "undo") past.pop();
  else future.pop();
  if (res.left) {
    const kept = { ...res.left, id: entry.id, sessionId: entry.sessionId } as UndoEntry;
    if (dir === "undo") past.push(kept);
    else future.push(kept);
  }
  if (res.done && (dir === "undo" || canUndo(res.done))) {
    const moved = { ...res.done, id: nextId++, sessionId: entry.sessionId } as UndoEntry;
    if (dir === "undo") future.push(moved);
    else past.push(moved);
  }
  emit();
  const touched = [...new Set(res.touched)];
  if (touched.length) for (const l of appliedListeners) l(touched, entry.sessionId);

  const verb = dir === "undo" ? "Undid" : "Redid";
  if (entry.kind === "trash" && dir === "undo") {
    const restored = res.done?.kind === "trash" ? res.done.items : [];
    const returned = new Set(restored.map(i => i.path));
    const remaining = entry.items.filter(i => !returned.has(i.path));
    if (!remaining.length) {
      const what = restored.length === 1 ? leafName(restored[0].path) : count(restored.length, "item");
      return { ok: true, message: `Restored ${what} from ${trashName}`, touched };
    }
    const summary = `Restored ${restored.length} of ${entry.items.length} ${entry.items.length === 1 ? "item" : "items"}.`;
    return {
      ok: false,
      message: [summary, firstProblem(res.problems), manualRestore(remaining, trashName)].filter(Boolean).join("\n"),
      touched,
    };
  }
  if (dir === "redo" && res.done?.kind === "trash") {
    const { instructions } = trashRecovery(res.done.items, trashName);
    const summary = res.left
      ? `Moved ${count(res.done.items.length, "item")} to ${trashName}.`
      : `${verb} ${label}`;
    return { ok: !res.left, message: [summary, firstProblem(res.problems), instructions].filter(Boolean).join("\n"), touched };
  }
  if (res.done && !res.left) return { ok: true, message: `${verb} ${label}`, touched };
  if (res.done && res.left) {
    return { ok: false, message: `${verb} part of ${label}. ${firstProblem(res.problems)}`, touched };
  }
  return {
    ok: false,
    message: `Couldn't ${dir} ${label}: ${firstProblem(res.problems)}`,
    touched,
  };
}

function firstProblem(problems: string[]): string {
  if (problems.length === 0) return "";
  const head = problems[0].charAt(0).toUpperCase() + problems[0].slice(1);
  return problems.length > 1 ? `${head} (and ${problems.length - 1} more)` : head;
}

/** Undo the latest operation. `onlyId` undoes it only if it is still the
 *  latest (a toast's Undo button). */
export function undoLast(r: UndoRunner, ask: Ask, trashName = "the trash", onlyId?: number): Promise<UndoOutcome> {
  return step(r, "undo", ask, trashName, onlyId);
}
export function redoLast(r: UndoRunner, ask: Ask, trashName = "the trash"): Promise<UndoOutcome> {
  return step(r, "redo", ask, trashName);
}

// ---- routing keys / palette to a pane ---------------------------------------

type Handler = (dir: "undo" | "redo", onlyId?: number) => void;
let activeHandler: Handler | null = null;

/** The pane that last had focus registers here, so the palette and a toast's
 *  Undo button run through it (its confirm dialog, its status line). */
export function setActiveUndoHandler(h: Handler | null): void {
  activeHandler = h;
}
export function clearActiveUndoHandler(h: Handler): void {
  if (activeHandler === h) activeHandler = null;
}
/** Ask the active pane to undo / redo. False when no pane is mounted. */
export function requestUndo(dir: "undo" | "redo", onlyId?: number): boolean {
  if (!activeHandler) return false;
  activeHandler(dir, onlyId);
  return true;
}
