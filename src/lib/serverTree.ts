// The compact server list as a tree. A server only stores the path of its
// folder (`group`, "Acme Store/Production") and one flat position
// (`sortOrder`); this file turns the two into nested rows, and turns a change
// to the rows back into the two fields. No imports, so
// scripts/server-tree.test.mjs can load it on its own.

/** A row: a profile id, or "/" + the folder's path. "/" alone is the top level. */
export type RowKey = string;
export const ROOT: RowKey = "/";

export interface TreeServer {
  id: string;
  group?: string;
  sortOrder?: number;
}

/** What is saved about a folder itself, by path (profile-folders.json). */
export interface FolderInfo {
  /** Servers here are production. Unset takes the answer of the folder above. */
  production?: boolean;
  /** An empty folder's own place in the order its servers would give it. It
   *  keeps the folder: one without it goes when its last server does. */
  order?: number;
}
export type FolderMap = Record<string, FolderInfo>;

export interface ServerTree {
  /** The rows directly inside each folder, in order. Every folder has an entry. */
  kids: ReadonlyMap<RowKey, readonly RowKey[]>;
  /** The folder each row sits in. */
  parent: ReadonlyMap<RowKey, RowKey>;
}

export interface TreeRow {
  key: RowKey;
  depth: number;
}

/** A folder path that changed. Everything under `from` moved along with it. */
export interface FolderMove {
  from: string;
  to: string;
}

/** The rows after a change, and what it did to folder paths. */
export interface TreeChange {
  tree: ServerTree;
  moves: FolderMove[];
  /** The path of a folder that was taken away. */
  gone?: string;
}

export const isFolder = (key: RowKey) => key.startsWith("/");
export const folderKey = (path: string): RowKey => `/${path}`;
/** "Acme Store/Production" for its key, "" for the top level. */
export const folderPath = (key: RowKey) => key.slice(1);
export const folderName = (key: RowKey) => key.slice(key.lastIndexOf("/") + 1);
const childKey = (into: RowKey, name: string): RowKey => (into === ROOT ? `/${name}` : `${into}/${name}`);

/** The folder names in a group string. Spaces around a slash don't count. */
export function pathParts(group: string | undefined): string[] {
  return (group ?? "").split("/").map((part) => part.trim()).filter(Boolean);
}

/**
 * Nested rows from servers already in display order (saved positions first).
 *
 * A folder sits where its servers sit. That only works while its servers are
 * next to each other in the saved order, which Classic doesn't guarantee: it
 * can file a server into a folder without moving it. A level with such a
 * folder falls back to what Classic shows, loose servers first. Servers and
 * folders that never got a position go below the ones that did.
 */
export function buildTree(servers: readonly TreeServer[], folders: FolderMap = {}): ServerTree {
  const kids = new Map<RowKey, RowKey[]>([[ROOT, []]]);
  const parent = new Map<RowKey, RowKey>();
  const folder = (group: string | undefined): RowKey => {
    let at = ROOT;
    for (const name of pathParts(group)) {
      const key = childKey(at, name);
      if (!kids.has(key)) {
        kids.set(key, []);
        kids.get(at)!.push(key);
        parent.set(key, at);
      }
      at = key;
    }
    return at;
  };

  /** First and last place a folder's servers take, and how many have one. */
  const span = new Map<RowKey, { from: number; to: number; count: number; position: number }>();
  const position = new Map<RowKey, number>();
  let place = 0;
  for (const s of servers) {
    const into = folder(s.group);
    kids.get(into)!.push(s.id);
    parent.set(s.id, into);
    if (s.sortOrder === undefined) continue;
    position.set(s.id, s.sortOrder);
    for (let f = into; f !== ROOT; f = parent.get(f)!) {
      const seen = span.get(f);
      if (seen) {
        seen.to = place;
        seen.count += 1;
      } else span.set(f, { from: place, to: place, count: 1, position: s.sortOrder });
    }
    place += 1;
  }
  const together = (key: RowKey) => {
    const s = span.get(key);
    return !s || s.to - s.from + 1 === s.count;
  };
  const positionOf = (key: RowKey) => (isFolder(key) ? span.get(key)?.position : position.get(key));

  for (const [key, rows] of kids) {
    const loose = rows.filter((k) => !isFolder(k));
    const inside = rows.filter(isFolder);
    if (!inside.every(together)) {
      kids.set(key, [...loose, ...inside]);
      continue;
    }
    const placed = rows.filter((k) => positionOf(k) !== undefined);
    const lastLoose = placed.map(isFolder).lastIndexOf(false) + 1;
    kids.set(key, [
      ...placed.slice(0, lastLoose),
      ...loose.filter((k) => positionOf(k) === undefined),
      ...placed.slice(lastLoose),
      ...inside.filter((k) => positionOf(k) === undefined),
    ]);
  }

  // Empty folders, each above the first row with a later position.
  const orderOf = (path: string) => folders[path].order ?? Number.MAX_SAFE_INTEGER;
  for (const path of Object.keys(folders).sort((a, b) => orderOf(a) - orderOf(b))) {
    const parts = pathParts(path);
    const made = parts.map((_, i) => folderKey(parts.slice(0, i + 1).join("/"))).find((key) => !kids.has(key));
    if (!made) continue;
    folder(path);
    const rows = kids.get(parent.get(made)!)!;
    const at = rows.findIndex((k) => (positionOf(k) ?? -1) > orderOf(path));
    if (at >= 0) rows.splice(at, 0, rows.pop()!);
  }
  return { kids, parent };
}

/** The tree with every level (or only `only`) put through `sort`: servers
 *  first, then folders. */
export function sortTree(tree: ServerTree, sort: (rows: RowKey[]) => RowKey[], only?: RowKey): ServerTree {
  const kids = new Map(tree.kids);
  for (const [key, rows] of tree.kids) {
    if (only !== undefined && only !== key) continue;
    kids.set(key, [...sort(rows.filter((k) => !isFolder(k))), ...sort(rows.filter(isFolder))]);
  }
  return { kids, parent: tree.parent };
}

/** The rows on screen. With `keep` (a filter) only those rows, all open. */
export function visibleRows(
  tree: ServerTree,
  isOpen: (folder: RowKey) => boolean,
  keep?: ReadonlySet<RowKey> | null
): TreeRow[] {
  const out: TreeRow[] = [];
  const walk = (folder: RowKey, depth: number) => {
    for (const key of tree.kids.get(folder) ?? []) {
      if (keep && !keep.has(key)) continue;
      out.push({ key, depth });
      if (isFolder(key) && (keep || isOpen(key))) walk(key, depth + 1);
    }
  };
  walk(ROOT, 0);
  return out;
}

const allRows = (tree: ServerTree) => visibleRows(tree, () => true).map((r) => r.key);

/** The folders a row sits in, outermost first. */
export function trail(tree: ServerTree, key: RowKey): RowKey[] {
  const out: RowKey[] = [];
  for (let f = tree.parent.get(key); f && f !== ROOT; f = tree.parent.get(f)) out.unshift(f);
  return out;
}

/** Is `key` the folder itself, or somewhere inside it? */
export function holds(tree: ServerTree, folder: RowKey, key: RowKey): boolean {
  if (folder === ROOT) return true;
  const at = isFolder(key) ? key : tree.parent.get(key) ?? ROOT;
  return at === folder || at.startsWith(`${folder}/`);
}

/** Every server in a folder and the folders inside it, in order. */
export function serversIn(tree: ServerTree, folder: RowKey): string[] {
  return (tree.kids.get(folder) ?? []).flatMap((k) => (isFolder(k) ? serversIn(tree, k) : [k]));
}

/** The servers a selection stands for, folders included, each once. */
export function serversOf(tree: ServerTree, keys: Iterable<RowKey>): string[] {
  return [...new Set([...keys].flatMap((k) => (isFolder(k) ? serversIn(tree, k) : [k])))];
}

/** How many servers each folder holds; with `keep`, how many of those. */
export function folderCounts(tree: ServerTree, keep?: ReadonlySet<RowKey> | null): Map<RowKey, number> {
  const out = new Map<RowKey, number>();
  for (const [key] of tree.parent) {
    if (isFolder(key) || (keep && !keep.has(key))) continue;
    for (const f of trail(tree, key)) out.set(f, (out.get(f) ?? 0) + 1);
  }
  return out;
}

/** The given rows in list order, without the ones a folder among them holds. */
export function topmost(tree: ServerTree, keys: Iterable<RowKey>): RowKey[] {
  const picked = new Set(keys);
  const folders = [...picked].filter(isFolder);
  return allRows(tree).filter((k) => picked.has(k) && !folders.some((f) => f !== k && holds(tree, f, k)));
}

/** A copy of the tree to change: take rows out, put them in elsewhere. */
function edit(tree: ServerTree) {
  const kids = new Map([...tree.kids].map(([key, rows]) => [key, [...rows]]));
  const parent = new Map(tree.parent);
  const moves: FolderMove[] = [];
  /** Take a row out of its folder. A folder keeps its own rows for `put`. */
  const take = (key: RowKey): number => {
    const rows = kids.get(parent.get(key)!)!;
    const at = rows.indexOf(key);
    rows.splice(at, 1);
    return at;
  };
  /** Put a row that was taken out into `home` at `at`; returns the next place.
   *  A folder beside one with the same name joins it: a folder is its path. */
  const put = (key: RowKey, home: RowKey, at: number, name = folderName(key)): number => {
    const rows = kids.get(home)!;
    if (!isFolder(key)) {
      rows.splice(at, 0, key);
      parent.set(key, home);
      return at + 1;
    }
    const next = childKey(home, name);
    const held = kids.get(key) ?? [];
    kids.delete(key);
    parent.delete(key);
    if (!kids.has(next)) {
      kids.set(next, []);
      parent.set(next, home);
      rows.splice(at, 0, next);
      at += 1;
    }
    for (const row of held) put(row, next, kids.get(next)!.length);
    return at;
  };
  /** `put`, noting the folder's new path. */
  const settle = (key: RowKey, home: RowKey, at: number, name?: string): number => {
    const to = isFolder(key) ? childKey(home, name ?? folderName(key)) : key;
    if (to !== key) moves.push({ from: folderPath(key), to: folderPath(to) });
    return put(key, home, at, name);
  };
  return { tree: { kids, parent }, kids, parent, moves, take, settle };
}

/** Move rows into a folder, before one of its rows or at its end. `name`
 *  renames the folder being moved. */
export function moveRows(
  tree: ServerTree,
  keys: Iterable<RowKey>,
  into: RowKey,
  before: RowKey | null,
  name?: string
): TreeChange {
  const carried = topmost(tree, keys);
  if (carried.some((k) => isFolder(k) && holds(tree, k, into))) return { tree, moves: [] };
  const next = edit(tree);
  for (const key of carried) next.take(key);
  const rows = next.kids.get(into)!;
  let at = before ? rows.indexOf(before) : -1;
  if (at < 0) at = rows.length;
  for (const key of carried) at = next.settle(key, into, at, name);
  return { tree: next.tree, moves: next.moves };
}

/** A new folder at the end of `into`, with these rows moved into it. */
export function addFolder(tree: ServerTree, into: RowKey, name: string, keys: Iterable<RowKey> = []): TreeChange {
  const key = childKey(into, name);
  if (tree.kids.has(key)) return moveRows(tree, keys, key, null);
  const next = edit(tree);
  next.kids.set(key, []);
  next.parent.set(key, into);
  next.kids.get(into)!.push(key);
  return moveRows(next.tree, keys, key, null);
}

/** Give a folder another name, in place. */
export function renameFolder(tree: ServerTree, key: RowKey, name: string): TreeChange {
  const into = tree.parent.get(key) ?? ROOT;
  const rows = tree.kids.get(into) ?? [];
  return moveRows(tree, [key], into, rows[rows.indexOf(key) + 1] ?? null, name);
}

/** Take a folder away and leave what it held in its place, one level up. */
export function removeFolder(tree: ServerTree, key: RowKey): TreeChange {
  const into = tree.parent.get(key) ?? ROOT;
  const next = edit(tree);
  let at = next.take(key);
  const held = next.kids.get(key) ?? [];
  // Gone first, so a folder of the same name inside it can take its path.
  next.kids.delete(key);
  next.parent.delete(key);
  for (const row of held) at = next.settle(row, into, at);
  return { tree: next.tree, moves: next.moves, gone: folderPath(key) };
}

/** What to save for a tree: each server's folder and position, and the
 *  folders with no server in them, which nothing else would remember. Both
 *  count along one order, so an empty folder can sit anywhere. */
export function layoutOf(tree: ServerTree): {
  servers: { id: string; group: string | undefined; sortOrder: number }[];
  empty: { path: string; order: number }[];
} {
  const servers: { id: string; group: string | undefined; sortOrder: number }[] = [];
  const empty: { path: string; order: number }[] = [];
  const counts = folderCounts(tree);
  visibleRows(tree, () => true).forEach(({ key }) => {
    const place = servers.length + empty.length;
    if (!isFolder(key)) servers.push({ id: key, group: folderPath(tree.parent.get(key)!) || undefined, sortOrder: place });
    else if (!counts.get(key)) empty.push({ path: folderPath(key), order: place });
  });
  return { servers, empty };
}

/** Where a folder is after some folders moved. A name nobody moved comes back
 *  as it was typed, spaces around its slashes included. */
export function movedPath(path: string, moves: readonly FolderMove[]): string {
  const clean = pathParts(path).join("/");
  for (const { from, to } of moves) {
    if (clean === from) return to;
    if (clean.startsWith(`${from}/`)) return to + clean.slice(from.length);
  }
  return path;
}

/** Something saved per folder path, after a change. It follows a folder that
 *  moved, and what is already saved at the new path wins. */
export function movedEntries<T>(saved: Record<string, T>, { moves, gone }: Pick<TreeChange, "moves" | "gone">): Record<string, T> {
  const paths = Object.keys(saved).filter((path) => gone === undefined || pathParts(path).join("/") !== gone);
  const stays = (path: string) => movedPath(path, moves) === path;
  return Object.fromEntries(
    [...paths.filter((path) => !stays(path)), ...paths.filter(stays)].map((path) => [movedPath(path, moves), saved[path]])
  );
}

/** What is saved for the folders that are there. A gateway can outlive its
 *  folder: older versions left it behind on a rename, and it says nothing
 *  about the next folder with that name. */
export function entriesIn<T>(tree: ServerTree, saved: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(saved).filter(([path]) => tree.kids.has(folderKey(pathParts(path).join("/")))));
}

/** Each folder's own gateway after a change. One that a folder got from the
 *  folder it was in goes along, unless there is one where it lands: its
 *  servers may not be reachable without. */
export function movedGateways(gateways: Record<string, string>, change: Pick<TreeChange, "moves" | "gone">): Record<string, string> {
  const out = movedEntries(gateways, change);
  const nearest = (saved: Record<string, string>, path: string) => {
    const own = new Map(Object.entries(saved).map(([group, id]) => [pathParts(group).join("/"), id]));
    for (const parts = pathParts(path); parts.length; parts.pop()) {
      const id = own.get(parts.join("/"));
      if (id) return id;
    }
    return undefined;
  };
  for (const { from, to } of change.moves) {
    const used = nearest(gateways, from);
    if (used && !nearest(out, to)) out[to] = used;
  }
  return out;
}

/** The folder settings to save after a change: they follow their folders,
 *  and folders the change emptied stay in the list. */
export function movedFolders(folders: FolderMap, change: TreeChange): FolderMap {
  const out: FolderMap = {};
  for (const [path, { production }] of Object.entries(movedEntries(folders, change))) {
    if (production !== undefined && change.tree.kids.has(folderKey(path))) out[path] = { production };
  }
  for (const { path, order } of layoutOf(change.tree).empty) out[path] = { ...out[path], order };
  return out;
}

/** What differs between two sets of saved entries; null = no longer there. */
export function changedEntries<T>(was: Record<string, T>, is: Record<string, T>): Record<string, T | null> {
  const paths = [...new Set([...Object.keys(was), ...Object.keys(is)])];
  return Object.fromEntries(
    paths.filter((path) => JSON.stringify(was[path]) !== JSON.stringify(is[path])).map((path) => [path, is[path] ?? null])
  );
}

/** Is a folder production? The nearest folder with an answer decides. */
export function isProduction(folders: FolderMap, group: string | undefined): boolean {
  for (const parts = pathParts(group); parts.length; parts.pop()) {
    const answer = folders[parts.join("/")]?.production;
    if (answer !== undefined) return answer;
  }
  return false;
}

/** `folders` with one folder marked, or no longer marked, as production. A
 *  mark that only repeats the folder above is left out. */
export function markProduction(folders: FolderMap, path: string, on: boolean): FolderMap {
  const above = isProduction(folders, pathParts(path).slice(0, -1).join("/"));
  const { production: _production, ...info } = folders[path] ?? {};
  if (above !== on) return { ...folders, [path]: { ...info, production: on } };
  const { [path]: _entry, ...rest } = folders;
  return folders[path]?.order === undefined ? rest : { ...rest, [path]: info };
}

export interface Drop {
  /** The folder the rows would land in. */
  into: RowKey;
  /** The row they would sit above; null puts them last. */
  before: RowKey | null;
  /** Dropping onto the folder itself, so there is no line to draw. */
  onto: boolean;
  /** Where the line goes: under this many rows, indented this deep. */
  gap: number;
  depth: number;
}

/**
 * Where a drop would land. `row` is the row under the pointer (past the end =
 * below the last one), `part` how far down it the pointer is (0 to 1) and
 * `depth` the level the pointer is indented to. The gap under the last row of
 * a folder belongs to several levels; sliding left picks an outer one.
 */
export function aimDrop(
  tree: ServerTree,
  rows: readonly TreeRow[],
  carried: readonly RowKey[],
  at: { row: number; part: number; depth: number }
): Drop {
  const carrier = (key: RowKey) => carried.find((c) => c === key || (isFolder(c) && holds(tree, c, key)));
  const others = (folder: RowKey) => (tree.kids.get(folder) ?? []).filter((k) => !carried.includes(k));
  const depthOf = (key: RowKey) => trail(tree, key).length;
  const top: Drop = { into: ROOT, before: others(ROOT)[0] ?? null, onto: false, gap: 0, depth: 0 };
  if (!rows.length) return top;

  const hit = rows[at.row];
  if (hit && isFolder(hit.key) && !carrier(hit.key) && at.part > 0.27 && at.part < 0.73) {
    return { into: hit.key, before: null, onto: true, gap: at.row + 1, depth: hit.depth + 1 };
  }
  let gap = !hit ? rows.length : at.part > 0.5 ? at.row + 1 : at.row;
  // A gap inside a folder being carried means "leave it where it is".
  const heldAt = (i: number) => {
    const c = rows[i] && carrier(rows[i].key);
    return c && isFolder(c) ? c : null;
  };
  while (gap > 0 && gap < rows.length && heldAt(gap) && heldAt(gap) === heldAt(gap - 1)) gap += 1;
  if (gap === 0) return top;

  const above = carrier(rows[gap - 1].key) ?? rows[gap - 1].key;
  // Right under an open folder: its first row.
  if (isFolder(above) && !carried.includes(above) && rows[gap] && tree.parent.get(rows[gap].key) === above) {
    return { into: above, before: others(above)[0] ?? null, onto: false, gap, depth: depthOf(above) + 1 };
  }
  // After that row, or after any folder it is the last row of.
  const choices: Drop[] = [];
  for (let key = above; key !== ROOT; ) {
    const into = tree.parent.get(key) ?? ROOT;
    const all = tree.kids.get(into) ?? [];
    const next = all.slice(all.indexOf(key) + 1).filter((k) => !carried.includes(k));
    choices.push({ into, before: next[0] ?? null, onto: false, gap, depth: depthOf(key) });
    if (next.length) break;
    key = into;
  }
  const outermost = choices[choices.length - 1];
  return choices.find((c) => c.depth <= Math.max(at.depth, outermost.depth)) ?? outermost;
}
