import { create } from "zustand";
import { ipc, onFolderSyncChanged } from "@/lib/ipc";
import { toast } from "./toastStore";
import type { PairView, SessionId, SyncDirection, SyncPair, SyncPlan, SyncStrategy, Transfer } from "@/lib/types";

/** The folders and choices of a sync started by hand, so it can be planned again. */
export interface ManualSync {
  profileId: string;
  localPath: string;
  remotePath: string;
  direction: SyncDirection;
  strategy: SyncStrategy;
}

// Frontend view of the Folder Sync engine. The Rust backend owns the pairs,
// watches the folders and runs the transfers; every command returns the full,
// updated list so we just mirror what it hands back. A "foldersync://changed"
// event fires whenever a background sync moves a pair's state — we re-fetch.
interface SyncStoreState {
  pairs: PairView[];
  loaded: boolean;
  /** Manual plans can still be moving files into recovery after their dialog
   *  closes and even when the transfer queue is empty. */
  runningPlans: Record<SessionId, string>;
  executePlan: (sessionId: SessionId, label: string, plan: SyncPlan, profileId?: string) => Promise<void>;
  /** Syncs run by hand this session, newest first. */
  manual: ManualSync[];
  /** A hand-run sync to open for planning again (a stopped replacement). */
  replanning: ManualSync | null;
  setReplanning: (sync: ManualSync | null) => void;

  /** Fetch the current list and attach the change listener. Returns the
   *  unlisten fn — call it on teardown. */
  init: () => Promise<() => void>;
  refresh: () => Promise<void>;
  /** Save a pair. Rejects when it couldn't be saved, so the form can stay open. */
  upsert: (pair: SyncPair) => Promise<void>;
  remove: (id: string) => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => Promise<void>;
  syncNow: (id: string) => Promise<void>;
}

export const useSync = create<SyncStoreState>((set, get) => ({
  pairs: [],
  loaded: false,
  runningPlans: {},
  manual: [],
  replanning: null,
  setReplanning: (replanning) => set({ replanning }),
  executePlan: async (sessionId, label, plan, profileId) => {
    if (get().runningPlans[sessionId]) throw new Error("A sync is already running for this connection.");
    set((s) => ({ runningPlans: { ...s.runningPlans, [sessionId]: label } }));
    if (profileId) {
      const run: ManualSync = {
        profileId, localPath: plan.localRoot, remotePath: plan.remoteRoot,
        direction: plan.direction, strategy: plan.strategy,
      };
      const same = (m: ManualSync) => m.profileId === run.profileId && m.localPath === run.localPath && m.remotePath === run.remotePath;
      set((s) => ({ manual: [run, ...s.manual.filter((m) => !same(m))].slice(0, 20) }));
    }
    try {
      await ipc.syncExecute(sessionId, plan);
    } finally {
      const runningPlans = { ...get().runningPlans };
      delete runningPlans[sessionId];
      set({ runningPlans });
    }
  },

  init: async () => {
    if (!get().loaded) {
      set({ loaded: true });
      try {
        set({ pairs: await ipc.folderSyncList() });
      } catch {
        // backend not ready yet — the listener below still attaches
      }
    }
    const un = await onFolderSyncChanged(() => {
      void get().refresh();
    });
    return un;
  },

  refresh: async () => {
    try {
      set({ pairs: await ipc.folderSyncList() });
    } catch {
      // ignore — a transient failure; the next event will reconcile
    }
  },

  upsert: async (pair) => {
    const known = get().pairs.some((p) => p.id === pair.id);
    try {
      set({ pairs: await ipc.folderSyncUpsert(pair) });
    } catch (e) {
      // Show what the backend really has now; the form reports the failure.
      void get().refresh();
      throw e;
    }
    toast.success(known ? "Sync pair updated" : "Sync pair created", pair.name);
  },

  remove: async (id) => {
    try {
      set({ pairs: await ipc.folderSyncRemove(id) });
    } catch (e) {
      toast.error("Couldn't remove sync pair", String(e));
    }
  },

  setEnabled: async (id, enabled) => {
    try {
      set({ pairs: await ipc.folderSyncSetEnabled(id, enabled) });
    } catch (e) {
      toast.error("Couldn't update sync pair", String(e));
      void get().refresh();
    }
  },

  syncNow: async (id) => {
    try {
      set({ pairs: await ipc.folderSyncSyncNow(id) });
    } catch (e) {
      toast.error("Couldn't start sync", String(e), undefined, { id: `sync-start:${id}`, detail: String(e) });
    }
  },
}));

/** Which sync a stopped replacement came from: a saved pair, a sync run by
 *  hand, or null when Faro no longer knows (its folders were closed). */
export function syncOf(t: Transfer): { pair: PairView } | { manual: ManualSync } | null {
  const [local, remote] = t.kind === "upload" ? [t.source, t.destination] : [t.destination, t.source];
  const within = (path: string, root: string) => {
    const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
    const r = norm(root);
    return norm(path) === r || norm(path).startsWith(`${r}/`);
  };
  const { pairs, manual } = useSync.getState();
  const pair = pairs.find((p) => p.profileId === t.profileId && within(local, p.localRoot) && within(remote, p.remoteRoot));
  if (pair) return { pair };
  const run = manual.find((m) => m.profileId === t.profileId && within(local, m.localPath) && within(remote, m.remotePath));
  return run ? { manual: run } : null;
}
