import { create } from "zustand";
import { save } from "@tauri-apps/plugin-dialog";
import { ipc, onEditSaving, onEditSaved, onEditError } from "@/lib/ipc";
import { useSettings } from "./settingsStore";
import { toast } from "./toastStore";
import { baseName, fmtSize } from "@/lib/format";
import { LOCAL_SESSION, type SessionId } from "@/lib/types";

// Tracks active edit sessions so the UI can show a "Editing N files" pill
// + per-file save notifications. The store also installs the global
// editor://saved + editor://error listeners on first use.

export interface ActiveEdit {
  editId: string;
  sessionId: SessionId;
  remotePath: string;
  localTempPath: string;
  /** Most recent save (unix ms). 0 means "not saved since opening". */
  lastSavedAt: number;
  /** Most recent saved size in bytes; null if never saved. */
  lastBytes: number | null;
  /** Last error message, if any. */
  lastError: string | null;
  uploading: boolean;
  busy: boolean;
  /** The exact unsent version held by Stop, never a blanket discard flag. */
  unsent: string | null;
}

interface EditorState {
  edits: Record<string, ActiveEdit>;
  /** Has the global listener been wired? */
  _listenersWired: boolean;

  startEditing: (sessionId: SessionId, remotePath: string) => Promise<void>;
  stopEditing: (editId: string, discard?: string) => Promise<void>;
  retryEditing: (editId: string) => Promise<void>;
  saveEditCopy: (editId: string) => Promise<void>;
  ensureListeners: () => Promise<void>;
}

function updateEdit(editId: string, patch: Partial<ActiveEdit>) {
  useEditor.setState((s) => {
    const existing = s.edits[editId];
    if (!existing) return s;
    return { edits: { ...s.edits, [editId]: { ...existing, ...patch } } };
  });
}

export const useEditor = create<EditorState>((set, get) => ({
  edits: {},
  _listenersWired: false,

  ensureListeners: async () => {
    if (get()._listenersWired) return;
    set({ _listenersWired: true });
    await onEditSaving((id) => updateEdit(id, { uploading: true }));
    await onEditSaved((e) => {
      // Make the round-trip visible: an external-editor save is silent
      // otherwise, so the user can't tell the change actually uploaded.
      toast.success(
        "Saved to server",
        `${baseName(e.remotePath)} · ${fmtSize(e.bytes)}`
      );
      updateEdit(e.editId, {
        lastSavedAt: Date.now(),
        lastBytes: e.bytes,
        lastError: null,
        uploading: false,
        unsent: null,
      });
    });
    await onEditError((e) => {
      // Every save in the editor retries the upload: one card per file.
      toast.error(`Couldn't upload ${baseName(e.remotePath)}`, e.message, undefined, {
        id: `edit-save:${e.editId}`,
        detail: `${e.remotePath}: ${e.message}`,
      });
      updateEdit(e.editId, { lastError: e.message, uploading: false });
    });
  },

  startEditing: async (sessionId, remotePath) => {
    await get().ensureListeners();
    const editor = useSettings.getState().defaultEditor || undefined;
    let ev;
    try {
      ev = await ipc.startEdit(sessionId, remotePath, editor);
    } catch (e) {
      toast.error(`Couldn't open ${baseName(remotePath)} for editing`, String(e), undefined, { detail: `${remotePath}: ${e}` });
      throw e;
    }
    toast.info(
      "Opened for editing",
      `${baseName(remotePath)} — saving in your editor uploads it back`
    );
    set((s) => ({
      edits: {
        ...s.edits,
        [ev.editId]: {
          editId: ev.editId,
          sessionId: ev.sessionId,
          remotePath: ev.remotePath,
          localTempPath: ev.localTempPath,
          lastSavedAt: 0,
          lastBytes: null,
          lastError: null,
          uploading: false,
          busy: false,
          unsent: null,
        },
      },
    }));
  },

  stopEditing: async (editId, discard) => {
    const edit = get().edits[editId];
    if (!edit || edit.busy || edit.uploading) return;
    updateEdit(editId, { busy: true });
    try {
      const unsent = await ipc.stopEdit(editId, discard);
      if (unsent) {
        updateEdit(editId, { unsent });
        toast.warning(discard ? "The local file changed again" : "Unsent changes kept",
          "Uploads paused. Open Editing to retry, save a copy or discard the local changes.");
        return;
      }
      set((s) => {
        const next = { ...s.edits };
        delete next[editId];
        return { edits: next };
      });
    } catch (e) {
      toast.error("Couldn't stop editing", String(e));
    } finally {
      updateEdit(editId, { busy: false });
    }
  },

  retryEditing: async (editId) => {
    const edit = get().edits[editId];
    if (!edit || edit.busy || edit.uploading) return;
    // Saving a local copy must remain available even on a stalled connection.
    updateEdit(editId, { uploading: true });
    try {
      // The same saving/saved/error events report manual and automatic uploads.
      await ipc.retryEdit(editId);
    } catch (e) {
      toast.error("Couldn't retry the upload", String(e));
    } finally {
      updateEdit(editId, { uploading: false });
    }
  },

  saveEditCopy: async (editId) => {
    const edit = get().edits[editId];
    if (!edit || edit.busy) return;
    updateEdit(editId, { busy: true });
    try {
      const path = await save({ title: "Save a local copy", defaultPath: baseName(edit.localTempPath) });
      if (!path) return;
      await ipc.copyPath(LOCAL_SESSION, edit.localTempPath, path);
      toast.success("Saved a local copy", path);
    } catch (e) {
      toast.error("Couldn't save a local copy", String(e));
    } finally {
      updateEdit(editId, { busy: false });
    }
  },
}));
