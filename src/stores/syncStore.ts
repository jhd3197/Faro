import { create } from "zustand";
import { ipc, onFolderSyncChanged } from "@/lib/ipc";
import { toast } from "./toastStore";
import type { PairView, SessionId, SyncOrigin, SyncPair, SyncPlan, Transfer } from "@/lib/types";

/** The folders and choices of a sync started by hand, so it can be planned again. */
type ManualSync = Extract<SyncOrigin, { kind: "manual" }> & { profileId: string };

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
  executePlan: (sessionId: SessionId, label: string, plan: SyncPlan) => Promise<void>;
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
  syncNow: (id: string, workerId?: string) => Promise<void>;
}

export const useSync = create<SyncStoreState>((set, get) => ({
  pairs: [],
  loaded: false,
  runningPlans: {},
  replanning: null,
  setReplanning: (replanning) => set({ replanning }),
  executePlan: async (sessionId, label, plan) => {
    if (get().runningPlans[sessionId]) throw new Error("A sync is already running for this connection.");
    set((s) => ({ runningPlans: { ...s.runningPlans, [sessionId]: label } }));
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

  syncNow: async (id, workerId) => {
    try {
      set({ pairs: await ipc.folderSyncSyncNow(id, workerId) });
    } catch (e) {
      toast.error("Couldn't start sync", String(e), undefined, { id: `sync-start:${id}`, detail: String(e) });
    }
  },
}));

/** Paths can belong to several syncs, including saved pairs going the other way.
 *  A reconfigured pair has a new worker even if its ID stayed the same. */
export function syncOf(t: Transfer, pairs: PairView[]): SyncOrigin | null {
  const origin = t.syncOrigin;
  if (!origin || !t.profileId || t.recovery !== "replan" || (t.status !== "error" && t.status !== "canceled")) return null;
  const direction = t.kind === "upload" ? "localToRemote" : "remoteToLocal";
  if (origin.kind === "manual") return origin.direction === direction ? origin : null;
  if (origin.kind !== "pair" || !origin.workerId) return null;
  const current = pairs.some((p) => p.id === origin.pairId && p.profileId === t.profileId &&
    p.enabled && p.running && p.workerId === origin.workerId && (p.twoWay || p.direction === direction));
  return current ? origin : null;
}
