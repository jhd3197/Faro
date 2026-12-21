import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowRightLeft,
  ArrowRight,
  ArrowLeft,
  RefreshCw,
  Trash2,
  Loader2,
  AlertTriangle,
  Plus,
  Pencil,
  Maximize2,
  Folder,
  History,
  Search,
} from "lucide-react";
import { ipc } from "@/lib/ipc";
import { useConnections } from "@/stores/connectionsStore";
import { useTransfers } from "@/stores/transfersStore";
import { useSync } from "@/stores/syncStore";
import { toast } from "@/stores/toastStore";
import { messageOf } from "@/lib/errors";
import { useDialog } from "@/hooks/useDialog";
import type {
  SyncDirection,
  SyncPlan,
  SyncReason,
  SyncStrategy,
} from "@/lib/types";
import { SyncRecovery } from "./SyncRecovery";
import { useReadOnly } from "@/hooks/useReadOnly";
import { cn } from "@/lib/cn";
import { SelectAll } from "@/components/ui/SelectAll";
import { ShowMore } from "@/components/ui/ShowMore";

interface Props {
  localPath: string;
  remotePath: string;
  /** Start with the choices of an earlier run (planning it again). */
  initial?: { direction: SyncDirection; strategy: SyncStrategy };
  onClose: () => void;
}

/** Opens a sync that stopped for planning again, whichever folders the panes show. */
export function ReplanDialogHost() {
  const sync = useSync((s) => s.replanning);
  const connected = useConnections((s) => !!s.activeSessionId && s.activeProfileId === sync?.profileId);
  if (!sync || !connected) return null;
  return <SyncDialog key={`${sync.profileId}:${sync.localPath}:${sync.remotePath}`} localPath={sync.localPath}
    remotePath={sync.remotePath} initial={sync} onClose={() => useSync.getState().setReplanning(null)} />;
}

/// Pick direction + strategy → compute plan → preview → execute. Execution
/// reuses the existing TransferManager so progress lands in the same queue
/// the user already knows.
export function SyncDialog({ localPath, remotePath, initial, onClose }: Props) {
  const sessionId = useConnections((s) => s.activeSessionId);
  const activeProfile = useConnections((s) =>
    s.profiles.find((p) => p.id === s.activeProfileId)
  );
  const autoOpenPanel = useTransfers((s) => s.autoOpenPanel);
  const running = useSync((s) => sessionId ? s.runningPlans[sessionId] : undefined);
  const executing = !!running;

  const [direction, setDirection] = useState<SyncDirection>(initial?.direction ?? "localToRemote");
  const [strategy, setStrategy] = useState<SyncStrategy>(initial?.strategy ?? "additive");
  // A new sync can default to downloading. Never reverse a stopped upload
  // when a connection has become read-only since it ran.
  const readOnly = useReadOnly(sessionId);
  useEffect(() => { if (readOnly && !initial) setDirection("remoteToLocal"); }, [readOnly, initial]);
  const blockedUpload = readOnly && direction === "localToRemote";
  const [plan, setPlan] = useState<SyncPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showRecovery, setShowRecovery] = useState(false);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const generation = useRef(0);
  useEffect(() => {
    generation.current += 1;
    setPlan(null);
    setSkipped(new Set());
    setError(null);
    setPlanning(false);
  }, [direction, strategy, sessionId, localPath, remotePath]);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const close = () => {
    if (executing) autoOpenPanel();
    onClose();
  };
  useDialog(panelRef, { onClose: close });

  // The remote pane can be browsing into a path that doesn't make sense as
  // a sync root (e.g. an object-store flat prefix). We don't gate on that
  // here — the planner returns an empty list and the user sees the result.

  const computePlan = async () => {
    if (!sessionId || blockedUpload) return;
    const request = ++generation.current;
    setPlanning(true);
    setSkipped(new Set());
    setError(null);
    setPlan(null);
    try {
      const result = await ipc.syncPlan(
        sessionId,
        localPath,
        remotePath,
        direction,
        strategy
      );
      if (request === generation.current) setPlan(result);
    } catch (e) {
      if (request === generation.current) setError(String(e));
    } finally {
      if (request === generation.current) setPlanning(false);
    }
  };

  const execute = async () => {
    if (!sessionId || !plan || executing || blockedUpload) return;
    const request = ++generation.current;
    const label = `${activeProfile?.name ?? "Server"} · ${localPath} ${direction === "localToRemote" ? "→" : "←"} ${remotePath}`;
    const stillOpen = () => !!panelRef.current && generation.current === request;
    setError(null);
    autoOpenPanel();
    try {
      const copies = plan.copies.filter(c => !skipped.has(c.relative));
      await useSync.getState().executePlan(sessionId, label, {
        ...plan, copies, totalBytes: copies.reduce((sum, c) => sum + c.size, 0),
      });
      // An additive plan returns as soon as its copies are queued. Only a
      // plan with recovery moves waits for the copies to finish.
      if (plan.deletes.length) toast.success("Sync recovery moves finished", activeProfile?.name);
      if (stillOpen()) onClose();
    } catch (e) {
      if (stillOpen()) {
        setPlan(null);
        setError(messageOf(e));
      } else {
        toast.error("Directory sync failed", messageOf(e));
      }
    }
  };

  const totalOps =
    (plan?.copies.filter(c => !skipped.has(c.relative)).length ?? 0) + (plan?.deletes.length ?? 0) + (plan?.directories?.length ?? 0);

  return (
    <div className="fixed inset-0 z-modal flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="anim-modal flex max-h-[88vh] w-[40rem] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-border bg-bg-panel shadow-elev-3"
      >
        <div className="flex items-center gap-2 border-b border-border bg-bg-subtle px-4 py-3">
          <ArrowRightLeft size={14} className="text-accent" />
          <span id={titleId} className="text-sm font-semibold">Sync directory</span>
          {activeProfile && (
            <span className="text-[11px] text-text-dim">
              · {activeProfile.name}
            </span>
          )}
          <div className="flex-1" />
          {!executing && <button
            onClick={close}
            className="rounded-md px-2 py-0.5 text-[11px] text-text-muted hover:bg-bg-hover hover:text-text"
          >
            Close
          </button>}
        </div>

        {running ? (
          <div role="status" className="space-y-2 px-4 py-3 text-xs">
            <p className="break-all font-medium">{running}</p>
            <p className="text-text-muted">
              Sync is running. If you close this dialog, copies and any moves to recovery
              will continue. Follow the sync in Transfers.
            </p>
          </div>
        ) : (
          <div className="space-y-3 px-4 py-3">
            <PathBar localPath={localPath} remotePath={remotePath} direction={direction} />

            <div className="grid grid-cols-2 gap-2">
              <div>
                <div className="mb-1 text-[10px] uppercase tracking-wider text-text-muted">
                  Direction
                </div>
                <div className="grid grid-cols-2 gap-1 rounded-md border border-border bg-bg-subtle p-1">
                  <DirectionButton
                    active={direction === "localToRemote"}
                    disabled={readOnly}
                    title={readOnly ? "This connection is read-only" : undefined}
                    onClick={() => setDirection("localToRemote")}
                    icon={<ArrowRight size={12} />}
                    label="Local → Remote"
                  />
                  <DirectionButton
                    active={direction === "remoteToLocal"}
                    onClick={() => setDirection("remoteToLocal")}
                    icon={<ArrowLeft size={12} />}
                    label="Remote → Local"
                  />
                </div>
              </div>
              <div>
                <div className="mb-1 text-[10px] uppercase tracking-wider text-text-muted">
                  Strategy
                </div>
                <div className="grid grid-cols-2 gap-1 rounded-md border border-border bg-bg-subtle p-1">
                  <DirectionButton
                    active={strategy === "additive"}
                    onClick={() => setStrategy("additive")}
                    icon={<Plus size={12} />}
                    label="Additive"
                    hint="copy only"
                  />
                  <DirectionButton
                    active={strategy === "mirror"}
                    onClick={() => setStrategy("mirror")}
                    icon={<Trash2 size={12} />}
                    label="Mirror"
                    hint="moves to recovery"
                    danger
                  />
                </div>
              </div>
            </div>

            {blockedUpload && (
              <p role="alert" className="text-xs text-warning">This connection is read-only. The original upload cannot be retried.</p>
            )}
            {strategy === "mirror" && (
              <div className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft/60 px-2.5 py-2 text-[11.5px] text-text-muted">
                <AlertTriangle size={12} className="mt-0.5 shrink-0 text-danger" />
                Mirror moves destination-only files into .faro-sync-recovery.
                Replaced files are kept there too, until you remove them yourself.
              </div>
            )}

            <p className="text-[11px] text-text-muted">
              Existing versions are saved before replacement. Skip a copy to keep the destination version.
            </p>
            <div className="flex justify-between">
              <button onClick={() => setShowRecovery(!showRecovery)} className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-[12px] hover:bg-bg-hover">
                <History size={12} /> {showRecovery ? "Back to preview" : "Recover files"}
              </button>
              <button
                onClick={computePlan}
                disabled={!sessionId || planning || showRecovery || blockedUpload}
                className="flex items-center gap-1.5 rounded-md border border-border bg-bg-subtle px-2.5 py-1.5 text-[12px] hover:bg-bg-hover disabled:opacity-40"
              >
                {planning ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <RefreshCw size={12} />
                )}
                {plan ? "Re-plan" : "Plan"}
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="mx-4 mb-3 flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-2.5 py-2 text-[11.5px]">
            <AlertTriangle size={12} className="mt-0.5 shrink-0 text-danger" />
            <ShowMore lines={3} className="min-w-0">{error}</ShowMore>
          </div>
        )}

        {showRecovery && sessionId ? (
          <SyncRecovery key={`${sessionId}:${direction}:${localPath}:${remotePath}`} sessionId={sessionId}
            root={direction === "remoteToLocal" ? localPath : remotePath} local={direction === "remoteToLocal"}
            onRestored={() => { setPlan(null); setSkipped(new Set()); }} />
        ) : plan && (
          <PlanSummary plan={plan} skipped={skipped} disabled={executing} onSetSkipped={setSkipped} onToggle={(relative) => setSkipped(before => {
            const next = new Set(before);
            if (next.has(relative)) next.delete(relative); else next.add(relative);
            return next;
          })} />
        )}

        <div className="mt-auto flex items-center justify-between gap-2 border-t border-border bg-bg-subtle px-4 py-3 text-[11px] text-text-dim">
          <span>
            {plan
              ? planTotals(plan, skipped)
              : executing ? "Sync in progress" : "Nothing planned yet."}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={close}
              className="rounded-md border border-border bg-bg-panel px-3 py-1.5 text-xs hover:bg-bg-hover"
            >
              {executing ? "Run in background" : "Cancel"}
            </button>
            <button
              onClick={execute}
              disabled={!plan || totalOps === 0 || executing || planning || showRecovery || blockedUpload}
              className="btn-accent flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
            >
              {executing ? (
                <Loader2 size={11} className="animate-spin" />
              ) : (
                <ArrowRightLeft size={11} />
              )}
              {executing ? "Running" : `Execute${totalOps > 0 ? ` (${totalOps})` : ""}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function PathBar({
  localPath,
  remotePath,
  direction,
}: {
  localPath: string;
  remotePath: string;
  direction: SyncDirection;
}) {
  const Arrow = direction === "localToRemote" ? ArrowRight : ArrowLeft;
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-bg-subtle px-2.5 py-2">
      <PathCell label="Local" path={localPath} />
      <Arrow size={14} className="shrink-0 text-accent" />
      <PathCell label="Remote" path={remotePath} />
    </div>
  );
}

function PathCell({ label, path }: { label: string; path: string }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="text-[9px] uppercase tracking-wider text-text-dim">
        {label}
      </div>
      <div className="flex items-center gap-1 truncate font-mono text-[11.5px]">
        <Folder size={10} className="shrink-0 text-text-dim" />
        <span className="truncate">{path}</span>
      </div>
    </div>
  );
}

function DirectionButton({
  active,
  onClick,
  icon,
  label,
  hint,
  danger,
  disabled,
  title,
}: {
  active: boolean;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  hint?: string;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        "flex flex-col items-start rounded-sm px-2 py-1.5 text-left transition-colors disabled:opacity-40",
        active
          ? danger
            ? "bg-danger-soft text-text ring-1 ring-inset ring-danger/40"
            : "bg-accent-soft text-text ring-1 ring-inset ring-accent/40"
          : "text-text-muted hover:bg-bg-hover hover:text-text"
      )}
    >
      <span className="flex items-center gap-1 text-[11px] font-semibold">
        <span
          className={
            active ? (danger ? "text-danger" : "text-accent") : ""
          }
        >
          {icon}
        </span>
        {label}
      </span>
      {hint && <span className="text-[10px] text-text-dim">{hint}</span>}
    </button>
  );
}

/** Rows a plan section shows at a time. */
const PLAN_PAGE = 200;

/** A path below the sync root, as the copies list shows it. */
function belowRoot(path: string, root: string) {
  const norm = (p: string) => p.replace(/\\/g, "/");
  const base = norm(root).replace(/\/+$/, "");
  return norm(path).startsWith(`${base}/`) ? norm(path).slice(base.length + 1) : path;
}

/** A section of a plan: the first page, with the rest one click away. */
function PagedRows<T>({ items, noun, children }: { items: T[]; noun: string; children: (item: T) => React.ReactNode }) {
  const [shown, setShown] = useState(PLAN_PAGE);
  const left = items.length - shown;
  return (
    <>
      {items.slice(0, shown).map(children)}
      {left > 0 && (
        <Row>
          <Maximize2 size={10} className="text-text-dim" />
          <button onClick={() => setShown((n) => n + PLAN_PAGE)} className="text-accent hover:underline">
            Show more {noun} ({left} remaining)
          </button>
        </Row>
      )}
    </>
  );
}

function PlanSummary({ plan, skipped, onToggle, onSetSkipped, disabled }: {
  plan: SyncPlan; skipped: Set<string>; onToggle: (relative: string) => void;
  onSetSkipped: (next: Set<string>) => void; disabled: boolean;
}) {
  const [query, setQuery] = useState("");
  const root = plan.direction === "localToRemote" ? plan.remoteRoot : plan.localRoot;
  const all = useMemo(() => ({
    directories: (plan.directories ?? []).map((path) => ({ path, relative: belowRoot(path, root) })),
    copies: plan.copies,
    deletes: plan.deletes,
  }), [plan, root]);
  const q = query.trim().toLowerCase();
  const shown = useMemo(() => {
    const match = <T extends { relative: string }>(items: T[]) =>
      q ? items.filter((i) => i.relative.toLowerCase().includes(q)) : items;
    return { directories: match(all.directories), copies: match(all.copies), deletes: match(all.deletes) };
  }, [all, q]);
  const total = all.directories.length + all.copies.length + all.deletes.length;
  const matches = shown.directories.length + shown.copies.length + shown.deletes.length;
  const count = (n: number, of: number) => (q ? `${n} of ${of}` : String(of));

  if (total === 0) {
    return (
      <div className="mx-4 mb-3 flex-1 overflow-hidden rounded-md border border-border bg-bg-subtle px-4 py-10 text-center text-[12px] text-text-dim">
        Everything is already in sync.
      </div>
    );
  }
  return (
    <div data-sync-plan="" className="mx-4 mb-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-border bg-bg-subtle">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
        <Search size={11} className="shrink-0 text-text-dim" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Find a path in this plan"
          aria-label="Find a path in this plan"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent text-[11.5px] outline-none placeholder:text-text-dim"
        />
        {q && <span role="status" className="shrink-0 text-[11px] text-text-dim">{matches} of {total}</span>}
      </div>
      <div className="max-h-[36vh] overflow-y-auto">
        {matches === 0 && (
          <div className="px-4 py-8 text-center text-[12px] text-text-dim">No path in this plan matches “{query.trim()}”.</div>
        )}
        {shown.directories.length > 0 && (
          <PlanSection title={`Create folders (${count(shown.directories.length, all.directories.length)})`} icon={<ArrowRightLeft size={11} />}>
            <PagedRows key={q} items={shown.directories} noun="folders">
              {(d) => <Row key={d.path}><span className="min-w-0 flex-1 truncate font-mono" title={d.path}>{d.relative}</span></Row>}
            </PagedRows>
          </PlanSection>
        )}
        {shown.copies.length > 0 && (
          <PlanSection
            title={`Copy (${count(shown.copies.length, all.copies.length)})`}
            icon={<ArrowRightLeft size={11} className="text-accent" />}
          >
            {shown.copies.length > 1 && (() => {
              // One box for every copy listed: mixed when some are skipped.
              // Copies hidden by the search keep their own choice.
              const listed = shown.copies.map((c) => c.relative);
              const chosen = new Set(all.copies.map((c) => c.relative).filter((r) => !skipped.has(r)));
              const ticked = listed.filter((r) => chosen.has(r)).length;
              const what = q ? "matching copies" : "copies";
              return (
                <Row>
                  <SelectAll
                    visible={listed}
                    selected={chosen}
                    disabled={disabled}
                    label={q ? "Copy all matches" : "Copy all"}
                    onChange={(next) => onSetSkipped(new Set(all.copies.map((c) => c.relative).filter((r) => !next.has(r))))}
                  />
                  <span className="text-text-dim">
                    {ticked === listed.length ? `All ${what}` : `${ticked} of ${listed.length} ${what}`}
                  </span>
                </Row>
              );
            })()}
            <PagedRows key={q} items={shown.copies} noun="copies">
              {(c) => (
                <Row key={c.relative}>
                  <input type="checkbox" checked={!skipped.has(c.relative)} disabled={disabled}
                    onChange={() => onToggle(c.relative)} aria-label={`Copy ${c.relative}`} />
                  <ReasonBadge reason={c.reason} />
                  <span className="min-w-0 flex-1 truncate font-mono" title={c.relative}>{c.relative}</span>
                  <span className="shrink-0 text-text-dim">{fmtBytes(c.size)}</span>
                </Row>
              )}
            </PagedRows>
          </PlanSection>
        )}
        {shown.deletes.length > 0 && (
          <PlanSection
            title={`Move to recovery (${count(shown.deletes.length, all.deletes.length)})`}
            icon={<Trash2 size={11} className="text-danger" />}
          >
            <PagedRows key={q} items={shown.deletes} noun="moves">
              {(d) => (
                <Row key={d.relative} dangerTone>
                  <Pencil size={10} className="text-danger" />
                  <span className="min-w-0 flex-1 truncate font-mono" title={d.relative}>{d.relative}</span>
                  <span className="shrink-0 text-text-dim">{fmtBytes(d.size)}</span>
                </Row>
              )}
            </PagedRows>
          </PlanSection>
        )}
      </div>
    </div>
  );
}

/** What running the plan will do, in one line. */
function planTotals(plan: SyncPlan, skipped: Set<string>): string {
  const copies = plan.copies.filter((c) => !skipped.has(c.relative));
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return [
    !!plan.directories?.length && n(plan.directories.length, "new folder", "new folders"),
    `${n(copies.length, "copy", "copies")} (${fmtBytes(copies.reduce((sum, c) => sum + c.size, 0))})`,
    `${plan.deletes.length} to recovery`,
  ].filter(Boolean).join(" · ");
}

function PlanSection({
  title,
  icon,
  children,
}: {
  title: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <>
      <div className="sticky top-0 z-sticky flex items-center gap-1.5 border-b border-border bg-bg-panel px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-text-muted">
        {icon}
        {title}
      </div>
      {children}
    </>
  );
}

function Row({
  children,
  dangerTone,
}: {
  children: React.ReactNode;
  dangerTone?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 border-b border-border-subtle px-3 py-1 text-[11.5px]",
        dangerTone && "bg-danger-soft/20"
      )}
    >
      {children}
    </div>
  );
}

function ReasonBadge({ reason }: { reason: SyncReason }) {
  const label =
    reason === "missing"
      ? "new"
      : reason === "newer"
        ? "newer"
        : reason === "edited"
          ? "edited"
          : "size";
  const tone =
    reason === "missing" ? "bg-success/15 text-success" : "bg-accent-soft text-accent";
  return (
    <span
      className={cn(
        "rounded px-1.5 py-0 text-[9px] font-semibold uppercase tracking-wider",
        tone
      )}
    >
      {label}
    </span>
  );
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024)
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
