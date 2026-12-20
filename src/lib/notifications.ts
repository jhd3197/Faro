// Desktop notifications (Plan 16 Phase 3). A small, curated set of OS toasts for
// events that matter when Faro isn't focused: a transfer batch draining the
// active queue, a folder-sync pair entering its error state, and an
// edit-in-place save failing (the user may have Faro hidden while editing).
//
// The events are decided and gated *here* rather than in the Rust backend
// because the frontend already tracks all of this state (the transfer stream,
// the sync store, the editor error event) and can cheaply check window focus.
// Everything is behind the `notifications` setting (default on, unfocused-only),
// permission is requested lazily on the first eligible event, and clicking a
// toast focuses the window (and, where it applies, opens the relevant panel).
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
  onAction,
} from "@tauri-apps/plugin-notification";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useSettings } from "@/stores/settingsStore";
import { useSync } from "@/stores/syncStore";
import { onTransferEvent, onTransferProgressBatch, onEditError } from "@/lib/ipc";
import { useLayout } from "@/stores/layoutStore";
import { SETTINGS_ENTRY_POINTS } from "@/lib/settingsNav";
import { useTransfers } from "@/stores/transfersStore";
import { useToasts } from "@/stores/toastStore";
import { describeTally, handedOver, tallyTitle, tallyTransfers } from "@/lib/transferSummary";
import type { Transfer } from "@/lib/types";

type Permission = "unknown" | "granted" | "denied";
let permission: Permission = "unknown";

/** Ask for notification permission once, lazily. Cached so we don't re-prompt. */
async function ensurePermission(): Promise<boolean> {
  if (permission === "granted") return true;
  if (permission === "denied") return false;
  try {
    let granted = await isPermissionGranted();
    if (!granted) granted = (await requestPermission()) === "granted";
    permission = granted ? "granted" : "denied";
    return granted;
  } catch {
    permission = "denied";
    return false;
  }
}

async function windowFocused(): Promise<boolean> {
  try {
    return await getCurrentWindow().isFocused();
  } catch {
    // Fall back to the DOM's own idea of focus if the window API is unavailable.
    try {
      return document.hasFocus();
    } catch {
      return true; // assume focused → suppress, the safe default
    }
  }
}

// Where each alert leads, by the id it was sent with. An alert can sit in the
// OS tray long after newer ones arrived, so a click has to name its own.
const MAX_ROUTES = 50;
const routes = new Map<number, () => void>();
let nextId = 0;

const openHistory = () => useToasts.getState().openCenter("all");

/** The id of the clicked alert. Platforms pass it at the top level or on the
 *  notification itself; some pass nothing. */
function clickedId(event: unknown): number | undefined {
  const e = event as { id?: unknown; notification?: { id?: unknown } } | null | undefined;
  const id = Number(e?.notification?.id ?? e?.id ?? NaN);
  return Number.isFinite(id) ? id : undefined;
}

async function notify(title: string, body: string, route?: () => void): Promise<boolean> {
  const s = useSettings.getState().notifications;
  if (!s.enabled) return false;
  if (s.unfocusedOnly && (await windowFocused())) return false;
  if (!(await ensurePermission())) return false;
  const id = ++nextId;
  routes.set(id, route ?? openHistory);
  if (routes.size > MAX_ROUTES) routes.delete(routes.keys().next().value!);
  try {
    sendNotification({ id, title, body });
    return true;
  } catch {
    return false;
  }
}

/** Wire the curated events. Returns a cleanup that removes every listener. */
export function initNotifications(): () => void {
  const cleanups: Array<() => void> = [];
  // The event subscriptions resolve asynchronously, but React (StrictMode in the
  // main window) can run cleanup *before* they resolve. Guard with a flag so a
  // subscription that lands after teardown immediately unsubscribes — otherwise
  // the double-mount leaks a listener and every toast fires twice.
  let cancelled = false;
  const track = (p: Promise<() => void>) => {
    void p.then((un) => {
      if (cancelled) un();
      else cleanups.push(un);
    });
  };

  // ---- Transfer batches: notify when the active queue drains ----
  // Track in-flight transfer ids; when the last one finishes, summarise the
  // rows that settled as a single toast — never one-per-file. The counts come
  // from the same tally as the queue and Upload results.
  const active = new Set<string>();
  const settled = new Map<string, Transfer>();

  // A moment's grace: small files finish before the next one is queued, and
  // each of those gaps is not the end of the batch.
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  cleanups.push(() => clearTimeout(flushTimer));
  const flushBatch = () => {
    clearTimeout(flushTimer);
    if (active.size === 0 && settled.size > 0) flushTimer = setTimeout(sendBatch, 250);
  };
  const sendBatch = () => {
    if (active.size > 0) return;
    const tally = tallyTransfers(settled.values());
    settled.clear();
    const body = describeTally(tally);
    if (!body) return;
    void notify(tallyTitle(tally), body, () => useTransfers.getState().setPanelOpen(true));
  };

  // Progress also catches a transfer whose `added` we missed (listener
  // attached mid-flight).
  track(onTransferProgressBatch((ts) => ts.forEach((t) => active.add(t.id))));
  track(onTransferEvent((kind, t) => {
    if (handedOver(t)) {
      // Its files have rows of their own, already counted as active.
      active.delete(t.id);
      flushBatch();
      return;
    }
    // A failed folder stream is about to be replaced by per-file rows.
    if (kind === "error" && t.recovery === "perFile") return;
    // A row that could never be queued arrives as `added`, already failed.
    // A canceled row has no terminal event of its own. A paused one is still
    // in flight (it emits nothing until resumed).
    const finished = kind === "done" || kind === "error" || t.status === "canceled" || t.status === "error";
    if (!finished) {
      if (kind === "added") active.add(t.id);
      return;
    }
    if (active.delete(t.id) || kind === "added") settled.set(t.id, t);
    flushBatch();
  }));

  // ---- Edit-in-place save failures ----
  track(onEditError((e) => {
    const name = e.remotePath.split(/[\\/]/).pop() || e.remotePath;
    void notify("Couldn't save edit", `${name}: ${e.message}`);
  }));

  // ---- Folder-sync pairs entering their error state ----
  // Diff the sync store's pair list on every change; notify on a transition
  // *into* "error" (not while it stays there) so we don't repeat.
  const prevErr = new Map<string, boolean>();
  // Seed with the current state so a pair already in error at boot doesn't
  // fire a stale toast.
  for (const p of useSync.getState().pairs ?? []) prevErr.set(p.id, p.state === "error");
  const unsubSync = useSync.subscribe((state) => {
    for (const p of state.pairs ?? []) {
      const was = prevErr.get(p.id) ?? false;
      const now = p.state === "error";
      if (now && !was) {
        void notify(
          "Folder sync error",
          `${p.name}: ${p.lastError ?? "sync failed"}`,
          () => {
            try {
              useLayout.getState().openSettings(SETTINGS_ENTRY_POINTS.folderSyncError);
            } catch {
              /* ignore */
            }
          }
        );
      }
      prevErr.set(p.id, now);
    }
  });
  cleanups.push(unsubSync);

  // ---- Click-to-focus (best-effort; toast-click support varies by OS) ----
  void onAction((event) => {
    try {
      void getCurrentWindow().setFocus();
    } catch {
      /* ignore */
    }
    try {
      // Not identified, or from an earlier run: the history has it; guessing
      // could open another task.
      const id = clickedId(event);
      ((id !== undefined && routes.get(id)) || openHistory)();
    } catch {
      /* ignore */
    }
  })
    .then((listener) => {
      const un = () => void listener.unregister();
      if (cancelled) un();
      else cleanups.push(un);
    })
    .catch(() => {
      /* onAction unsupported here — window still focuses on click via the OS */
    });

  return () => {
    cancelled = true;
    for (const c of cleanups) {
      try {
        c();
      } catch {
        /* ignore */
      }
    }
  };
}
