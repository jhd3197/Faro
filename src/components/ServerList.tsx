// The compact server list (Settings › Appearance › Server list): one line per
// server, folders inside folders, a filter on top, and the open servers above
// the rest. ServerRail is the other list. What can be done with a server is
// shared (useServerActions); order and folders come from lib/serverTree.
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowDownAZ,
  ChevronsLeft,
  ChevronsRight,
  Download,
  Flag,
  FlagOff,
  Folder,
  FolderInput,
  FolderMinus,
  FolderPlus,
  HardDrive,
  House,
  Plug,
  Plus,
  Radio,
  Search,
  TextCursorInput,
  Trash2,
  Undo2,
  Upload,
  UserPlus,
  X,
} from "lucide-react";
import { InlineRename } from "@faro/file-ui";
import { CfForwardsRail } from "./CfForwardsRail";
import type { MenuItem } from "./ContextMenu";
import { FolderRow, INDENT, ROW, rowId, ServerIcon, ServerRow, SiteRow, Waiting, type LinkState } from "./ServerListRow";
import { useListDrag } from "@/hooks/useListDrag";
import { useServerActions } from "@/hooks/useServerActions";
import { accessSummary } from "@/lib/agentAccess";
import { cn } from "@/lib/cn";
import { toastError } from "@/lib/errors";
import { useKeybinding, useKeyOf } from "@/lib/keybindings";
import { beginFileNavigation, browseLocalFiles, openSite } from "@/lib/linkTarget";
import { profileAddress, profileRoute, searchFields } from "@/lib/profileInfo";
import { applySort, orderProfiles, rangeBetween } from "@/lib/railOps";
import { searchFilter } from "@/lib/serverSearch";
import {
  addFolder,
  aimDrop,
  buildTree,
  folderCounts,
  folderKey,
  folderName,
  folderPath,
  holds,
  isFolder,
  isProduction,
  markProduction,
  movedFolders,
  movedPath,
  moveRows,
  pathParts,
  removeFolder,
  renameFolder,
  ROOT,
  serversIn,
  serversOf,
  sortTree,
  topmost,
  trail,
  visibleRows,
  type Drop,
  type FolderMap,
  type FolderMove,
  type RowKey,
  type TreeChange,
} from "@/lib/serverTree";
import { keyCombo } from "@/lib/shortcuts";
import { isClipped } from "@/lib/truncation";
import { PROTOCOL_LABEL, type ConnectionProfile, type OrganizationChange } from "@/lib/types";
import { useBridge } from "@/stores/bridgeStore";
import { useConnections } from "@/stores/connectionsStore";
import { useFocusedItem } from "@/stores/focusStore";
import { useLayout } from "@/stores/layoutStore";
import { setSetting, useSettings } from "@/stores/settingsStore";
import { useSites, type SiteShortcut } from "@/stores/sitesStore";

/** A line on screen: a folder or server of the tree, a server's saved site, or
 *  the name field of a folder that is being made. */
interface Item {
  key: string;
  depth: number;
  site?: SiteShortcut;
  draft?: boolean;
}
const DRAFT = "+";
const siteKey = (id: string) => `@${id}`;
const isSite = (key: string) => key.startsWith("@");
const clean = (group: string) => pathParts(group).join("/");
const EMPTY: ReadonlySet<string> = new Set();

interface Picked {
  keys: ReadonlySet<string>;
  /** Where the keyboard is. */
  cursor: string | null;
}
const NOTHING: Picked = { keys: EMPTY, cursor: null };

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function ServerList() {
  const profiles = useConnections((s) => s.profiles);
  const folders = useConnections((s) => s.folders);
  const sessions = useConnections((s) => s.sessions);
  const connectingIds = useConnections((s) => s.connectingIds);
  const activeProfileId = useConnections((s) => s.activeProfileId);
  const canUndo = useConnections((s) => s.organizationHistory.length > 0);
  const arrange = useConnections((s) => s.arrange);
  const allSites = useSites((s) => s.sites);
  const activeSites = useSites((s) => s.activeByProfile);
  const browseLocal = useLayout((s) => s.browseLocal);
  const openDialog = useLayout((s) => s.openDialog);
  const single = useSettings((s) => s.browserLayout === "single");
  const hidden = useSettings((s) => s.serverListHidden);
  const closedGroups = useSettings((s) => s.railCollapsedGroups);
  const railSort = useSettings((s) => s.railSort);
  const bridgeRunning = useBridge((s) => s.status.running);
  const approvals = useBridge((s) => s.approvals.length);
  const keyOf = useKeyOf();

  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Picked>(NOTHING);
  const anchor = useRef<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  /** A new folder waiting for its name, and the rows that go into it. */
  const [draft, setDraft] = useState<{ into: RowKey; carry: RowKey[] } | null>(null);
  const [note, setNote] = useState<{ text: string; undo: boolean } | null>(null);
  const [flash, setFlash] = useState<ReadonlySet<string>>(EMPTY);
  const [opening, setOpening] = useState<string | null>(null);
  /** Servers whose sites are folded away. */
  const [foldedSites, setFoldedSites] = useState<ReadonlySet<string>>(EMPTY);
  /** Closed folders a drag is holding open. */
  const [sprung, setSprung] = useState<RowKey[]>([]);

  const treeRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const footRef = useRef<FootHandle>(null);

  const actions = useServerActions({
    onRename: (p) => rename(p.id),
    onBulkDeleted: () => setPicked(NOTHING),
  });

  // ---- the rows ----

  const byId = useMemo(() => new Map(profiles.map((p) => [p.id, p])), [profiles]);
  const ordered = useMemo(() => orderProfiles(profiles), [profiles]);
  /** The saved order. Every change is made to this one. */
  const tree = useMemo(() => buildTree(ordered, folders), [ordered, folders]);
  const nameOf = (key: RowKey) => (isFolder(key) ? folderName(key) : byId.get(key)?.name ?? "");
  const byName = (keys: RowKey[], sort: "az" | "za") =>
    applySort(keys.map((key) => ({ key, name: nameOf(key) })), sort).map((r) => r.key);
  // A–Z / Z–A is a view over the saved order, never a rewrite of it.
  const sorted = railSort === "az" || railSort === "za" ? railSort : null;
  const shown = useMemo(
    () => (sorted ? sortTree(tree, (keys) => byName(keys, sorted)) : tree),
    [tree, sorted, byId] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const filtering = !!query.trim();
  /** The matches, best first. */
  const hits = useMemo(() => (query.trim() ? searchFilter(ordered, query, searchFields).map((p) => p.id) : null), [ordered, query]);
  const keep = useMemo(() => hits && new Set(hits.flatMap((id) => [id, ...trail(tree, id)])), [hits, tree]);
  const counts = useMemo(() => folderCounts(tree, keep), [tree, keep]);

  const closed = useMemo(() => new Set(closedGroups.map(clean)), [closedGroups]);
  const rows = useMemo(
    () => visibleRows(shown, (f) => !closed.has(folderPath(f)) || sprung.includes(f), keep),
    [shown, closed, sprung, keep]
  );
  const sitesByServer = useMemo(() => {
    const out = new Map<string, SiteShortcut[]>();
    for (const site of allSites) out.set(site.profileId, [...(out.get(site.profileId) ?? []), site]);
    return out;
  }, [allSites]);

  const items = useMemo(() => {
    const out: Item[] = [];
    for (const { key, depth } of rows) {
      out.push({ key, depth });
      if (isFolder(key) || foldedSites.has(key)) continue;
      for (const site of sitesByServer.get(key) ?? []) out.push({ key: siteKey(site.id), depth: depth + 1, site });
    }
    if (draft) {
      // Last in its folder, where the new one will be.
      let at = out.findIndex((it) => it.key === draft.into);
      const depth = at < 0 ? 0 : out[at].depth + 1;
      at = at < 0 ? out.length : at + 1;
      while (at < out.length && out[at].depth >= depth) at += 1;
      out.splice(at, 0, { key: DRAFT, depth, draft: true });
    }
    return out;
  }, [rows, foldedSites, sitesByServer, draft]);

  // Only rows on screen count as selected, so no key acts on one that a closed
  // folder hides.
  const { selected, cursor } = useMemo(() => {
    const keys = items.filter((it) => picked.keys.has(it.key)).map((it) => it.key);
    return { selected: new Set(keys), cursor: items.some((it) => it.key === picked.cursor) ? picked.cursor : null };
  }, [items, picked]);
  /** The selected folders and servers. */
  const chosen = () => [...selected].filter((key) => !isSite(key));

  const pick = (keys: string[], at: string | null = keys[0] ?? null) => {
    anchor.current = at;
    setPicked({ keys: new Set(keys), cursor: at });
    if (at && byId.has(at)) useFocusedItem.getState().setItem({ kind: "server", profileId: at });
  };

  const glide = useGlide(listRef, items);
  const reveal = useReveal(treeRef, listRef, items);

  // ---- open and closed folders ----

  const setOpen = (keys: RowKey[], open: boolean) => {
    const paths = keys.map(folderPath);
    const rest = useSettings.getState().railCollapsedGroups.filter((g) => !paths.includes(clean(g)));
    setSetting("railCollapsedGroups", open ? rest : [...rest, ...paths]);
  };
  const isClosed = (key: RowKey) => closed.has(folderPath(key));
  const toggle = (key: RowKey) => {
    if (keep) return; // a filtered list shows everything it found
    glide();
    setOpen([key], isClosed(key));
  };
  /** Open every folder around a row and scroll to it. */
  const uncover = (key: RowKey, from = tree) => {
    const shut = trail(from, key).filter(isClosed);
    if (shut.length) setOpen(shut, true);
    reveal(key);
  };
  const toggleSites = (id: string) => {
    glide();
    setFoldedSites((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };

  // The server in front changed, from anywhere (Open, the palette, a link):
  // show it and select it. Not when one was only closed and another took its
  // place; that would take the list away from the row the user is at.
  const lastActive = useRef<string | null>(null);
  useEffect(() => {
    const last = lastActive.current;
    lastActive.current = activeProfileId;
    if (!activeProfileId || !byId.has(activeProfileId)) return;
    if (last && !actions.connectedIds.has(last)) return;
    uncover(activeProfileId);
    if (!filtering && selected.size < 2) pick([activeProfileId]);
  }, [activeProfileId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- changes to the order and the folders ----

  const noteTimer = useRef<number>();
  const flashTimer = useRef<number>();
  useEffect(() => () => {
    window.clearTimeout(noteTimer.current);
    window.clearTimeout(flashTimer.current);
  }, []);
  const say = (text: string, undoable = false) => {
    window.clearTimeout(noteTimer.current);
    setNote({ text, undo: undoable });
    noteTimer.current = window.setTimeout(() => setNote(null), 7000);
  };
  const light = (keys: RowKey[]) => {
    window.clearTimeout(flashTimer.current);
    setFlash(new Set(keys));
    flashTimer.current = window.setTimeout(() => setFlash(EMPTY), 1100);
  };

  /** Folder moves by the change that made them, so an undo can keep closed
   *  folders closed. */
  const movesOf = useRef(new WeakMap<OrganizationChange, FolderMove[]>());
  /** Closed folders stay closed under their new path. Returns what to call
   *  once the change is saved (true) or didn't happen (false). */
  const followClosed = (moves: FolderMove[]) => {
    const before = useSettings.getState().railCollapsedGroups;
    const moved = before.filter((g) => movedPath(g, moves) !== g);
    if (!moved.length) return () => {};
    setSetting("railCollapsedGroups", [...new Set([...before, ...moved.map((g) => movedPath(g, moves))])]);
    return (saved: boolean) =>
      setSetting("railCollapsedGroups", saved ? useSettings.getState().railCollapsedGroups.filter((g) => !moved.includes(g)) : before);
  };

  /** Save a change and say what it did, with a way back. `wait`: keep the list
   *  as it is until it is saved, for a name field that can show the error. */
  const change = async (next: TreeChange, text: string, { marks, wait }: { marks?: FolderMap; wait?: boolean } = {}) => {
    glide(next.moves);
    const settle = followClosed(next.moves);
    let saved = false;
    try {
      saved = await arrange(next, { folders: marks, wait });
    } finally {
      settle(saved);
    }
    if (!saved) return false;
    const action = useConnections.getState().organizationHistory.at(-1);
    if (action) movesOf.current.set(action, next.moves);
    say(text, true);
    return true;
  };
  const failed = (e: unknown) => toastError(e, "Couldn't save the server list");

  /** "web-01", "3 servers", "2 folders", "4 items". */
  const what = (keys: RowKey[]) => {
    if (keys.length === 1) return nameOf(keys[0]);
    const n = keys.filter(isFolder).length;
    return plural(keys.length, n === 0 ? "server" : n === keys.length ? "folder" : "item");
  };

  /** What a change did to the servers in `keys`: did they become production? */
  const production = (keys: RowKey[], next: TreeChange) => {
    const ids = serversOf(tree, keys);
    const after = movedFolders(folders, next);
    const was = ids.some((id) => isProduction(folders, folderPath(tree.parent.get(id)!)));
    const is = ids.some((id) => isProduction(after, folderPath(next.tree.parent.get(id)!)));
    return was === is ? "" : is ? ". Now production" : ". No longer production";
  };

  const move = (keys: RowKey[], into: RowKey, before: RowKey | null) => {
    const next = moveRows(tree, keys, into, before);
    if (next.tree === tree) return;
    const home = keys.every((key) => tree.parent.get(key) === into);
    const text = home
      ? `Reordered ${what(keys)}`
      : `Moved ${what(keys)} to ${into === ROOT ? "the top level" : folderName(into)}${production(keys, next)}`;
    const landed = keys.map((key) => (isFolder(key) ? folderKey(movedPath(folderPath(key), next.moves)) : key));
    // Rows that went into a closed folder: point at the folder instead.
    const lid = trail(next.tree, landed[0]).find((f) => isClosed(f) && !sprung.includes(f));
    const seen = lid ? [lid] : landed;
    pick(seen);
    light(seen);
    reveal(seen[0]);
    change(next, text).catch(failed);
  };

  /** One step up or down with the keyboard, inside the folder. */
  const nudge = (step: -1 | 1) => {
    const keys = topmost(tree, chosen());
    const into = keys.length ? tree.parent.get(keys[0])! : ROOT;
    if (sorted || keep || !keys.length || keys.some((key) => tree.parent.get(key) !== into)) return;
    const around = tree.kids.get(into)!;
    const above = around.slice(0, around.indexOf(keys[0]));
    const below = around.slice(around.indexOf(keys[keys.length - 1]) + 1);
    if (step < 0 && above.length) move(keys, into, above[above.length - 1]);
    if (step > 0 && below.length) move(keys, into, below[1] ?? null);
  };

  const undo = async () => {
    const store = useConnections.getState();
    const action = store.organizationHistory.at(-1);
    if (!action || store.reordering) return;
    const back = (movesOf.current.get(action) ?? []).map(({ from, to }) => ({ from: to, to: from })).reverse();
    glide(back);
    const settle = followClosed(back);
    await store.undoOrganization();
    const left = useConnections.getState().organizationHistory;
    settle(!left.includes(action));
    if (!left.includes(action)) say("Undone", left.length > 0);
  };

  const sortFolder = (key: RowKey) => {
    const next = sortTree(tree, (keys) => byName(keys, "az"), key);
    const same = next.kids.get(key)!.every((k, i) => k === tree.kids.get(key)![i]);
    if (same) say(`${folderName(key)} is already A to Z`);
    else change({ tree: next, moves: [] }, `Sorted ${folderName(key)} A to Z`).catch(failed);
  };

  const setProduction = (key: RowKey, on: boolean) => {
    const n = counts.get(key) ?? 0;
    const text = !on
      ? `${folderName(key)} is no longer production`
      : n === 0
        ? `${folderName(key)} is now production`
        : `${plural(n, "server")} in ${folderName(key)} ${n === 1 ? "is" : "are"} now production`;
    change({ tree, moves: [] }, text, { marks: markProduction(folders, folderPath(key), on) }).catch(failed);
  };

  const remove = (key: RowKey) => {
    const n = tree.kids.get(key)?.length ?? 0;
    pick([]);
    change(removeFolder(tree, key), `Removed ${folderName(key)}${n ? ". What was in it moved up" : ""}`).catch(failed);
  };

  /** Show a name field for a new folder. Nothing is saved until it has one. */
  const startFolder = (into: RowKey = ROOT, carry: RowKey[] = []) => {
    setQuery("");
    if (into !== ROOT) setOpen([into, ...trail(tree, into)].filter(isClosed), true);
    setDraft({ into, carry });
    reveal(DRAFT);
  };
  const finishFolder = async (name: string) => {
    if (!draft) return;
    const next = addFolder(tree, draft.into, name, draft.carry);
    const text = draft.carry.length ? `Moved ${what(draft.carry)} to ${name}${production(draft.carry, next)}` : `Added ${name}`;
    await change(next, text, { wait: true });
    const key = folderKey([...pathParts(folderPath(draft.into)), name].join("/"));
    pick([key]);
    light([key]);
    reveal(key);
  };
  const rename = (key: string) => {
    if (!isSite(key)) uncover(key);
    pick([key]);
    setRenaming(key);
  };
  /** Why a folder can't have this name, or null. */
  const badName = (into: RowKey, name: string, self?: RowKey) => {
    if (name.includes("/")) return "A folder name can't have a slash in it";
    const taken = tree.kids.get(into)?.some((k) => k !== self && isFolder(k) && folderName(k) === name);
    return taken ? `There is already a folder named “${name}” here` : null;
  };
  const endEditing = () => {
    setRenaming(null);
    setDraft(null);
    // Back to the list for the next key, unless a click already went elsewhere.
    requestAnimationFrame(() => {
      if (!document.activeElement || document.activeElement === document.body) treeRef.current?.focus({ preventScroll: true });
    });
  };

  // ---- connecting ----

  const isOpenServer = (id: string) => actions.connectedIds.has(id);
  const connect = (p: ConnectionProfile) => {
    if (!isOpenServer(p.id) && actions.problemOf(p)) actions.setMenu({ ...below(p.id), items: serverMenu(p) });
    else actions.connect(p.id);
  };
  const showSite = async (site: SiteShortcut, home = false) => {
    setOpening(site.id);
    await openSite(site, home);
    setOpening((cur) => (cur === site.id ? null : cur));
  };
  /** Bring an open server to the front, on the site or folder it was on. */
  const switchTo = (profileId: string) => {
    const session = sessions.find((s) => s.profileId === profileId);
    if (!session) return;
    beginFileNavigation();
    useLayout.getState().setBrowseLocal(false);
    useConnections.getState().setActiveSession(session.sessionId);
  };
  const disconnect = (profileId: string) => {
    const sid = actions.sidFor(profileId);
    if (sid) void useConnections.getState().disconnect(sid);
  };

  // ---- menus ----

  /** Where a menu goes when it was opened from the keyboard. */
  const below = (key: string) => {
    const r = document.getElementById(rowId(key))?.getBoundingClientRect() ?? treeRef.current?.getBoundingClientRect();
    return { x: (r?.left ?? 0) + 24, y: r?.bottom ?? 0 };
  };
  const moveToItem = (keys: RowKey[]): MenuItem => {
    const here = (f: RowKey) => keys.every((k) => tree.parent.get(k) === f);
    const targets = visibleRows(shown, () => true).filter(
      (r) => isFolder(r.key) && !keys.some((k) => isFolder(k) && holds(tree, k, r.key))
    );
    // Loose servers sit above the folders, so "Top level" goes there too.
    const firstFolder = tree.kids.get(ROOT)!.find((k) => isFolder(k) && !keys.includes(k)) ?? null;
    return {
      label: "Move to",
      icon: <FolderInput size={14} />,
      submenu: [
        { label: "Top level", disabled: here(ROOT), onClick: () => move(keys, ROOT, firstFolder), separatorAfter: true },
        ...targets.map((r, i) => ({
          label: folderName(r.key),
          icon: <Folder size={14} />,
          indent: r.depth,
          disabled: here(r.key),
          onClick: () => move(keys, r.key, null),
          separatorAfter: i === targets.length - 1,
        })),
        {
          label: "New folder…",
          icon: <FolderPlus size={14} />,
          onClick: () => startFolder(here(tree.parent.get(keys[0]) ?? ROOT) ? tree.parent.get(keys[0]) : ROOT, keys),
        },
      ],
    };
  };
  const serverMenu = (p: ConnectionProfile) => actions.serverMenu(p, moveToItem([p.id]));
  const addItems = (): MenuItem[] => [
    { label: "New connection…", icon: <Plus size={14} />, ...keyOf("new-connection", "mod+n"), onClick: () => actions.edit("new") },
    { label: "New folder", icon: <FolderPlus size={14} />, onClick: () => startFolder() },
    { label: "Import connections…", icon: <Download size={14} />, onClick: () => useLayout.getState().openImport() },
  ];
  const listMenu = (): MenuItem[] => {
    const add = addItems();
    if (!canUndo) return [{ ...actions.sortItem(), separatorAfter: true }, ...add];
    add[add.length - 1].separatorAfter = true;
    return [
      { ...actions.sortItem(), separatorAfter: true },
      ...add,
      { label: "Undo last change", icon: <Undo2 size={14} />, combo: "mod+z", onClick: () => void undo() },
    ];
  };
  const folderMenu = (key: RowKey): MenuItem[] => {
    const path = folderPath(key);
    const inside = serversIn(tree, key).flatMap((id) => byId.get(id) ?? []);
    const offline = inside.filter((p) => !isOpenServer(p.id));
    const on = isProduction(folders, path);
    return [
      { label: "New connection here…", icon: <Plus size={14} />, onClick: () => useLayout.getState().openNewConnection({ group: path }) },
      { label: "New folder inside", icon: <FolderPlus size={14} />, onClick: () => startFolder(key) },
      {
        label: `Connect all (${offline.length})`,
        icon: <Plug size={14} />,
        disabled: offline.length === 0,
        onClick: () => void actions.connectAll(offline),
        separatorAfter: true,
      },
      { label: "Rename", icon: <TextCursorInput size={14} />, ...keyOf("focus.rename"), onClick: () => rename(key) },
      moveToItem([key]),
      ...(sorted ? [] : [{ label: "Sort A to Z", icon: <ArrowDownAZ size={14} />, onClick: () => sortFolder(key) }]),
      {
        label: on ? "Not production" : "Mark as production",
        icon: on ? <FlagOff size={14} /> : <Flag size={14} />,
        onClick: () => setProduction(key, !on),
        separatorAfter: true,
      },
      ...(inside.length
        ? [{
            label: "Export…",
            icon: <Upload size={14} />,
            onClick: () => useLayout.getState().openExport({ ids: inside.map((p) => p.id), format: "faro", label: folderName(key) }),
          }]
        : []),
      ...(inside.some((p) => p.protocol === "sftp" && p.proxyCommand?.kind === "cloudflare")
        ? [{ label: "Invite…", icon: <UserPlus size={14} />, onClick: () => useLayout.getState().openInvite(inside.map((p) => p.id)) }]
        : []),
      { label: "Remove folder", icon: <FolderMinus size={14} />, ...keyOf("rail.delete"), onClick: () => remove(key) },
    ];
  };
  const siteMenu = (site: SiteShortcut): MenuItem[] => [
    { label: "Open site", icon: <Folder size={14} />, onClick: () => void showSite(site) },
    { label: "Open site home", icon: <House size={14} />, onClick: () => void showSite(site, true), separatorAfter: true },
    { label: "Rename site", icon: <TextCursorInput size={14} />, ...keyOf("focus.rename"), onClick: () => rename(siteKey(site.id)) },
    {
      label: "Remove shortcut",
      icon: <Trash2 size={14} />,
      destructive: true,
      onClick: () => void useSites.getState().remove(site.id).catch((e) => toastError(e, "Couldn't remove site shortcut")),
    },
  ];
  /** The menu for a row, or for everything selected when it is part of that. */
  const menuFor = (key: string): MenuItem[] => {
    const site = isSite(key) ? allSites.find((s) => siteKey(s.id) === key) : undefined;
    if (site) return siteMenu(site);
    if (selected.has(key) && chosen().length > 1) {
      const keys = topmost(tree, chosen());
      const servers = serversOf(tree, keys).flatMap((id) => byId.get(id) ?? []);
      return servers.length ? actions.bulkMenu(servers, moveToItem(keys)) : [moveToItem(keys)];
    }
    if (isFolder(key)) return folderMenu(key);
    const p = byId.get(key);
    return p ? serverMenu(p) : [];
  };
  const openMenu = (key: string, at: { x: number; y: number }) => {
    if (!selected.has(key)) pick([key]);
    actions.setMenu({ ...at, items: menuFor(key) });
  };

  // ---- mouse ----

  const keyAt = (target: EventTarget) => (target as Element).closest<HTMLElement>("[data-row]")?.dataset.row ?? null;

  const { drag, start, onClickCapture, ghostRef } = useListDrag({
    lift: (key) => {
      const keys = selected.has(key) ? chosen() : [key];
      if (!selected.has(key)) pick([key]);
      setNote(null);
      footRef.current?.point(null);
      return topmost(tree, keys);
    },
    aim: (x, y, carried) => {
      const box = treeRef.current?.getBoundingClientRect();
      const top = listRef.current?.getBoundingClientRect().top;
      if (!box || top === undefined) return null;
      if (x < box.left - ROW || x > box.right + ROW || y < box.top - 6 || y > box.bottom + 6) return null;
      const at = Math.max(0, (y - top) / ROW);
      const item = items[Math.floor(at)];
      // A site belongs to the server above it: there is nothing to drop between.
      const row = !item ? rows.length : rows.findIndex((r) => r.key === (item.site ? item.site.profileId : item.key));
      if (sorted) return aimSorted(rows[row]?.key, carried);
      const depth = Math.floor((x - box.left - 8) / INDENT);
      return aimDrop(tree, rows, carried, { row, part: item?.site ? 1 : at % 1, depth });
    },
    onEnd: (carried, drop) => {
      const used = sprung.filter((f) => drop && holds(tree, f, drop.into));
      if (used.length) setOpen(used, true);
      setSprung([]);
      if (drop) move(carried, drop.into, drop.before);
    },
  });
  // In a sorted view a place between two rows means nothing: a drop only files
  // into a folder.
  const aimSorted = (key: RowKey | undefined, carried: readonly RowKey[]): Drop | null => {
    const into = !key ? ROOT : isFolder(key) ? key : tree.parent.get(key) ?? ROOT;
    if (carried.every((k) => tree.parent.get(k) === into) || carried.some((k) => isFolder(k) && holds(tree, k, into))) return null;
    return { into, before: null, onto: true, gap: 0, depth: 0 };
  };

  // Holding a drag over a closed folder opens it for as long as the drag lasts.
  const over = drag?.drop?.onto && drag.drop.into !== ROOT && !keep ? drag.drop.into : null;
  useEffect(() => {
    if (!over || !isClosed(over) || sprung.includes(over)) return;
    const timer = window.setTimeout(() => {
      glide();
      setSprung((cur) => [...cur, over]);
    }, 550);
    return () => window.clearTimeout(timer);
  }, [over]); // eslint-disable-line react-hooks/exhaustive-deps

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    const key = keyAt(e.target);
    if (!key || isSite(key) || key === DRAFT || (e.target as Element).closest("button, input")) return;
    start(e, key);
  };

  const onClick = (e: ReactMouseEvent) => {
    const el = e.target as Element;
    const key = keyAt(el);
    if (!key) {
      if (treeRef.current === el || listRef.current === el) pick([]);
      return;
    }
    const act = el.closest<HTMLElement>("[data-act]")?.dataset.act;
    const site = isSite(key) ? allSites.find((s) => siteKey(s.id) === key) : undefined;
    const p = byId.get(key);
    if (act) {
      if (act === "sites") toggleSites(key);
      else if (act === "disconnect") disconnect(key);
      else if (p) {
        pick([key]);
        connect(p);
      }
      return;
    }
    const add = e.ctrlKey || e.metaKey;
    if (!site && (add || e.shiftKey)) {
      const range = e.shiftKey ? rangeBetween(rows.map((r) => r.key), anchor.current, key) : null;
      const keys = new Set(add ? chosen() : []);
      if (range) for (const k of range) keys.add(k);
      else if (!keys.delete(key)) keys.add(key);
      if (!range || !anchor.current) anchor.current = key;
      setPicked({ keys, cursor: key });
      return;
    }
    pick([key]);
    // One click never starts a connection. It opens folders and switches to
    // what is already open; the second click of a double isn't another toggle.
    if (isFolder(key)) {
      if (e.detail < 2) toggle(key);
    } else if (site) {
      if (isOpenServer(site.profileId)) void showSite(site);
    } else if (isOpenServer(key)) actions.connect(key);
  };
  const onDoubleClick = (e: ReactMouseEvent) => {
    const key = keyAt(e.target);
    if (!key || (e.target as Element).closest("button, input")) return;
    const site = isSite(key) ? allSites.find((s) => siteKey(s.id) === key) : undefined;
    const p = byId.get(key);
    if (site && !isOpenServer(site.profileId)) void showSite(site);
    else if (p && !isOpenServer(p.id)) connect(p);
  };
  const onContextMenu = (e: ReactMouseEvent) => {
    if ((e.target as Element).closest("input")) return;
    e.preventDefault();
    // The menu key: no pointer to go by, so it's about the row in focus.
    const byKey = e.button !== 2 && !e.ctrlKey;
    const key = byKey ? cursor : keyAt(e.target);
    if (key && key !== DRAFT) openMenu(key, byKey ? below(key) : { x: e.clientX, y: e.clientY });
    else {
      pick([]);
      actions.setMenu({ ...(byKey ? below("") : { x: e.clientX, y: e.clientY }), items: listMenu() });
    }
  };
  const onMouseOver = (e: ReactMouseEvent) => {
    if (drag) return;
    const el = (e.target as Element).closest<HTMLElement>("[data-row], [data-open-row]");
    footRef.current?.point(el ? el.dataset.row ?? el.dataset.openRow ?? null : null);
    // The whole name, for one that doesn't fit.
    const name = el?.querySelector("[data-row-name]");
    if (el) el.title = name && isClipped(name) ? name.textContent ?? "" : "";
  };

  // ---- keyboard ----

  useKeybinding("rail.search", () => {
    if (hidden) setSetting("serverListHidden", false);
    requestAnimationFrame(() => {
      filterRef.current?.focus();
      filterRef.current?.select();
    });
  });

  const act = (key: string) => {
    const site = isSite(key) ? allSites.find((s) => siteKey(s.id) === key) : undefined;
    const p = byId.get(key);
    if (isFolder(key)) toggle(key);
    else if (site) void showSite(site);
    else if (p) connect(p);
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.defaultPrevented || drag) return;
    const combo = keyCombo(e.nativeEvent);
    const at = items.findIndex((it) => it.key === cursor);
    const key = items[at]?.key;
    const site = items[at]?.site;
    const p = key ? byId.get(key) : undefined;
    const go = (to: number, extend = false) => {
      const next = items[Math.max(0, Math.min(items.length - 1, to))]?.key;
      if (!next) return;
      reveal(next);
      const range = extend && !isSite(next) ? rangeBetween(rows.map((r) => r.key), anchor.current ?? next, next) : null;
      if (range) setPicked({ keys: new Set(range), cursor: next });
      else pick([next]);
    };
    const expanded = key && isFolder(key) ? !isClosed(key) || filtering : p && sitesByServer.has(p.id) ? !foldedSites.has(p.id) : undefined;
    const run = (): boolean => {
      switch (combo) {
        case "arrowdown": go(at + 1); return true;
        case "arrowup": go(at < 0 ? items.length - 1 : at - 1); return true;
        case "shift+arrowdown": go(at + 1, true); return true;
        case "shift+arrowup": go(at - 1, true); return true;
        case "home": go(0); return true;
        case "end": go(items.length - 1); return true;
        case "alt+arrowdown": nudge(1); return true;
        case "alt+arrowup": nudge(-1); return true;
        case "mod+a": setPicked({ keys: new Set(rows.map((r) => r.key)), cursor }); return true;
        case "mod+z":
          if (!canUndo) return false;
          void undo();
          return true;
        case "escape":
          if (query) setQuery("");
          else if (selected.size) setPicked({ keys: EMPTY, cursor });
          else return false;
          return true;
      }
      if (!key) return false;
      if (combo === "arrowright") {
        if (expanded === true) go(at + 1);
        else if (expanded === false) p ? toggleSites(p.id) : toggle(key);
        return true;
      }
      if (combo === "arrowleft") {
        const parent = site ? site.profileId : tree.parent.get(key);
        if (expanded && !filtering) p ? toggleSites(p.id) : toggle(key);
        else if (parent && parent !== ROOT) go(items.findIndex((it) => it.key === parent));
        return true;
      }
      if (combo === keyOf("focus.rename").combo) { rename(key); return true; }
      if (combo === keyOf("rail.delete").combo) {
        const keys = topmost(tree, chosen());
        const servers = serversOf(tree, keys).flatMap((id) => byId.get(id) ?? []);
        if (site) return true;
        if (keys.length < 2 && isFolder(key)) remove(key);
        else if (keys.length < 2 && p) actions.remove(p);
        else if (servers.length) actions.removeMany(servers);
        return true;
      }
      if (p && combo === keyOf("rail.duplicate").combo) { void actions.duplicate(p); return true; }
      if (combo === "enter" || combo === "space" || combo === keyOf("rail.connect").combo) { act(key); return true; }
      return false;
    };
    if (!run()) return;
    e.preventDefault();
    e.stopPropagation();
  };

  const onFocus = (e: React.FocusEvent) => {
    if (e.target !== treeRef.current) return;
    // Tabbing in lands on the server in front, or on the first row.
    const at = cursor ?? items.find((it) => it.key === activeProfileId)?.key ?? items[0]?.key ?? null;
    if (at !== picked.cursor) setPicked((cur) => ({ ...cur, cursor: at }));
    if (at && byId.has(at)) useFocusedItem.getState().setItem({ kind: "server", profileId: at });
  };

  // ---- the filter ----

  const filter = (text: string) => {
    setQuery(text);
    // Enter goes to the best match, which isn't always the topmost one.
    const best = text.trim() ? searchFilter(ordered, text, searchFields)[0]?.id ?? null : null;
    pick([], best);
    if (best) reveal(best);
  };
  const onFilterKeyDown = (e: ReactKeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      if (query) filter("");
      else treeRef.current?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!filtering) treeRef.current?.focus();
      const servers = rows.filter((r) => !isFolder(r.key)).map((r) => r.key);
      const at = servers.indexOf(cursor ?? "") + (e.key === "ArrowDown" ? 1 : -1);
      if (filtering && servers[at]) {
        pick([], servers[at]);
        reveal(servers[at]);
      }
    } else if (e.key === "Enter") {
      const p = filtering && cursor ? byId.get(cursor) : undefined;
      if (!p) return;
      setQuery("");
      pick([p.id]);
      uncover(p.id);
      treeRef.current?.focus();
      connect(p);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  // ---- what the bottom line says ----

  const describe = (key: string): FootInfo | null => {
    if (key === "local") return { text: "This computer" };
    if (isSite(key)) {
      const site = allSites.find((s) => siteKey(s.id) === key);
      return site ? { text: site.path, mono: true } : null;
    }
    if (isFolder(key)) {
      return tree.kids.has(key) ? { text: `${plural(counts.get(key) ?? 0, "server")} in ${pathParts(folderPath(key)).join(" / ")}` } : null;
    }
    const p = byId.get(key);
    if (!p) return null;
    const wrong = isOpenServer(p.id) ? null : actions.noticeOf(p);
    const side = wrong ?? (p.protocol === "ftp" ? "FTP, not encrypted" : profileRoute(p, profiles) || PROTOCOL_LABEL[p.protocol]);
    return { text: profileAddress(p), mono: true, side, wrong: !!wrong };
  };
  const summary: FootInfo =
    selected.size > 1
      ? { text: `${selected.size} selected` }
      : (selected.size === 1 && describe([...selected][0])) || {
          text: `${plural(profiles.length, "server")}${sessions.length ? `, ${sessions.length} open` : ""}`,
        };

  if (hidden) return actions.overlays;

  // ---- drawing ----

  const drop = drag?.drop ?? null;
  const carriedBy = (key: RowKey) => !!drag?.carried.some((c) => c === key || (isFolder(c) && holds(tree, c, key)));
  const lineTop = () => {
    const next = rows[drop!.gap]?.key;
    return ROW * (next ? items.findIndex((it) => it.key === next) : items.length);
  };
  const dropText = () => {
    if (!drag || !drop) return sorted ? "Drop on a folder" : "Drop on a folder or between rows";
    const home = drag.carried.every((k) => tree.parent.get(k) === drop.into);
    if (home) return drop.into === ROOT ? "Reorder" : `Reorder in ${folderName(drop.into)}`;
    return `to ${drop.into === ROOT ? "the top level" : pathParts(folderPath(drop.into)).join(" / ")}`;
  };
  const productionTag = (key: RowKey) => {
    const on = isProduction(folders, folderPath(key));
    return on === isProduction(folders, folderPath(tree.parent.get(key) ?? ROOT)) ? null : on;
  };
  const stateOf = (id: string): LinkState =>
    isOpenServer(id)
      ? id === activeProfileId && !(single && browseLocal) ? "active" : "open"
      : connectingIds.includes(id) ? "connecting" : "idle";
  const waitingIn = (key: RowKey) => serversIn(tree, key).reduce((n, id) => n + (actions.pendingByProfile.get(id) ?? 0), 0);

  const renderItem = ({ key, depth, site, draft: isDraft }: Item) => {
    if (isDraft) {
      return (
        <div key={key} data-row={DRAFT} className="relative flex h-[24px] items-center gap-[6px] pr-[9px]" style={{ paddingLeft: 8 + depth * INDENT }}>
          <Folder size={14} aria-hidden className="shrink-0 text-text-dim" />
          <InlineRename
            value=""
            placeholder="Folder name"
            aria-label="Name of the new folder"
            validate={(name) => badName(draft!.into, name)}
            onSubmit={finishFolder}
            onDone={endEditing}
          />
        </div>
      );
    }
    const line = { depth, selected: selected.has(key), cursor: cursor === key };
    if (site) {
      const current = !(single && browseLocal) && activeProfileId === site.profileId && activeSites[site.profileId] === site.id;
      return (
        <SiteRow
          key={key}
          {...line}
          row={key}
          site={site}
          current={current}
          opening={opening === site.id}
          rename={renaming === key ? (
            <InlineRename
              value={site.name}
              aria-label={`Rename site ${site.name}`}
              onSubmit={(name) => useSites.getState().save({ ...site, name })}
              onDone={endEditing}
            />
          ) : undefined}
        />
      );
    }
    const moving = carriedBy(key);
    if (isFolder(key)) {
      const open = filtering || !isClosed(key) || sprung.includes(key);
      return (
        <FolderRow
          key={key}
          {...line}
          row={key}
          name={folderName(key)}
          open={open}
          count={counts.get(key) ?? 0}
          production={productionTag(key)}
          waiting={open ? 0 : waitingIn(key)}
          query={query}
          moving={moving}
          into={!!drop?.onto && drop.into === key}
          flash={flash.has(key)}
          rename={renaming === key ? (
            <InlineRename
              value={folderName(key)}
              aria-label={`Rename folder ${folderName(key)}`}
              validate={(name) => badName(tree.parent.get(key) ?? ROOT, name, key)}
              onSubmit={async (name) => {
                const next = renameFolder(tree, key, name);
                await change(next, `Renamed ${folderName(key)} to ${name}`, { wait: true });
                pick([folderKey(movedPath(folderPath(key), next.moves))]);
              }}
              onDone={endEditing}
            />
          ) : undefined}
        />
      );
    }
    const p = byId.get(key)!;
    const agent = actions.agentOf(key);
    return (
      <ServerRow
        key={key}
        {...line}
        profile={p}
        state={stateOf(key)}
        enter={filtering && cursor === key}
        agent={agent ? `Agent: ${accessSummary(agent)}` : actions.bridgedIds.has(key) ? "Agent connected" : ""}
        waiting={actions.pendingByProfile.get(key) ?? 0}
        notice={actions.noticeOf(p) ?? ""}
        sites={sitesByServer.has(key) ? !foldedSites.has(key) : undefined}
        query={query}
        moving={moving}
        flash={flash.has(key)}
        rename={renaming === key ? (
          <InlineRename value={p.name} aria-label={`Rename ${p.name}`} onSubmit={(name) => actions.rename(p, name)} onDone={endEditing} />
        ) : undefined}
      />
    );
  };

  const searchKey = keyOf("rail.search").hint;
  const hideKey = keyOf("toggle-rail").hint;

  return (
    <nav
      data-server-list
      aria-label="Servers"
      onMouseOver={onMouseOver}
      onMouseLeave={() => footRef.current?.point(null)}
      className="flex h-full w-[248px] shrink-0 select-none flex-col border-r border-border bg-bg-panel text-[12px]"
    >
      <div className="flex shrink-0 gap-[6px] p-[8px]">
        <label className="flex h-[26px] min-w-0 flex-1 cursor-text items-center gap-[6px] rounded border border-border bg-bg pl-[7px] pr-[4px] text-text-dim focus-within:border-accent/70">
          <Search size={12} aria-hidden className="shrink-0" />
          <input
            ref={filterRef}
            data-server-filter
            type="text"
            role="searchbox"
            aria-label="Filter servers"
            placeholder="Filter servers"
            value={query}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => filter(e.target.value)}
            onKeyDown={onFilterKeyDown}
            className="h-full min-w-0 flex-1 select-text bg-transparent text-text placeholder:text-text-dim focus:outline-none focus-visible:outline-none"
          />
          {filtering ? (
            <>
              <span role="status" className="shrink-0 text-[10.5px] tabular-nums">{hits?.length}</span>
              <button
                type="button"
                title="Clear the filter"
                aria-label="Clear the filter"
                onClick={() => {
                  filter("");
                  filterRef.current?.focus();
                }}
                className="grid h-[18px] w-[18px] shrink-0 place-items-center rounded text-text-muted hover:bg-bg-hover hover:text-text"
              >
                <X size={12} />
              </button>
            </>
          ) : (
            searchKey && <span className="shrink-0 pr-[3px] text-[10.5px]">{searchKey}</span>
          )}
        </label>
        <button
          type="button"
          title="New connection or folder"
          aria-label="New connection or folder"
          aria-haspopup="menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            actions.setMenu({ x: r.left, y: r.bottom + 4, items: addItems() });
          }}
          className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded border border-border text-text-muted hover:bg-bg-hover hover:text-text"
        >
          <Plus size={14} />
        </button>
      </div>

      {(single || sessions.length > 0) && (
        <section aria-label="Open" className="shrink-0 border-b border-border pb-[6px]">
          <p className="px-[10px] pb-[3px] pt-[2px] text-[11px] text-text-dim">Open</p>
          <ul className="max-h-[172px] overflow-y-auto">
            {single && (
              <OpenRow id="local" name="Local files" current={browseLocal} icon={<HardDrive size={14} className="shrink-0 text-text-muted" />} onOpen={browseLocalFiles} />
            )}
            {sessions.map(({ sessionId, profileId }) => {
              const p = byId.get(profileId);
              return p && (
                <OpenRow
                  key={sessionId}
                  id={p.id}
                  name={p.name}
                  current={stateOf(p.id) === "active"}
                  icon={<ServerIcon profile={p} />}
                  production={isProduction(folders, p.group)}
                  onOpen={() => switchTo(p.id)}
                  onClose={() => disconnect(p.id)}
                  onMenu={(x, y) => actions.setMenu({ x, y, items: serverMenu(p) })}
                />
              );
            })}
          </ul>
        </section>
      )}

      <div
        ref={treeRef}
        role="tree"
        tabIndex={0}
        aria-label="All servers"
        aria-multiselectable
        aria-activedescendant={cursor ? rowId(cursor) : undefined}
        onPointerDown={onPointerDown}
        onClickCapture={onClickCapture}
        onClick={onClick}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onDragStart={(e) => e.preventDefault()}
        className={cn(
          "server-list-tree group/tree relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-[28px] pt-[6px]",
          drag && "cursor-grabbing"
        )}
      >
        <div ref={listRef} className="relative">
          {items.map(renderItem)}
          {drop && !drop.onto && (
            <span
              aria-hidden
              data-drop-line
              className="pointer-events-none absolute right-[6px] z-10 h-[2px] -translate-y-px rounded-full bg-accent before:absolute before:-left-[3px] before:-top-[2px] before:h-[6px] before:w-[6px] before:rounded-full before:bg-accent"
              style={{ top: lineTop(), left: 8 + drop.depth * INDENT }}
            />
          )}
        </div>
        {hits?.length === 0 && <p className="px-[12px] py-[8px] text-text-muted">No server matches the filter.</p>}
        {!filtering && items.length === 0 && (
          <button
            type="button"
            onClick={() => openDialog("welcome")}
            className="mx-[8px] flex h-[32px] w-[calc(100%-16px)] items-center gap-[8px] rounded border border-dashed border-border px-[8px] text-text-muted hover:border-accent hover:text-text"
          >
            <Plus size={14} /> Add your first server
          </button>
        )}
      </div>

      <CfForwardsRail dense expanded profiles={ordered} />

      <button
        type="button"
        data-server-list-bridge
        onClick={() => openDialog("agentBridge")}
        onContextMenu={(e) => {
          e.preventDefault();
          actions.setMenu({ x: e.clientX, y: e.clientY, items: actions.bridgeMenu() });
        }}
        className="flex h-[28px] shrink-0 items-center gap-[6px] border-t border-border px-[10px] text-left text-text-muted hover:bg-bg-subtle hover:text-text focus-visible:!outline-offset-[-2px]"
      >
        <Radio size={14} aria-hidden className={cn("shrink-0", bridgeRunning ? "text-accent" : "text-text-dim")} />
        Agent Bridge
        <span className="ml-auto flex text-[11px] text-text-dim">
          {approvals > 0 ? <Waiting count={approvals} /> : !bridgeRunning ? "Off" : actions.grantedCount ? plural(actions.grantedCount, "server") : "On"}
        </span>
      </button>

      <Foot
        ref={footRef}
        note={note}
        summary={summary}
        describe={describe}
        onUndo={() => void undo()}
        hideLabel={`Hide the server list${hideKey ? `, ${hideKey}` : ""}`}
      />

      {drag && createPortal(
        <div
          ref={ghostRef}
          data-drag-pill
          className="pointer-events-none fixed left-0 top-0 z-menu flex max-w-[260px] flex-col rounded-md border border-accent/50 bg-bg-panel px-[8px] py-[4px] text-[12px] text-text shadow-elev-2"
        >
          <span translate={drag.carried.length === 1 ? "no" : undefined} className="truncate font-medium">
            {what(drag.carried)}
            {drag.carried.length === 1 && isFolder(drag.carried[0]) ? ` (${counts.get(drag.carried[0]) ?? 0})` : ""}
          </span>
          <span className="truncate text-[11px] text-accent">{dropText()}</span>
        </div>,
        document.body
      )}
      {actions.overlays}
    </nav>
  );
}

/** A line in the Open section: click to switch to it, × to disconnect. */
function OpenRow({
  id,
  name,
  icon,
  current,
  production,
  onOpen,
  onClose,
  onMenu,
}: {
  id: string;
  name: string;
  icon: React.ReactNode;
  current: boolean;
  production?: boolean;
  onOpen: () => void;
  onClose?: () => void;
  onMenu?: (x: number, y: number) => void;
}) {
  return (
    <li
      data-open-row={id}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu?.(e.clientX, e.clientY);
      }}
      className={cn("group/row flex h-[24px] items-center pr-[9px]", current ? "bg-bg-hover font-semibold" : "hover:bg-bg-subtle")}
    >
      <button
        type="button"
        aria-current={current || undefined}
        onClick={onOpen}
        className="flex h-full min-w-0 flex-1 items-center gap-[6px] pl-[8px] text-left text-text focus-visible:!outline-offset-[-2px]"
      >
        {icon}
        <span data-row-name translate={onClose && "no"} className="min-w-0 truncate">{name}</span>
        {production && <span className="server-list-production shrink-0 text-[10.5px]">prod</span>}
      </button>
      {onClose && (
        <button
          type="button"
          title="Disconnect"
          aria-label={`Disconnect ${name}`}
          onClick={onClose}
          className="ml-[6px] grid h-[18px] w-[18px] shrink-0 place-items-center rounded text-text-muted opacity-0 hover:bg-border hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100"
        >
          <X size={12} />
        </button>
      )}
    </li>
  );
}

interface FootInfo {
  text: string;
  /** Right of it: why it can't connect, how it is reached, or its type. */
  side?: string;
  wrong?: boolean;
  mono?: boolean;
}
interface FootHandle {
  /** The row under the pointer. */
  point: (key: string | null) => void;
}

/** The bottom line: what just changed, else the row under the pointer. It
 *  keeps track of that row itself, so moving the mouse redraws only this. */
const Foot = forwardRef<FootHandle, {
  note: { text: string; undo: boolean } | null;
  summary: FootInfo;
  describe: (key: string) => FootInfo | null;
  onUndo: () => void;
  hideLabel: string;
}>(function Foot({ note, summary, describe, onUndo, hideLabel }, ref) {
  const [key, setKey] = useState<string | null>(null);
  useImperativeHandle(ref, () => ({ point: setKey }), []);
  const info = (key && describe(key)) || summary;
  return (
    <div data-server-list-foot className="flex min-h-[28px] shrink-0 items-center gap-[8px] border-t border-border py-[4px] pl-[10px] pr-[6px] text-[11px] text-text-muted">
      <span role="status" className={note ? "min-w-0 flex-1 [overflow-wrap:anywhere]" : "sr-only"}>{note?.text}</span>
      {note?.undo && (
        <button type="button" onClick={onUndo} className="h-[20px] shrink-0 rounded px-[6px] font-semibold text-accent hover:bg-accent/15">
          Undo
        </button>
      )}
      {!note && (
        <>
          <span title={info.mono ? info.text : undefined} className={cn("min-w-0 flex-1 truncate", info.mono && "font-mono text-[10.5px]")}>{info.text}</span>
          {info.side && <span title={info.side} className={cn("max-w-[60%] shrink-0 truncate", info.wrong && "text-warning")}>{info.side}</span>}
        </>
      )}
      <button
        type="button"
        title={hideLabel}
        aria-label="Hide the server list"
        onClick={() => setSetting("serverListHidden", true)}
        className="grid h-[20px] w-[20px] shrink-0 place-items-center rounded text-text-dim hover:bg-bg-hover hover:text-text"
      >
        <ChevronsLeft size={14} />
      </button>
    </div>
  );
});

/** Rows slide to where a change put them, so the eye can follow. Only after
 *  something the user did here: call it right before the change. */
function useGlide(list: RefObject<HTMLElement>, items: readonly Item[]) {
  const places = useRef(new Map<string, number>());
  const armed = useRef<{ until: number; moves: FolderMove[] } | null>(null);
  useLayoutEffect(() => {
    const before = places.current;
    places.current = new Map(items.map((it, i) => [it.key, i]));
    const run = armed.current;
    const box = list.current?.parentElement;
    if (!run || !box) return;
    if (performance.now() > run.until) {
      armed.current = null;
      return;
    }
    // The same rows as before: the change is still being saved.
    if (before.size === items.length && items.every((it, i) => before.get(it.key) === i)) return;
    armed.current = null;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const back = run.moves.map(({ from, to }) => ({ from: to, to: from })).reverse();
    const first = Math.max(0, Math.floor(box.scrollTop / ROW) - 5);
    const last = first + Math.ceil(box.clientHeight / ROW) + 10;
    items.slice(first, last).forEach(({ key }, i) => {
      const from = before.get(key) ?? (isFolder(key) ? before.get(folderKey(movedPath(folderPath(key), back))) : undefined);
      const rows = from === undefined ? NaN : from - first - i;
      if (rows === 0) return;
      const near = Math.abs(rows) * ROW < box.clientHeight;
      document.getElementById(rowId(key))?.animate(
        near ? [{ transform: `translateY(${rows * ROW}px)` }, { transform: "none" }] : [{ opacity: 0 }, { opacity: 1 }],
        { duration: near ? 180 : 140, easing: "cubic-bezier(0.25, 1, 0.5, 1)" }
      );
    });
  }, [items, list]);
  return useCallback((moves: FolderMove[] = []) => {
    armed.current = { until: performance.now() + 1000, moves };
  }, []);
}

/** Scroll to a row, once it is drawn: the folder around it may be opening. */
function useReveal(box: RefObject<HTMLElement>, list: RefObject<HTMLElement>, items: readonly Item[]) {
  const wanted = useRef<{ key: string; until: number } | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    const want = wanted.current;
    if (!want) return;
    const at = items.findIndex((it) => it.key === want.key);
    if (at < 0 || !box.current || !list.current) {
      if (performance.now() > want.until) wanted.current = null;
      return;
    }
    wanted.current = null;
    const top = list.current.offsetTop + at * ROW;
    const { scrollTop, clientHeight } = box.current;
    if (top < scrollTop + ROW) box.current.scrollTop = top - ROW;
    else if (top + ROW > scrollTop + clientHeight - 6) box.current.scrollTop = top + ROW + 6 - clientHeight;
  });
  return useCallback((key: string) => {
    wanted.current = { key, until: performance.now() + 1000 };
    redraw();
  }, []);
}

/** Brings a hidden list back. Sits at the start of the leftmost file pane. */
export function ShowServerList() {
  const show = useSettings((s) => s.serverList === "compact" && s.serverListHidden);
  const zen = useLayout((s) => s.zen);
  const key = useKeyOf()("toggle-rail").hint;
  if (!show || zen) return null;
  return (
    <button
      type="button"
      data-show-server-list
      title={`Show the server list${key ? `, ${key}` : ""}`}
      aria-label="Show the server list"
      onClick={() => setSetting("serverListHidden", false)}
      className="-ml-[4px] grid h-[20px] w-[20px] shrink-0 place-items-center rounded text-text-dim hover:bg-bg-hover hover:text-text"
    >
      <ChevronsRight size={14} />
    </button>
  );
}

/** "Production", next to a server's name, when its folder is marked so. Only
 *  the compact list has the mark, so only then is there a label to explain. */
export function ProductionLabel({ profile }: { profile: ConnectionProfile | undefined }) {
  const compact = useSettings((s) => s.serverList === "compact");
  const on = useConnections((s) => !!profile && isProduction(s.folders, profile.group));
  if (!compact || !on) return null;
  return <span data-production className="server-list-production shrink-0 text-[10.5px]">Production</span>;
}
