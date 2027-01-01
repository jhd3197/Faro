import { create } from "zustand";
import { useTips } from "./tipsStore";
import {
  ipc,
  inspectUploadPaths,
  verifyUploadDirectories,
  onTransferEvent,
  onTransferProgressBatch,
  onTransferQueue,
} from "@/lib/ipc";
import { useSettings } from "./settingsStore";
import { toast } from "./toastStore";
import { useConflicts, type ConflictDecision } from "./conflictStore";
import { baseName } from "@/lib/format";
import { messageOf } from "@/lib/errors";
import { SETTINGS_ENTRY_POINTS } from "@/lib/settingsNav";
import { expandTransferIds, handedOver } from "@/lib/transferSummary";
import { uploadResult } from "@/lib/uploadOutcome";
import {
  LOCAL_SESSION,
  type SessionId,
  type Transfer,
  type OverwritePolicy,
} from "@/lib/types";

/** A file/folder queued for transfer. Lighter than DirEntry so native-picker
 *  paths (which have no metadata) can be enqueued too. */
export interface TransferItem {
  path: string;
  kind: "file" | "directory";
  size?: number;
  modified?: number;
}

/** Map a DirEntry (kind may be symlink/other) to a TransferItem (file/dir). */
export function toTransferItem(e: {
  path: string;
  kind: string;
  size?: number;
  modified?: number | null;
  linkDir?: boolean;
}): TransferItem {
  return {
    path: e.path,
    // A link to a folder copies the folder's contents.
    kind: e.kind === "directory" || (e.kind === "symlink" && e.linkDir) ? "directory" : "file",
    size: e.size,
    modified: e.modified ?? undefined,
  };
}

type BatchItem = TransferItem & { fingerprint?: string; files?: number; directories?: number };

export interface UploadReport {
  id: string;
  sessionId: string;
  /** Before preparation, the original selection. Afterward only the items
   *  that could not start, with their original inventory fingerprints. */
  retryItems: BatchItem[];
  inventoryReady: boolean;
  publication?: { stagedPath: string; finalPath: string };
  directoryPaths: string[];
  validation: "waiting" | "checking" | "done" | "error";
  destination: string;
  files: number;
  directories: number;
  verifiedDirectories: number;
  bytes: number;
  transferIds: string[];
  errors: string[];
  skipped: number;
  skippedFolders?: number;
  /** Keep the outcome, but no path, error text or retry action, after row dismissal. */
  dismissed?: Record<string, Pick<Transfer, "status" | "transferred">>;
  canceled: boolean;
  preparing: boolean;
}

interface TransfersState {
  uploadReports: UploadReport[];
  uploadReportsOpen: boolean;
  setUploadReportsOpen: (open: boolean) => void;
  startPendingUploads: (reportId: string) => Promise<void>;
  validateUploads: () => Promise<void>;
  byId: Record<string, Transfer>;
  /** Why the last action on a row was refused, shown on that row. */
  actionErrors: Record<string, string>;
  panelOpen: boolean;
  /** Waiting (queued) transfer ids in FIFO order — position = index + 1. */
  queue: string[];
  pausedAll: boolean;
  concurrency: number;
  throttleKbps: number;

  togglePanel: () => void;
  setPanelOpen: (open: boolean) => void;
  /** Open the panel for work that just started, if the setting allows it.
   *  Everything Faro opens by itself goes through here; a click uses
   *  `setPanelOpen`. */
  autoOpenPanel: () => void;

  initListeners: () => Promise<() => void>;
  loadInitial: () => Promise<void>;

  // Low-level starts. `policy` overrides the default overwrite policy for this
  // one transfer (used after the user answers the conflict prompt).
  download: (
    sessionId: SessionId,
    remotePath: string,
    localDir: string,
    policy?: OverwritePolicy
  ) => Promise<string>;
  upload: (
    sessionId: SessionId,
    localPath: string,
    remoteDir: string,
    policy?: OverwritePolicy
  ) => Promise<string>;
  downloadDir: (
    sessionId: SessionId,
    remoteDir: string,
    localDir: string,
    policy?: OverwritePolicy
  ) => Promise<string[]>;
  uploadDir: (
    sessionId: SessionId,
    localDir: string,
    remoteDir: string,
    policy?: OverwritePolicy
  ) => Promise<string[]>;
  // Batch entry points: detect name collisions against the destination and
  // prompt (FileZilla-style) before starting each transfer.
  enqueueDownloads: (
    sessionId: SessionId,
    items: TransferItem[],
    localDir: string
  ) => Promise<void>;
  enqueueUploads: (
    sessionId: SessionId,
    items: TransferItem[],
    remoteDir: string,
    staged?: boolean
  ) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  pause: (id: string) => Promise<void>;
  resume: (id: string) => Promise<void>;
  retry: (id: string) => Promise<void>;
  move: (id: string, dir: "up" | "down") => Promise<void>;
  pauseAll: () => Promise<void>;
  resumeAll: () => Promise<void>;
  setConcurrency: (n: number) => Promise<void>;
  setThrottle: (kbps: number) => Promise<void>;
  /** Drop finished work. Failures stay until retried or dismissed. */
  clearFinished: () => void;
  /** Take a failed or canceled row off the list. */
  dismiss: (id: string) => void;
  /** Take an upload result off the list, with its failed rows. */
  dismissReport: (id: string) => void;
}

/** Map a conflict action to the backend overwrite policy. "skip"/"cancel" are
 *  handled by the caller (they don't start a transfer), so this only covers the
 *  two that do. */
function actionToPolicy(action: ConflictDecision["action"]): OverwritePolicy {
  return action === "rename" ? "rename" : "overwrite";
}

/** Shared conflict loop. Lists the destination once, then for each item either
 *  starts it (no collision, or user chose overwrite/rename) or skips it. A
 *  remembered "apply to all" decision short-circuits later prompts; "cancel"
 *  stops the batch. */
async function runBatch(
  destSessionId: SessionId,
  destDir: string,
  side: "local" | "remote",
  items: BatchItem[],
  start: (item: BatchItem, policy: OverwritePolicy) => Promise<unknown>
) {
  const outcome = { errors: [] as string[], skipped: 0, skippedFolders: 0, canceled: false };
  const launch = async (item: BatchItem, policy: OverwritePolicy) => {
    try { await start(item, policy); }
    catch (error) {
      const message = `${item.path}: ${String(error)}`;
      outcome.errors.push(message);
      // One card per batch, counting up, instead of one per failed item.
      toast.error(`Couldn't start transferring ${baseName(item.path) || item.path}`, String(error), undefined, {
        id: `transfer-start:${destDir}`,
        detail: message,
      });
    }
  };
  const settings = useSettings.getState();
  const defaultPolicy = settings.overwritePolicy;

  // "Don't ask" mode (the user ticked "remember" before, or turned prompts off
  // in Settings): apply the saved default silently — the original behaviour.
  // "Only changed" compares each upload with the server's file, so there is
  // nothing to ask about either. Downloads just overwrite, so those still ask.
  if (!settings.promptOnOverwrite || (side === "remote" && defaultPolicy === "update")) {
    for (const item of items) await launch(item, defaultPolicy);
    return outcome;
  }

  // listDirectory also rejects missing or incomplete directories. None of
  // those failures proves that a write to the target name is safe.
  const existing = new Map<string, { size: number; modified?: number }>();
  let unchecked = false;
  try {
    const list = await ipc.listDirectory(destSessionId, destDir);
    for (const e of list) {
      existing.set(e.name, { size: e.size, modified: e.modified ?? undefined });
    }
  } catch {
    unchecked = true;
  }

  let remembered: ConflictDecision | null = null;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const name = baseName(item.path);
    const hit = existing.get(name);
    let policy: OverwritePolicy = defaultPolicy;

    if (hit || unchecked) {
      const decision: ConflictDecision =
        remembered ??
        (await useConflicts.getState().ask({
          name,
          destDir,
          side,
          kind: item.kind,
          unchecked,
          remaining: items.length - i - 1,
          existingSize: item.kind === "file" ? hit?.size : undefined,
          existingModified: hit?.modified ?? undefined,
          sourceSize: item.kind === "file" ? item.size : undefined,
          sourceModified: item.modified,
        }));

      if (decision.applyToAll) remembered = decision;
      if (!unchecked && decision.remember && decision.action !== "cancel") {
        // Persist as the default AND stop asking from now on.
        settings.setOverwritePolicy(
          decision.action === "skip" ? "skip" : actionToPolicy(decision.action)
        );
        settings.setPromptOnOverwrite(false);
        const what = { skip: "be skipped", rename: "keep both copies", overwrite: "be overwritten" }[decision.action];
        toast.info("Faro won't ask about existing files again", `From now on they will ${what}.`, {
          label: "Change in Settings",
          settings: SETTINGS_ENTRY_POINTS.existingFiles,
        }, { id: "transfer-overwrite-default", duration: 10_000 });
      }
      if (decision.action === "cancel" || (unchecked && decision.action === "rename")) {
        outcome.canceled = true;
        break;
      }
      if (decision.action === "skip") {
        // A folder skipped at the prompt never creates queue rows. Use the
        // inventory for both counts, including folders with no files.
        outcome.skipped += item.files ?? (item.kind === "file" ? 1 : 0);
        outcome.skippedFolders += item.directories ?? (item.kind === "directory" ? 1 : 0);
        continue;
      }
      policy = actionToPolicy(decision.action);
    }

    await launch(item, policy);
  }
  return outcome;
}

function indexBy(transfers: Transfer[]): Record<string, Transfer> {
  return transfers.reduce<Record<string, Transfer>>((acc, t) => {
    acc[t.id] = t;
    return acc;
  }, {});
}

/** Finished files since the queue was last idle: one card that counts up, so a
 *  big batch can't push an earlier error out of the notification history. */
let batch = { key: 0, files: 0 };

const isActive = (t: Transfer) => t.status === "transferring" || t.status === "queued";

// The engine can emit a row before returning its ID, both at startup and
// when a folder stream falls back to per-file transfers.
function awaitingIds(report: UploadReport, byId: Record<string, Transfer>) {
  return report.preparing || report.transferIds.some(id => {
    const row = byId[id];
    return row?.recovery === "perFile" && !row.replacedBy;
  });
}

export const useTransfers = create<TransfersState>((set, get) => ({
  uploadReports: [],
  uploadReportsOpen: true,
  setUploadReportsOpen: (open) => set({ uploadReportsOpen: open }),
  validateUploads: async () => {
    for (const report of get().uploadReports) {
      if (!report.inventoryReady || report.preparing || report.retryItems.length || report.validation !== "waiting" ||
          report.errors.length || report.canceled || report.skipped || report.skippedFolders) continue;
      const ids = expandTransferIds(report.transferIds, get().byId);
      if (report.dismissed && ids.some(id => report.dismissed?.[id])) continue;
      const rows = ids.map(id => get().byId[id]);
      // A folder sent as one stream is a single row carrying many files.
      const carried = rows.reduce((n, t) => n + (t?.files ?? 1), 0);
      if (carried !== report.files || rows.some((t) => t?.status !== "done")) continue;
      // A concurrent validation may have claimed another report while we
      // awaited the preceding one. Never publish the same stage twice.
      if (!get().uploadReports.includes(report)) continue;
      const update = (patch: Partial<UploadReport>) => set((s) => ({ uploadReports:
        s.uploadReports.map((r) => r.id === report.id ? { ...r, ...patch } : r) }));
      update({ validation: "checking" });
      try {
        if (rows.reduce((total, row) => total + (row?.transferred ?? 0), 0) !== report.bytes) {
          throw new Error("Transferred bytes differ from the original upload inventory");
        }
        await verifyUploadDirectories(report.sessionId, report.directoryPaths);
        let destination = report.destination;
        if (report.publication) {
          const { stagedPath, finalPath } = report.publication;
          const parent = finalPath.slice(0, finalPath.lastIndexOf("/")) || "/";
          const name = finalPath.slice(finalPath.lastIndexOf("/") + 1);
          const existing = await ipc.listDirectory(report.sessionId, parent);
          if (existing.some((entry) => entry.name === name)) throw new Error(`Publication destination already exists: ${finalPath}`);
          await ipc.renamePath(report.sessionId, stagedPath, finalPath);
          destination = finalPath;
        }
        update({ validation: "done", verifiedDirectories: report.directories, destination });
      } catch (error) {
        update({ validation: "error", errors: [...report.errors, String(error)], verifiedDirectories: 0 });
        toast.error("Couldn't verify the upload", String(error), undefined, {
          id: `upload-verify:${report.sessionId}`,
          detail: String(error),
        });
      }
    }
  },
  byId: {},
  actionErrors: {},
  panelOpen: false,
  queue: [],
  pausedAll: false,
  concurrency: 3,
  throttleKbps: 0,

  togglePanel: () => set((s) => ({ panelOpen: !s.panelOpen, uploadReportsOpen: !s.panelOpen })),
  setPanelOpen: (open) => set({ panelOpen: open, uploadReportsOpen: open }),
  autoOpenPanel: () => {
    if (!get().panelOpen && useSettings.getState().autoOpenTransferPanel) set({ panelOpen: true });
  },

  initListeners: async () => {
    const unlistenEvents = await onTransferEvent((kind, t) => {
      // "updated" is treated exactly like progress: replace the byId entry.
      // It never toasts (it also carries the mid-auto-retry "retrying in Ns"
      // state, which is not a terminal outcome).
      if (kind === "added" && !Object.values(get().byId).some(isActive)) batch = { key: batch.key + 1, files: 0 };
      set((s) => {
        const { [t.id]: _settled, ...actionErrors } = s.actionErrors;
        return { byId: { ...s.byId, [t.id]: t }, actionErrors };
      });
      if (kind === "added") get().autoOpenPanel();
      void get().validateUploads();
      // Surface terminal outcomes as toasts so background transfers aren't silent.
      if (kind === "done") {
        const verb = t.kind === "upload" ? "Uploaded" : "Downloaded";
        if (t.status === "skipped") {
          toast.info("Transfer skipped", baseName(t.source));
        } else {
          batch.files += t.files ?? 1;
          toast.success(
            "File transfer complete",
            batch.files === 1 ? `${verb} ${baseName(t.source)}` : `${batch.files} files, last ${baseName(t.source)}`,
            undefined,
            { id: `transfer-batch:${batch.key}`, repeat: false },
          );
          useTips.getState().trigger("first-transfer");
        }
      } else if (kind === "error" && t.recovery !== "perFile") {
        // Retries of the same transfer replace its card.
        toast.error(
          `Couldn't ${t.kind === "upload" ? "upload" : "download"} ${baseName(t.source)}`,
          t.error || undefined,
          undefined,
          { id: `transfer:${t.id}`, detail: t.error || undefined },
        );
      }
    });
    // One set() per 250 ms batch, however many transfers are running.
    const unlistenBatch = await onTransferProgressBatch((ts) => {
      set((s) => {
        const byId = { ...s.byId };
        for (const t of ts) byId[t.id] = t;
        return { byId };
      });
    });
    const unlistenQueue = await onTransferQueue((q) => {
      set({
        queue: q.waiting,
        pausedAll: q.pausedAll,
        concurrency: q.concurrency,
        throttleKbps: q.throttleKbps,
      });
    });
    return () => {
      unlistenEvents();
      unlistenBatch();
      unlistenQueue();
    };
  },

  loadInitial: async () => {
    const [list, q] = await Promise.all([
      ipc.listTransfers(),
      ipc.transferQueueState(),
    ]);
    set({
      byId: indexBy(list),
      queue: q.waiting,
      pausedAll: q.pausedAll,
      concurrency: q.concurrency,
      throttleKbps: q.throttleKbps,
    });
  },

  download: async (sessionId, remotePath, localDir, policy) => {
    const p = policy ?? useSettings.getState().overwritePolicy;
    return ipc.startDownload(sessionId, remotePath, localDir, p);
  },

  upload: async (sessionId, localPath, remoteDir, policy) => {
    const p = policy ?? useSettings.getState().overwritePolicy;
    return ipc.startUpload(sessionId, localPath, remoteDir, p);
  },

  downloadDir: async (sessionId, remoteDir, localDir, policy) => {
    const p = policy ?? useSettings.getState().overwritePolicy;
    return ipc.startDirectoryDownload(sessionId, remoteDir, localDir, p);
  },

  uploadDir: async (sessionId, localDir, remoteDir, policy) => {
    const p = policy ?? useSettings.getState().overwritePolicy;
    return ipc.startDirectoryUpload(sessionId, localDir, remoteDir, p);
  },

  enqueueDownloads: async (sessionId, items, localDir) => {
    await runBatch(LOCAL_SESSION, localDir, "local", items, (item, policy) =>
      item.kind === "directory"
        ? get().downloadDir(sessionId, item.path, localDir, policy)
        : get().download(sessionId, item.path, localDir, policy)
    );
  },

  enqueueUploads: async (sessionId, items, remoteDir, staged = false) => {
    if (!items.length) return;
    const id = crypto.randomUUID();
    const parent = remoteDir.replace(/\/$/, "");
    // Retain the publication intent even if inventory or mkdir fails.
    const publication = staged ? { stagedPath: `${parent}/.faro-staging-${id}`, finalPath: `${parent}/release-${id}` } : undefined;
    const report: UploadReport = {
      id, sessionId, retryItems: items, publication, directoryPaths: [], validation: "waiting",
      destination: publication ? `${publication.stagedPath} → ${publication.finalPath}` : remoteDir,
      files: 0, directories: 0,
      verifiedDirectories: 0, bytes: 0, transferIds: [], errors: [], skipped: 0,
      canceled: false, preparing: false, inventoryReady: false,
    };
    set((s) => ({ uploadReports: [...s.uploadReports, report] }));
    // Same rule as the queue: results open by themselves only when the setting
    // allows it, and what the user already opened or hid stays that way.
    if (useSettings.getState().autoOpenTransferPanel) set({ panelOpen: true, uploadReportsOpen: true });
    else if (!get().panelOpen) set({ uploadReportsOpen: false });
    await get().startPendingUploads(id);
  },

  startPendingUploads: async (id) => {
    const previous = get().uploadReports.find((r) => r.id === id);
    if (!previous?.retryItems.length || previous.preparing || previous.validation !== "waiting") return;
    const { sessionId, publication, retryItems: items } = previous;
    const remoteDir = publication?.stagedPath ?? previous.destination;
    const report: UploadReport = {
      ...previous, preparing: true, retryItems: [], errors: [], transferIds: [...previous.transferIds],
    };
    const publish = () => set((s) => ({ uploadReports: s.uploadReports.map((r) => r.id !== id ? r : {
      ...report, dismissed: r.dismissed, transferIds: [...report.transferIds],
      retryItems: [...report.retryItems], errors: [...report.errors],
    }) }));
    publish();
    try {
      let pending = items;
      if (!report.inventoryReady) {
        const inventory = await inspectUploadPaths(items.map((item) => item.path));
        if (publication) {
          const caps = await ipc.capabilities(sessionId);
          if (!caps.hasDirectories || !caps.canRename) throw new Error("This server cannot publish a staged directory");
          await ipc.createDirectory(sessionId, publication.stagedPath);
        }
        report.files = inventory.reduce((n, i) => n + i.files, 0);
        report.directories = inventory.reduce((n, i) => n + i.directories, 0);
        report.directoryPaths = inventory.flatMap((i) => i.directoryPaths.map((relative) =>
          `${remoteDir.replace(/\/$/, "")}/${relative}`));
        report.bytes = inventory.reduce((n, i) => n + i.size, 0);
        report.inventoryReady = true;
        pending = inventory;
        publish();
      }
      // Continue the same batch. Already queued files still count toward its
      // full validation, and the backend checks each retry's fingerprint.
      const result = await runBatch(sessionId, remoteDir, "remote", pending, async (item, policy) => {
        try {
          if (item.kind === "directory") {
            const ids = await ipc.startDirectoryUpload(sessionId, item.path, remoteDir, policy, item.fingerprint);
            report.transferIds.push(...ids);
            // Final directory counts are validated after every file is done.
          } else {
            report.transferIds.push(await ipc.startUpload(sessionId, item.path, remoteDir, policy, item.fingerprint));
          }
          publish();
        } catch (error) {
          report.retryItems.push(item);
          throw error;
        }
      });
      report.errors.push(...result.errors);
      report.skipped += result.skipped;
      report.skippedFolders = (report.skippedFolders ?? 0) + result.skippedFolders;
      report.canceled ||= result.canceled;
    } catch (error) {
      if (!report.inventoryReady) report.retryItems = items;
      report.errors.push(String(error));
      toast.error("Upload incomplete", String(error), undefined, { id: `upload:${report.id}`, detail: String(error) });
    } finally {
      report.preparing = false;
      publish();
      void get().validateUploads();
    }
  },

  cancel: (id) => onRow(id, () => ipc.cancelTransfer(id)),
  pause: (id) => onRow(id, () => ipc.transferPause(id)),
  resume: (id) => onRow(id, () => ipc.transferResume(id)),
  retry: (id) => onRow(id, () => ipc.transferRetry(id)),
  move: (id, dir) => onRow(id, () => ipc.transferMove(id, dir)),

  pauseAll: async () => {
    await ipc.transferPauseAll();
  },

  resumeAll: async () => {
    await ipc.transferResumeAll();
  },

  setConcurrency: async (n) => {
    await ipc.transferSetConcurrency(n);
  },

  setThrottle: async (kbps) => {
    await ipc.transferSetThrottle(kbps);
  },

  clearFinished: () => {
    const s = get();
    // A result goes together with its rows, and only once nothing in it needs
    // attention: a report missing some of its rows could never settle.
    const uploadReports = s.uploadReports.filter((r) => {
      const { pending, rows } = uploadResult(r, s.byId);
      return pending || rows.some(t => t?.status === "error") || r.errors.length > 0;
    });
    const needed = new Set(uploadReports.flatMap((r) => [...r.transferIds, ...expandTransferIds(r.transferIds, s.byId)]));
    // Keep unassigned upload rows until all in-flight start calls return.
    if (uploadReports.some(r => awaitingIds(r, s.byId))) {
      const assigned = new Set(s.uploadReports.flatMap(r => [...r.transferIds, ...expandTransferIds(r.transferIds, s.byId)]));
      for (const t of Object.values(s.byId)) {
        if (t.kind === "upload" && !assigned.has(t.id)) needed.add(t.id);
      }
    }
    // Paused rows are still in flight, and a failure waits for a decision.
    forgetRows((t) => !needed.has(t.id) &&
      (["done", "skipped", "canceled"].includes(t.status) || handedOver(t)));
    set({ uploadReports });
  },

  dismiss: (id) => {
    const { byId, uploadReports } = get();
    const row = byId[id];
    if (!row || (row.status !== "error" && row.status !== "canceled") || row.recovery === "perFile") return;
    if (row.kind === "upload") {
      const result = { status: row.status, transferred: row.transferred };
      set({ uploadReports: uploadReports.map(report => {
        // Only IDs that end up in this report will contribute to its tally.
        if (!awaitingIds(report, byId) && !expandTransferIds(report.transferIds, byId).includes(id)) return report;
        return { ...report, dismissed: { ...report.dismissed, [id]: result } };
      }) });
    }
    forgetRows(t => t.id === id);
  },

  dismissReport: (id) => {
    const s = get();
    const report = s.uploadReports.find((r) => r.id === id);
    if (!report) return;
    const ids = new Set([...report.transferIds, ...expandTransferIds(report.transferIds, s.byId)]);
    set({ uploadReports: s.uploadReports.filter((r) => r.id !== id) });
    forgetRows((t) => ids.has(t.id) && !isActive(t) && t.status !== "paused");
  },
}));

/** Run an action on one row. A refusal is explained on that row, which keeps
 *  everything else it was showing. */
async function onRow(id: string, action: () => Promise<unknown>): Promise<void> {
  const clear = () => useTransfers.setState((s) => {
    const { [id]: _cleared, ...actionErrors } = s.actionErrors;
    return { actionErrors };
  });
  clear();
  try {
    await action();
  } catch (e) {
    useTransfers.setState((s) => ({ actionErrors: { ...s.actionErrors, [id]: messageOf(e) } }));
  }
}

function forgetRows(gone: (t: Transfer) => boolean) {
  const rows = Object.values(useTransfers.getState().byId);
  const cleared = rows.filter(gone).map((t) => t.id);
  if (!cleared.length) return;
  useTransfers.setState({ byId: indexBy(rows.filter((t) => !gone(t))) });
  // Free them in the backend too, so a reload doesn't bring them back.
  void ipc.transferForgetFinished(cleared).catch(() => {});
}
