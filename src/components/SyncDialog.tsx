import { useEffect, useId, useRef, useState } from "react";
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
import { cn } from "@/lib/cn";
import { SelectAll } from "@/components/ui/SelectAll";
import { ShowMore } from "@/components/ui/ShowMore";

interface Props {
  localPath: string;
  remotePath: string;
  onClose: () => void;
}

/// Pick direction + strategy → compute plan → preview → execute. Execution
/// reuses the existing TransferManager so progress lands in the same queue
/// the user already knows.
export function SyncDialog({ localPath, remotePath, onClose }: Props) {
  const sessionId = useConnections((s) => s.activeSessionId);
  const activeProfile = useConnections((s) =>
    s.profiles.find((p) => p.id === s.activeProfileId)
  );
  const setPanelOpen = useTransfers((s) => s.setPanelOpen);
  const running = useSync((s) => sessionId ? s.runningPlans[sessionId] : undefined);
  const executing = !!running;

  const [direction, setDirection] = useState<SyncDirection>("localToRemote");
  const [strategy, setStrategy] = useState<SyncStrategy>("additive");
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
    if (executing) setPanelOpen(true);
    onClose();
  };
  useDialog(panelRef, { onClose: close });

  // The remote pane can be browsing into a path that doesn't make sense as
  // a sync root (e.g. an object-store flat prefix). We don't gate on that
  // here — the planner returns an empty list and the user sees the result.

  const computePlan = async () => {
    if (!sessionId) return;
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
    if (!sessionId || !plan || executing) return;
    const request = ++generation.current;
    const label = `${activeProfile?.name ?? "Server"} · ${localPath} ${direction === "localToRemote" ? "→" : "←"} ${remotePath}`;
    const stillOpen = () => !!panelRef.current && generation.current === request;
    setError(null);
    setPanelOpen(true);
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
                disabled={!sessionId || planning || showRecovery}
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
              ? `${plan.copies.filter(c => !skipped.has(c.relative)).length} copies · ${plan.deletes.length} to recovery · ${fmtBytes(plan.copies.filter(c => !skipped.has(c.relative)).reduce((sum, c) => sum + c.size, 0))}`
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
              disabled={!plan || totalOps === 0 || executing || planning || showRecovery}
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
}: {
  active: boolean;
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
      className={cn(
        "flex flex-col items-start rounded-sm px-2 py-1.5 text-left transition-colors",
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

function PlanSummary({ plan, skipped, onToggle, onSetSkipped, disabled }: {
  plan: SyncPlan; skipped: Set<string>; onToggle: (relative: string) => void;
  onSetSkipped: (next: Set<string>) => void; disabled: boolean;
}) {
  const [visibleCopies, setVisibleCopies] = useState(200);
  const both = plan.copies.length > 0 && plan.deletes.length > 0;
  return (
    <div className="mx-4 mb-3 flex-1 overflow-hidden rounded-md border border-border bg-bg-subtle">
      {plan.copies.length === 0 && plan.deletes.length === 0 && !plan.directories?.length ? (
        <div className="px-4 py-10 text-center text-[12px] text-text-dim">
          Everything is already in sync.
        </div>
      ) : (
        <div className="max-h-[36vh] overflow-y-auto">
          {!!plan.directories?.length && (
            <PlanSection title={`Create folders (${plan.directories.length})`} icon={<ArrowRightLeft size={11} />}>
              {plan.directories.slice(0, 200).map((directory) => (
                <Row key={directory}><span className="min-w-0 flex-1 truncate font-mono">{directory}</span></Row>
              ))}
            </PlanSection>
          )}
          {plan.copies.length > 0 && (
            <PlanSection
              title={`Copy (${plan.copies.length})`}
              icon={<ArrowRightLeft size={11} className="text-accent" />}
            >
              {plan.copies.length > 1 && (() => {
                // One box for every copy: mixed when some are skipped.
                const all = plan.copies.map((c) => c.relative);
                const chosen = new Set(all.filter((r) => !skipped.has(r)));
                return (
                  <Row>
                    <SelectAll
                      visible={all}
                      selected={chosen}
                      disabled={disabled}
                      label="Copy all"
                      onChange={(next) => onSetSkipped(new Set(all.filter((r) => !next.has(r))))}
                    />
                    <span className="text-text-dim">
                      {chosen.size === all.length ? "All copies" : `${chosen.size} of ${all.length} copies`}
                    </span>
                  </Row>
                );
              })()}
              {plan.copies.slice(0, visibleCopies).map((c) => (
                <Row key={c.relative}>
                  <input type="checkbox" checked={!skipped.has(c.relative)} disabled={disabled}
                    onChange={() => onToggle(c.relative)} aria-label={`Copy ${c.relative}`} />
                  <ReasonBadge reason={c.reason} />
                  <span className="min-w-0 flex-1 truncate font-mono">
                    {c.relative}
                  </span>
                  <span className="shrink-0 text-text-dim">
                    {fmtBytes(c.size)}
                  </span>
                </Row>
              ))}
              {plan.copies.length > visibleCopies && (
                <Row>
                  <Maximize2 size={10} className="text-text-dim" />
                  <span className="text-text-dim">
                    <button disabled={disabled} onClick={() => setVisibleCopies(n => n + 200)} className="text-accent hover:underline">
                      Show more ({plan.copies.length - visibleCopies} remaining)
                    </button>
                  </span>
                </Row>
              )}
            </PlanSection>
          )}
          {both && <div className="h-px bg-border" />}
          {plan.deletes.length > 0 && (
            <PlanSection
              title={`Move to recovery (${plan.deletes.length})`}
              icon={<Trash2 size={11} className="text-danger" />}
            >
              {plan.deletes.slice(0, 200).map((d) => (
                <Row key={d.relative} dangerTone>
                  <Pencil size={10} className="text-danger" />
                  <span className="min-w-0 flex-1 truncate font-mono">
                    {d.relative}
                  </span>
                  <span className="shrink-0 text-text-dim">
                    {fmtBytes(d.size)}
                  </span>
                </Row>
              ))}
              {plan.deletes.length > 200 && (
                <Row>
                  <span className="text-text-dim">
                    …and {plan.deletes.length - 200} more
                  </span>
                </Row>
              )}
            </PlanSection>
          )}
        </div>
      )}
    </div>
  );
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
