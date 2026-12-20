import { create } from "zustand";
import { ipc } from "@/lib/ipc";
import { useLayout } from "@/stores/layoutStore";

export type ToastVariant = "info" | "success" | "error" | "warning";

/** A link button on a toast. A URL or a settings section — both JSON, so history keeps them. */
export interface ToastAction {
  label: string;
  url?: string;
  /** Open Settings on this section (and scroll to `focus` when set). */
  settings?: { section: string; focus?: string };
  /** Connect a saved server and open a folder or site on it (a deep link's target). */
  connect?: { profileId: string; siteId?: string; path?: string };
  /** Pick a saved server to connect, or add the first one. */
  chooseServer?: boolean;
  /** Open the CLIs page on a tool, or run its sign-in (Plan 35). */
  clis?: { tool: string; signIn?: boolean; account?: string };
  /** Undo this file operation by its window-local history id. Never persisted. */
  fileUndo?: number;
}

export interface Toast {
  id: string;
  variant: ToastVariant;
  title: string;
  message?: string;
  action?: ToastAction;
  /** The raw error behind an error toast, for "Copy details". */
  detail?: string;
  /** How many times this toast fired in a row (same id, still on screen). */
  repeat?: number;
  /** The Faro build that raised it. Absent on entries saved by older builds. */
  version?: string;
  createdAt: number;
}

/** Which part of the notification centre is showing. */
export type NotificationFilter = "all" | "errors";

/** Options shared by the `toast.*` helpers. */
export interface ToastOptions {
  /** Fixed id: a repeat replaces the toast on screen instead of stacking. */
  id?: string;
  /** false = an ephemeral confirmation: shown, but kept out of the
   *  notification centre and the unread count. */
  log?: boolean;
  detail?: string;
  duration?: number;
  /** false = no "×N" when it replaces itself (the message has its own count). */
  repeat?: boolean;
}

interface PushArgs {
  /** Fixed id: a toast with the same id on screen is replaced, not stacked. */
  id?: string;
  variant: ToastVariant;
  title: string;
  message?: string;
  action?: ToastAction;
  duration?: number; // ms; 0 = sticky until dismissed
  /** false keeps it out of history and the unread count (copy confirmations). */
  log?: boolean;
  /** Raw error text included by "Copy details". */
  detail?: string;
  /** false logs it to the notification centre without a card on screen
   *  (a crash the recover panel already shows, a background error). */
  show?: boolean;
  repeat?: boolean;
}

interface ToastState {
  toasts: Toast[]; // currently on-screen
  history: Toast[]; // bounded, persisted log for the notification center
  /** Logged this session and not looked at yet. */
  unreadIds: string[];
  /** Errors logged after this time count on the status-bar error pill. */
  errorsSeenAt: number;

  push: (args: PushArgs) => string;
  dismiss: (id: string) => void;
  /** The notification centre: open or not, and which list it shows. */
  center: NotificationFilter | null;
  /** Show the centre on a list. Only what that list shows becomes read. */
  openCenter: (filter?: NotificationFilter) => void;
  closeCenter: () => void;
  markRead: (filter?: NotificationFilter) => void;
  /** Remove what the given list shows, and nothing else. */
  clearHistory: (filter?: NotificationFilter) => void;
}

const HISTORY_KEY = "faro.notifications.v1";
const ERRORS_SEEN_KEY = "faro.notifications.errorsSeenAt";
const MAX_HISTORY = 100;

const inFilter = (t: Toast, filter: NotificationFilter) => filter === "all" || t.variant === "error";

/** The notifications a list shows. */
export function notificationsIn(history: Toast[], filter: NotificationFilter): Toast[] {
  return history.filter((t) => inFilter(t, filter));
}

// Told by the discovery store: this module can't import it back.
const LAUNCHED_AT = Date.now();
let appVersion: string | undefined;
export function setToastVersion(version: string) {
  appVersion = version;
}

let _seq = 0;
const nextId = () => `n${Date.now().toString(36)}${++_seq}`;

// File undo ids start over on every launch. Keep the message, but strip
// its button on disk and when reading history saved by older versions.
function persistentToast(t: Toast): Toast {
  return t.action?.fileUndo !== undefined ? { ...t, action: undefined } : t;
}

function loadHistory(): Toast[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    return raw ? (JSON.parse(raw) as Toast[]).map(persistentToast) : [];
  } catch {
    return [];
  }
}

function loadErrorsSeenAt(): number {
  try {
    return Number(localStorage.getItem(ERRORS_SEEN_KEY)) || 0;
  } catch {
    return 0;
  }
}

/** Errors in the log the user hasn't looked at yet. */
export function unseenErrors(history: Toast[], seenAt: number): number {
  return history.filter((t) => t.variant === "error" && t.createdAt > seenAt).length;
}

function saveHistory(h: Toast[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(h.map(persistentToast)));
  } catch {
    // ignore quota / serialization failures
  }
}

export const useToasts = create<ToastState>((set, get) => ({
  toasts: [],
  history: loadHistory(),
  unreadIds: [],
  errorsSeenAt: loadErrorsSeenAt(),
  center: null,

  push: ({ id, variant, title, message, action, duration, log = true, detail, show = true, repeat: counts = true }) => {
    const key = id ?? nextId();
    // A repeat of a toast still on screen replaces it and counts up; it
    // doesn't stack another card or bump the unread count again.
    const prev = get().toasts.find((t) => t.id === key);
    const repeat = prev && counts ? (prev.repeat ?? 1) + 1 : undefined;
    const item: Toast = { id: key, variant, title, message, action, detail, repeat, version: appVersion, createdAt: Date.now() };
    let history = get().history;
    if (log) {
      history = [item, ...history.filter((t) => t.id !== item.id)].slice(0, MAX_HISTORY);
      saveHistory(history);
    }
    set((s) => ({
      toasts: show ? [...s.toasts.filter((t) => t.id !== item.id), item] : s.toasts,
      history,
      unreadIds: log && !prev ? [...s.unreadIds.filter((x) => x !== key), key] : s.unreadIds,
    }));
    const ms = duration ?? (variant === "error" ? 8000 : 4000);
    if (show && ms > 0)
      setTimeout(() => {
        // A replacement with the same id runs its own timer.
        if (get().toasts.some((t) => t === item)) get().dismiss(item.id);
      }, ms);
    return item.id;
  },

  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  openCenter: (filter = "all") => {
    set({ center: filter });
    get().markRead(filter);
  },
  closeCenter: () => set({ center: null }),
  markRead: (filter = "all") => {
    // Both lists show every error, so either one settles the error pill.
    const errorsSeenAt = Date.now();
    try {
      localStorage.setItem(ERRORS_SEEN_KEY, String(errorsSeenAt));
    } catch {
      // ignore quota failures
    }
    set((s) => {
      const shown = new Set(notificationsIn(s.history, filter).map((t) => t.id));
      return { unreadIds: filter === "all" ? [] : s.unreadIds.filter((id) => !shown.has(id)), errorsSeenAt };
    });
  },
  clearHistory: (filter = "all") => {
    const history = get().history.filter((t) => !inFilter(t, filter));
    saveHistory(history);
    const kept = new Set(history.map((t) => t.id));
    set((s) => ({ history, unreadIds: s.unreadIds.filter((id) => kept.has(id)) }));
  },
}));

// Call-from-anywhere helper (stores, ipc handlers, components).
const make =
  (variant: ToastVariant) =>
  (title: string, message?: string, action?: ToastAction, opts?: ToastOptions) =>
    useToasts.getState().push({ variant, title, message, action, ...opts });

export const toast = {
  info: make("info"),
  success: make("success"),
  error: make("error"),
  warning: make("warning"),
};

/** The full text "Copy details" puts on the clipboard: what failed, the
 *  message, the raw error, when, and the build it happened on. `version` is
 *  the running build, which may be newer than the error. */
export function toastDetails(t: Pick<Toast, "title" | "message" | "detail" | "createdAt" | "version">, version?: string | null): string {
  const lines = [t.title];
  if (t.message) lines.push(t.message);
  if (t.detail && t.detail !== t.message && !t.message?.includes(t.detail)) lines.push("", `Error: ${t.detail}`);
  lines.push("", `Time: ${new Date(t.createdAt).toISOString()}`);
  // Raised this session before the version was known: it can only be this one.
  const raisedBy = t.version ?? (t.createdAt >= LAUNCHED_AT ? version : undefined);
  if (raisedBy) lines.push(raisedBy === version || !version ? `Faro ${raisedBy}` : `Faro ${raisedBy} (now running ${version})`);
  else if (version) lines.push(`Faro version not recorded (now running ${version})`);
  return lines.join("\n");
}

/** Follow a toast's link: a settings section in-app, or an external URL. */
export function followToastAction(action: ToastAction): void {
  if (action.fileUndo !== undefined) {
    // The focused file pane runs it, so a question gets its dialog.
    const id = action.fileUndo;
    void import("@faro/file-ui").then((m) => m.requestUndo("undo", id));
    return;
  }
  if (action.settings) {
    useLayout.getState().openSettings(action.settings);
    return;
  }
  if (action.connect) {
    // Loaded on demand: the connection stores import this one.
    const target = action.connect;
    void import("@/lib/linkTarget").then((m) => m.connectLinkTarget(target));
    return;
  }
  if (action.chooseServer) {
    void import("./connectionsStore").then((m) =>
      m.useConnections.getState().profiles.length
        ? useLayout.getState().openServerPicker()
        : useLayout.getState().openNewConnection());
    return;
  }
  if (action.clis) {
    const target = action.clis;
    if (target.signIn) {
      void import("@/stores/cliStore").then((m) => m.useClis.getState().signIn(target.tool as never, target.account));
    } else {
      useLayout.getState().openClis(target.tool as never);
    }
    return;
  }
  if (action.url) void ipc.openExternalUrl(action.url);
}
