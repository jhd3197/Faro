import { useEffect, useState, type RefObject } from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  X,
  ChevronDown,
  ChevronUp,
  Trash2,
  ArrowDownUp,
  Pause,
  Play,
  RotateCcw,
  Settings2,
} from "lucide-react";
import { useTransfers } from "@/stores/transfersStore";
import { syncOf, useSync } from "@/stores/syncStore";
import { useConnections } from "@/stores/connectionsStore";
import { describeTally, handedOver, tallyTransfers } from "@/lib/transferSummary";
import { useLayout } from "@/stores/layoutStore";
import { useSettings } from "@/stores/settingsStore";
import { SETTINGS_ENTRY_POINTS } from "@/lib/settingsNav";
import type { Transfer } from "@/lib/types";
import { cn } from "@/lib/cn";
import { fmtEta, fmtRate } from "@/lib/format";
import { exactBytes } from "@faro/file-ui";
import { toastError } from "@/lib/errors";
import { Elapsed } from "./ui/Elapsed";
import { ResizablePanel } from "./ResizablePanel";

export function TransferQueue({ containerRef }: { containerRef: RefObject<HTMLElement | null> }) {
  const {
    byId,
    panelOpen,
    setPanelOpen,
    cancel,
    clearFinished,
    initListeners,
    loadInitial,
    queue,
    pausedAll,
    throttleKbps,
    pauseAll,
    resumeAll,
    setThrottle,
    pause,
    resume,
    retry,
    move,
    dismiss,
    actionErrors,
  } = useTransfers();
  const concurrency = useSettings((s) => s.transferConcurrency);
  const runningPlans = useSync((s) => s.runningPlans);

  useEffect(() => {
    // Listeners first, so a failed initial load can't leave the queue deaf
    // for the whole session; the cancelled flag drops a listener that
    // resolves after unmount (StrictMode) instead of leaking a duplicate.
    let unsub: (() => void) | undefined;
    let cancelled = false;
    initListeners().then((u) => {
      if (cancelled) u();
      else unsub = u;
    });
    loadInitial().catch((e) => toastError(e, "Couldn't load saved transfers"));
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [initListeners, loadInitial]);

  if (!panelOpen) return null;
  const sections = sectionRows(Object.values(byId), queue);
  const transfers = sections.flatMap((s) => s.rows);

  const count = (status: Transfer["status"]) => transfers.filter((t) => t.status === status).length;
  const counts = [
    [count("transferring"), "active"],
    [count("queued"), "queued"],
    [count("paused"), "paused"],
  ].filter(([n, label]) => n || label === "active");
  const finished = describeTally(tallyTransfers(transfers.filter((t) => !IN_FLIGHT.has(t.status))));
  const totalSpeed = transfers.reduce(
    (sum, t) => sum + (t.status === "transferring" ? t.bytesPerSec ?? 0 : 0),
    0
  );

  return (
    <ResizablePanel
      id="transfers"
      label="Transfers"
      axis="y"
      defaultSize={256}
      min={96}
      maxFraction={0.7}
      collapsible={false}
      fit="max"
      containerRef={containerRef}
      className="anim-slide-up"
    >
    <div className="flex min-h-0 flex-1 flex-col bg-bg-panel">
      <div className="flex items-center gap-2 border-b border-border bg-bg-subtle px-3 py-1.5">
        <span className="text-xs font-semibold uppercase tracking-wider text-text-muted">
          Transfers
        </span>
        {transfers.some((t) => IN_FLIGHT.has(t.status)) && (
          <span data-transfer-counts="" className="shrink-0 rounded bg-accent/20 px-1.5 py-0.5 text-[10px] font-medium text-accent">
            {counts.map(([n, label]) => `${n} ${label}`).join(" · ")}
          </span>
        )}
        {finished && (
          <span data-transfer-summary="" className="min-w-0 truncate text-[11px] text-text-muted" title={finished}>
            {finished}
          </span>
        )}
        {totalSpeed > 0 && (
          <span className="text-[11px] tabular-nums text-text-muted" title="Combined speed of running transfers">
            {fmtRate(totalSpeed)}
          </span>
        )}
        <div className="flex-1" />
        <ThrottleInput value={throttleKbps} onCommit={setThrottle} />
        <button
          onClick={() => useLayout.getState().openSettings(SETTINGS_ENTRY_POINTS.transferPanel)}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text"
          title={`Up to ${concurrency} at once. Change in Settings`}
          aria-label="Change transfer limits in Settings"
          data-transfer-settings-link
        >
          <Settings2 size={12} />
        </button>
        <button
          onClick={() => (pausedAll ? resumeAll() : pauseAll())}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text"
          title={pausedAll ? "Resume all" : "Pause all"}
        >
          {pausedAll ? <Play size={12} /> : <Pause size={12} />}
        </button>
        <button
          onClick={clearFinished}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text"
          title="Clear finished. Failures stay until you retry or dismiss them"
          aria-label="Clear finished"
        >
          <Trash2 size={12} />
        </button>
        <button
          onClick={() => setPanelOpen(false)}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text"
          title="Hide"
        >
          <ChevronDown size={14} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto">
        {Object.entries(runningPlans).map(([id, label]) => (
          <div key={id} role="status" data-sync-running className="flex items-center gap-2 border-b border-border px-3 py-2 text-xs">
            <span className="shrink-0 font-medium text-accent">Sync in progress</span>
            <span className="truncate text-text-muted" title={label}>{label}</span>
          </div>
        ))}
        {transfers.length === 0 && !Object.keys(runningPlans).length && (
          <div className="flex flex-col items-center justify-center px-3 py-8 text-center anim-fade">
            <div className="mb-2 flex h-10 w-10 items-center justify-center rounded-xl bg-bg-subtle text-text-dim">
              <ArrowDownUp size={16} />
            </div>
            <div className="text-xs text-text-dim">
              No transfers yet. Drag files between panes to begin.
            </div>
          </div>
        )}
        {sections.map((section) => (
          <section key={section.label} aria-label={`${section.label} transfers`}>
            {sections.length > 1 && (
              <h3 className="sticky top-0 z-sticky border-b border-border-subtle bg-bg-panel px-3 py-1 text-[10px] font-semibold text-text-dim">
                {section.label}
              </h3>
            )}
            {section.rows.map((t) => (
              <Row
                key={t.id}
                t={t}
                queue={queue}
                refused={actionErrors[t.id]}
                onCancel={() => cancel(t.id)}
                onPause={() => pause(t.id)}
                onResume={() => resume(t.id)}
                onRetry={() => retry(t.id)}
                onMove={(dir) => move(t.id, dir)}
                onDismiss={() => dismiss(t.id)}
              />
            ))}
          </section>
        ))}
      </div>
    </div>
    </ResizablePanel>
  );
}

const IN_FLIGHT = new Set<Transfer["status"]>(["transferring", "queued", "paused"]);

/** Running first, then the line in the order it will run, then what is held
 *  back outside it, then finished work with the newest on top. */
function sectionRows(rows: Transfer[], queue: string[]): { label: string; rows: Transfer[] }[] {
  const place = new Map(queue.map((id, i) => [id, i]));
  const newest = (a: Transfer, b: Transfer) => b.startedAt - a.startedAt;
  const waiting = (t: Transfer) => t.status === "queued" || (t.status === "paused" && place.has(t.id));
  return [
    { label: "Active", rows: rows.filter((t) => t.status === "transferring").sort(newest) },
    {
      label: "Waiting",
      rows: rows.filter(waiting).sort((a, b) => (place.get(a.id) ?? Infinity) - (place.get(b.id) ?? Infinity) || a.startedAt - b.startedAt),
    },
    { label: "Paused", rows: rows.filter((t) => t.status === "paused" && !waiting(t)).sort(newest) },
    { label: "Finished", rows: rows.filter((t) => !IN_FLIGHT.has(t.status)).sort(newest) },
  ].filter((s) => s.rows.length);
}

/** Global bandwidth cap (KiB/s, 0 = unlimited). Commits on blur or Enter. */
function ThrottleInput({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (kbps: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));

  // Follow external changes (settings sync / other windows) while not editing.
  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commit = () => {
    const n = Math.max(0, parseInt(draft) || 0);
    setDraft(String(n));
    if (n !== value) onCommit(n);
  };

  return (
    <span className="flex items-center gap-1" title="Bandwidth limit (KiB/s, 0 = unlimited)">
      <input
        type="number"
        min={0}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        className="w-14 rounded border border-border bg-bg-panel px-1.5 py-0.5 text-[11px] text-text outline-none focus:border-accent"
      />
      <span className="text-[10px] text-text-dim">KiB/s</span>
    </span>
  );
}

const CHECKED = {
  checksum: "Checksum matched on the server.",
  size: "Size confirmed on the server. A matching size doesn't prove the contents match.",
  sent: "Sent. The server gave no size to compare.",
} as const;

const textButton = "rounded border border-border px-1.5 py-0.5 text-[11px] text-text hover:bg-bg-hover disabled:opacity-50";

function Row({
  t,
  queue,
  refused,
  onCancel,
  onPause,
  onResume,
  onRetry,
  onMove,
  onDismiss,
}: {
  t: Transfer;
  queue: string[];
  /** Why the last action on this row didn't happen. */
  refused?: string;
  onCancel: () => void;
  onPause: () => void;
  onResume: () => void;
  onRetry: () => void;
  onMove: (dir: "up" | "down") => void;
  onDismiss: () => void;
}) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === t.profileId));
  const open = useConnections((s) => s.sessions.some((x) => x.profileId === t.profileId));
  const [connecting, setConnecting] = useState(false);
  // Reopen the row's own connection in the background. connect() reports its
  // own failure, so there is nothing to add here.
  const connect = async () => {
    if (!profile) return false;
    setConnecting(true);
    try {
      await useConnections.getState().connect(profile.id, { focus: false });
      return true;
    } catch {
      return false;
    } finally {
      setConnecting(false);
    }
  };
  const stopped = t.status === "error" || t.status === "canceled";
  const streamed = handedOver(t);
  const sync = useSync((s) => profile ? syncOf(t, s.pairs) : null);
  const replan = async () => {
    if (!sync || !profile) return;
    if (sync.kind === "pair") return void useSync.getState().syncNow(sync.pairId, sync.workerId);
    try {
      await useConnections.getState().connect(profile.id);
      useSync.getState().setReplanning({ ...sync, profileId: profile.id });
    } catch {
      /* connect() said why */
    }
  };
  // What happens next, in words, for rows a button alone doesn't explain.
  const next = t.restored
    ? !profile
      ? "Unfinished from your last session. Its saved connection is gone, so it can't resume. Cancel it and start again."
      : `Unfinished from your last session on ${profile.name}. ${open ? "Ready to resume." : "Connect to resume it."}${
          t.size > 0 && t.transferred === 0 ? " It starts from the beginning." : ""}`
    : stopped && t.recovery === "replan" && !sync
      ? "Sync these folders again to check for conflicts first."
      : stopped && t.recovery === "startAgain"
        ? "This one can't be retried here. Start it again from the file list."
        : null;
  const Icon = t.kind === "download" ? ArrowDownToLine : ArrowUpFromLine;
  const pct = t.size > 0 ? Math.min(100, (t.transferred / t.size) * 100) : 0;
  // Mid-auto-retry: the error text reads "retrying in Ns (attempt N/3)".
  const retrying = t.retryAttempt !== undefined && !!t.error;
  const queuePos = queue.indexOf(t.id);

  const stalled = t.status === "transferring" && !!t.stalled;
  const statusLabel =
    stalled
      ? "not responding"
      : t.status === "transferring"
      ? `${pct.toFixed(0)}%`
      : t.status === "done"
        ? "done"
        : t.status === "error"
          ? streamed ? "sent one by one" : "error"
          : t.status === "canceled"
            ? "canceled"
            : t.status === "paused"
              ? "Paused"
              : t.status === "queued" && queuePos >= 0
                ? `#${queuePos + 1} in queue`
                : t.status;

  return (
    <div className="flex items-center gap-3 border-b border-border-subtle px-3 py-2 text-sm">
      <Icon
        size={14}
        className={cn(
          t.kind === "download" ? "text-info" : "text-success"
        )}
      />
      <div className="min-w-0 flex-1">
        <div className="truncate font-mono text-xs">{t.source}</div>
        <div className="flex gap-2 text-[11px] text-text-dim">
          <span className="truncate">→ {t.destination}</span>
          {profile && <span data-transfer-profile="" className="max-w-[12rem] shrink-0 truncate text-text-muted" title={profile.name}>{profile.name}</span>}
        </div>
        {t.delta && <DeltaBadge delta={t.delta} />}
        {t.notice && (
          <div className="mt-0.5 text-[11px] text-warning">{t.notice}</div>
        )}
        {t.status === "done" && t.kind === "upload" && t.verified && (
          <div className="mt-0.5 text-[11px] text-text-dim">{CHECKED[t.verified]}</div>
        )}
        {next && <div data-transfer-next="" className="mt-0.5 text-[11px] text-text-muted">{next}</div>}
        {t.status === "transferring" && (
          <div className="mt-1 h-1 w-full overflow-hidden rounded bg-bg-subtle">
            <div
              className="h-full bg-accent transition-[width] duration-150"
              style={{ width: `${pct}%` }}
            />
          </div>
        )}
        {t.error && (
          <div
            className={cn(
              "mt-1 text-[11px]",
              retrying || streamed ? "text-warning" : "text-danger"
            )}
          >
            {t.error}
          </div>
        )}
        {refused && (
          <div role="alert" data-transfer-refused="" className="mt-1 text-[11px] text-danger">{refused}</div>
        )}
      </div>
      <div className="w-28 shrink-0 text-right text-[11px] tabular-nums text-text-muted">
        <div title={exactBytes(t.transferred)}>{fmtSize(t.transferred)}</div>
        {t.status === "transferring" && !stalled && t.bytesPerSec !== undefined && (
          <div
            className="text-text-dim"
            title={
              t.segments && t.segments > 1
                ? `${t.segments} parallel connections`
                : undefined
            }
          >
            {fmtRate(t.bytesPerSec)}
            {t.etaSecs !== undefined && ` · ${fmtEta(t.etaSecs)}`}
          </div>
        )}
        <div className={stalled ? "text-warning" : "text-text-dim"}>
          {statusLabel}
          {/* From the stored start time, so closing and reopening the panel
              keeps counting instead of starting over. */}
          {t.status === "transferring" && t.startedAt > 0 && (
            <>
              {" · "}
              <Elapsed since={t.startedAt} />
            </>
          )}
        </div>
      </div>
      {t.status === "queued" && queuePos >= 0 && (
        <>
          <button
            onClick={() => onMove("up")}
            disabled={queuePos === 0}
            className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text disabled:opacity-30 disabled:hover:bg-transparent"
            title="Move up"
          >
            <ChevronUp size={12} />
          </button>
          <button
            onClick={() => onMove("down")}
            disabled={queuePos === queue.length - 1}
            className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text disabled:opacity-30 disabled:hover:bg-transparent"
            title="Move down"
          >
            <ChevronDown size={12} />
          </button>
        </>
      )}
      {(t.status === "transferring" || t.status === "queued") && (
        <button
          onClick={onPause}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text"
          title="Pause"
        >
          <Pause size={12} />
        </button>
      )}
      {t.status === "paused" && t.restored && profile && !open && (
        <button onClick={() => void connect()} disabled={connecting} className={textButton}>
          {connecting ? "Connecting…" : "Connect"}
        </button>
      )}
      {t.status === "paused" && (!t.restored || open) && (
        <button
          onClick={onResume}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text"
          title="Resume"
        >
          <Play size={12} />
        </button>
      )}
      {sync && <button onClick={() => void replan()} className={textButton}>Re-plan sync</button>}
      {stopped && (t.recovery ?? "retry") === "retry" && (profile && !open ? (
        <button
          onClick={() => void connect().then((ok) => { if (ok) onRetry(); })}
          disabled={connecting}
          title={`Connect to ${profile.name}, then retry`}
          className={textButton}
        >
          {connecting ? "Connecting…" : "Reconnect"}
        </button>
      ) : (
        <button
          onClick={onRetry}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text"
          title="Retry"
        >
          <RotateCcw size={12} />
        </button>
      ))}
      {stopped && t.recovery !== "perFile" && (
        <button
          onClick={onDismiss}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text"
          title="Dismiss"
          aria-label={`Dismiss ${t.source}`}
        >
          <X size={12} />
        </button>
      )}
      {(t.status === "transferring" ||
        t.status === "queued" ||
        t.status === "paused") && (
        <button
          onClick={onCancel}
          className="rounded p-1 text-text-muted hover:bg-bg-hover hover:text-text"
          title="Cancel"
        >
          <X size={12} />
        </button>
      )}
    </div>
  );
}

/** Compact delta-sync indicator (Plan 23 Phase 4): how much actually crossed
 *  the wire vs. how much was reused from the basis. Shown for in-flight and
 *  done transfers alike (the stats are set before finalize). */
function DeltaBadge({ delta }: { delta: { sent: number; reused: number } }) {
  const total = delta.sent + delta.reused;
  const savedPct = total > 0 ? (delta.reused / total) * 100 : 0;
  return (
    <div className="mt-0.5">
      <span
        className="rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success"
        title={`Delta sync: ${fmtSize(delta.reused)} reused from the previous version`}
      >
        Δ {fmtSize(delta.sent)} of {fmtSize(total)} sent · {savedPct.toFixed(1)}% saved
      </span>
    </div>
  );
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
