import { createContext, useContext, type ReactNode } from "react";
import type {
  ArchiveFormat,
  CompressFormat,
  Ownership,
  Capabilities,
  DirEntry,
  DirectoryListing,
  FileKind,
  PaneDensity,
  PaneViewMode,
  SessionId,
  SortDirection,
  SortField,
} from "./types";
import { fileIcon, type FileIconSpec } from "./lib/fileIcons";
import type { FileBrowserAction } from "./lib/keys";
import type { RestoreResult, TrashResult } from "./lib/fileUndo";

/** A button on a confirmation: "Undo" for the operation it reports. The host
 *  runs it with `requestUndo("undo", undoId)`. */
export interface NotifyAction {
  label: string;
  undoId: number;
}
import type { ColumnWidths } from "./lib/columns";

// ---------------------------------------------------------------------------
// The transport contract. This is the whole point of the package: the UI never
// imports a Tauri command, an HTTP client, or anything else — it talks to this
// interface, and the host supplies a concrete implementation. Swap the adapter
// and the same components drive SFTP, S3, an in-memory mock, or a REST API.
// ---------------------------------------------------------------------------
export interface FileSystemAdapter {
  /** List a directory. `sessionId` is opaque; LOCAL_SESSION means the host FS. */
  listDirectory(sessionId: SessionId, path: string): Promise<DirEntry[]>;
  /** Optional display-only listing. The pane shows a persistent warning when
   * entries were skipped. Operational callers must keep using listDirectory. */
  browseDirectory?(sessionId: SessionId, path: string): Promise<DirectoryListing>;
  /** Optional: absolute form of a relative path ("." / ".."), so the pane can
   *  climb above a relative starting folder. Rejects when unsupported. */
  resolvePath?(sessionId: SessionId, path: string): Promise<string>;
  /** Which operations this backend supports (hides chmod/mkdir for object stores). */
  capabilities(sessionId: SessionId): Promise<Capabilities>;
  rename(sessionId: SessionId, from: string, to: string): Promise<void>;
  /** Optional: a rename that refuses when `to` exists. Undo and redo use it so
   *  they never replace anything; without it they check the listing first. */
  renameNoReplace?(sessionId: SessionId, from: string, to: string): Promise<void>;
  remove(sessionId: SessionId, path: string, recursive: boolean): Promise<void>;
  /**
   * Optional: whether deletes on this connection can go to the OS Recycle Bin
   * / Trash. With `trash` this turns Delete into "move to the trash" (undoable)
   * and Shift+Delete into the permanent delete.
   */
  canTrash?(sessionId: SessionId): boolean;
  /** Optional: move paths to the trash, each on its own. `restore` is a token
   *  for `restoreTrashed`, or null when the item can't be put back from here. */
  trash?(sessionId: SessionId, paths: string[]): Promise<TrashResult[]>;
  /** Optional: put trashed items back where they were. Never overwrites. */
  restoreTrashed?(sessionId: SessionId, tokens: string[]): Promise<RestoreResult[]>;
  mkdir(sessionId: SessionId, path: string): Promise<void>;
  chmod(sessionId: SessionId, path: string, mode: number): Promise<void>;
  /** Reveal a local item in the operating system's file manager. */
  revealLocal?(path: string): Promise<void>;
  /** Reveal a directory in the host application's file browser. */
  revealInBrowser?(sessionId: SessionId, path: string): Promise<void>;
  /**
   * Optional: open a file in an external editor / edit-in-place flow. Omit it
   * and the pane simply doesn't offer the "Edit…" action.
   */
  editFile?(sessionId: SessionId, path: string): Promise<void>;
  /**
   * Optional: open a file in the host app's own viewer (an image viewer, a
   * built-in editor). `canViewFile` says which names it takes; omit either
   * and the pane doesn't offer "View".
   */
  viewFile?(sessionId: SessionId, path: string): Promise<void>;
  canViewFile?(name: string): boolean;
  /**
   * Optional: fetch raw bytes for an image so the grid can show a real preview
   * instead of a generic icon. Return the file as a Blob, or null if a preview
   * isn't available (too large, remote backend without read, not an image…).
   * The package handles laziness, downscaling, and object-URL cleanup — the
   * adapter only has to hand back bytes. Omit it entirely to keep icons only.
   *
   * `signal` aborts when the row scrolls back out of view before the fetch
   * finishes — a remote adapter should check it before dispatching a request (so
   * a queued-but-not-yet-sent fetch is cancelled) and reject/return null once
   * aborted, keeping a fast scroll from spending network on rows nobody's looking
   * at.
   */
  thumbnail?(
    sessionId: SessionId,
    entry: DirEntry,
    signal?: AbortSignal
  ): Promise<Blob | null>;
  /**
   * Optional: make a copy of a file/folder alongside the original (the host
   * picks a non-colliding name like "foo copy"). Omit it and the pane doesn't
   * offer "Duplicate". May reject for backends that can't copy server-side.
   */
  duplicate?(sessionId: SessionId, path: string, kind: FileKind): Promise<string | void>;
  /**
   * Optional: copy a file/folder to exactly `to` on the same connection (the
   * pane picks a free name first). Must refuse rather than overwrite. Omit it
   * and Paste after Copy only works across panes, as a transfer.
   */
  copy?(sessionId: SessionId, from: string, to: string): Promise<void>;
  /**
   * Optional: show a short confirmation or failure ("Copied 3 items"). Without
   * it the pane shows the message in its own status line.
   */
  notify?(message: string, variant?: "info" | "success" | "error", action?: NotifyAction): void;
  /**
   * Optional: archive a remote directory on the server (one `tar`/`zip`
   * command) and download the single resulting file — far cheaper than walking
   * the tree. Omit it and the pane doesn't offer "Download as …". Remote
   * (shell-capable) backends only.
   */
  archive?(
    sessionId: SessionId,
    path: string,
    format: ArchiveFormat
  ): Promise<void>;
  /**
   * Optional: pack sibling items into a new archive named `archiveName` in
   * their folder (server-side on a shell backend). Omit it and the pane doesn't
   * offer "Compress". Rejects rather than replacing an existing file.
   */
  compress?(
    sessionId: SessionId,
    paths: string[],
    archiveName: string,
    format: CompressFormat
  ): Promise<void>;
  /**
   * Optional: unpack an archive. `destination` undefined means a new folder
   * named after the archive; otherwise that folder (created if missing).
   * Existing files are kept. Resolves to the destination folder.
   */
  extract?(
    sessionId: SessionId,
    path: string,
    destination?: string
  ): Promise<string>;
  /** Optional: read owner and group names for the Properties sheet. */
  ownership?(sessionId: SessionId, path: string): Promise<Ownership>;
  /**
   * Optional: change owner and/or group (an empty string leaves it alone),
   * optionally for everything inside a folder too.
   */
  chown?(
    sessionId: SessionId,
    path: string,
    owner: string,
    group: string,
    recursive: boolean
  ): Promise<void>;
  /**
   * Optional: open an interactive terminal already changed into `path`. Omit it
   * and the pane doesn't offer "Open terminal here". Remote sessions only.
   */
  openTerminal?(sessionId: SessionId, path: string): Promise<void>;
  /**
   * Optional: analyze disk usage under `path` (a WinDirStat-style treemap +
   * size-ranked breakdown). Omit it and the pane doesn't offer the "Analyze
   * disk usage" action.
   */
  analyzeDiskUsage?(sessionId: SessionId, path: string): Promise<void>;
  /**
   * Optional: compare this directory against another tree (a Meld-style
   * side-by-side diff; the host picks the second side). Omit it and the pane
   * doesn't offer the "Compare with…" action.
   */
  compareDirectory?(sessionId: SessionId, path: string): Promise<void>;
  /**
   * Optional: find duplicate files under `path` (the `name_1.ext` copies a
   * rename-on-conflict policy leaves behind, or content-hash duplicates; the
   * host owns the review/cleanup panel). Omit it and the pane doesn't offer
   * the "Find duplicates" action.
   */
  findDuplicates?(sessionId: SessionId, path: string): Promise<void>;
  /**
   * Optional: search this directory tree by file name or content (a
   * Spotlight/grep over the backend; the host owns the streaming panel). Omit it
   * and the pane doesn't offer the "Search here…" action.
   */
  searchDirectory?(sessionId: SessionId, path: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// View state. The pane is fully controlled for sort / view-mode / density so a
// host can persist these however it likes (Faro wires them to its zustand
// settings store). Pass plain values + setters.
// ---------------------------------------------------------------------------
export interface PaneSettings {
  showHiddenFiles: boolean;
  sortField: SortField;
  sortDirection: SortDirection;
  paneViewMode: PaneViewMode;
  paneDensity: PaneDensity;
  /** Display name for the external-editor action, e.g. "VS Code". */
  editorLabel?: string;
  /**
   * Whether remote image previews are on. Local previews are always on; this
   * gates the network-fetching kind. When a `setRemoteImagePreviews` is supplied,
   * the pane shows a toolbar toggle for remote sessions.
   */
  remoteImagePreviews?: boolean;
  /**
   * Optional per-action combo overrides for the in-pane keyboard shortcuts
   * (rename/open/delete/parent/select-all/quick-info/new-folder/refresh). A
   * missing action falls back to `DEFAULT_FILE_BROWSER_KEYBINDINGS`. Combos use
   * the same "mod+shift+key" spelling as `comboFromEvent`.
   */
  keyBindings?: Partial<Record<FileBrowserAction, string>>;
  /** Ask before moving to the trash (Plan 38). Default false: Delete trashes
   *  at once and the confirmation offers Undo. Permanent deletes always ask. */
  confirmTrash?: boolean;
  /**
   * Optional: details-view column widths (percent of the list per column id,
   * from dragging the header handles); null = the built-in layout. Supply
   * `setColumnWidths` to persist them, otherwise they last for the pane.
   */
  columnWidths?: ColumnWidths | null;
  setColumnWidths?(widths: ColumnWidths | null): void;
  setSortField(field: SortField): void;
  setSortDirection(dir: SortDirection): void;
  setPaneViewMode(mode: PaneViewMode): void;
  setPaneDensity(density: PaneDensity): void;
  /** Optional: flip remote image previews from the pane toolbar. */
  setRemoteImagePreviews?(on: boolean): void;
}

export interface FileUiValue {
  fs: FileSystemAdapter;
  settings: PaneSettings;
  /** Resolve the icon + colour for an entry. Defaults to the built-in map. */
  iconFor: (entry: DirEntry) => FileIconSpec;
}

const FileUiContext = createContext<FileUiValue | null>(null);

export function FileUiProvider({
  fs,
  settings,
  iconFor = fileIcon,
  children,
}: {
  fs: FileSystemAdapter;
  settings: PaneSettings;
  /**
   * Optional: override icon selection (e.g. a host's own brand icon set). Falls
   * back to the package's extension-based map.
   */
  iconFor?: (entry: DirEntry) => FileIconSpec;
  children: ReactNode;
}) {
  // A new object identity each render is fine — settings are small and the only
  // consumers are file panes, which re-render on settings changes anyway.
  return (
    <FileUiContext.Provider value={{ fs, settings, iconFor }}>
      {children}
    </FileUiContext.Provider>
  );
}

export function useFileUi(): FileUiValue {
  const ctx = useContext(FileUiContext);
  if (!ctx) {
    throw new Error(
      "useFileUi must be used within a <FileUiProvider>. Wrap your file browser " +
        "with it and pass a FileSystemAdapter + PaneSettings."
    );
  }
  return ctx;
}
