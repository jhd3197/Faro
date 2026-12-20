import { useEffect, useId, useRef, useState } from "react";
import { ArrowDownUp, FilePen, Power } from "lucide-react";
import { useDialog } from "@/hooks/useDialog";
import {
  addPendingSource, installCloseGuard, setCloseGate, type PendingWork,
} from "@/lib/closeGuard";
import { baseName } from "@/lib/format";
import { useTransfers } from "@/stores/transfersStore";
import { useEditor } from "@/stores/editorStore";
import { useSync } from "@/stores/syncStore";

/** Rows shown before collapsing the rest into "…N more". */
export const QUIT_LIST_LIMIT = 5;

function runningTransfers(): PendingWork[] {
  return Object.values(useTransfers.getState().byId)
    .filter((t) => t.status === "transferring" || t.status === "queued")
    .map((t) => ({
      kind: "transfer" as const,
      label: `${t.kind === "download" ? "Downloading" : "Uploading"} ${baseName(t.source)}`,
    }));
}

function openEdits(): PendingWork[] {
  return Object.values(useEditor.getState().edits).map((e) => ({
    kind: "edit" as const,
    label: `Editing ${baseName(e.remotePath)}`,
  }));
}

/**
 * Installs the main window's close handler and, when transfers are running or
 * remote edits are open, asks before quitting.
 */
export function QuitGate() {
  const [pending, setPending] = useState<PendingWork[] | null>(null);
  const answer = useRef<((quit: boolean) => void) | null>(null);

  useEffect(() => {
    const offSync = addPendingSource(() => Object.values(useSync.getState().runningPlans)
      .map((label) => ({ kind: "sync", label: `Syncing ${label}` })));
    const offTransfers = addPendingSource(runningTransfers);
    const offEdits = addPendingSource(openEdits);
    setCloseGate((items) => new Promise<boolean>((resolve) => {
      answer.current?.(false);
      answer.current = resolve;
      setPending(items);
    }));
    installCloseGuard();
    return () => {
      offSync();
      offTransfers();
      offEdits();
      setCloseGate(null);
    };
  }, []);

  const decide = (quit: boolean) => {
    const resolve = answer.current;
    answer.current = null;
    setPending(null);
    resolve?.(quit);
  };

  if (!pending) return null;
  return <QuitGateDialog pending={pending} onDecide={decide} />;
}

function QuitGateDialog({
  pending,
  onDecide,
}: {
  pending: PendingWork[];
  onDecide: (quit: boolean) => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [saving, setSaving] = useState(false);
  const draft = pending.find((p) => p.kind === "draft");
  useDialog(panelRef, { onClose: () => onDecide(false), initialFocus: cancelRef });

  const shown = (draft ? [draft, ...pending.filter((p) => p !== draft)] : pending).slice(0, QUIT_LIST_LIMIT);
  const more = pending.length - shown.length;
  const transfers = pending.filter((p) => p.kind === "transfer").length;
  const edits = pending.filter((p) => p.kind === "edit").length;
  const syncs = pending.filter((p) => p.kind === "sync").length;
  const what = [
    draft ? "Your editor has unsaved changes" : "",
    transfers ? `${transfers} transfer${transfers === 1 ? "" : "s"} still running` : "",
    syncs ? `${syncs} sync${syncs === 1 ? "" : "s"} in progress` : "",
    edits ? `${edits} file${edits === 1 ? "" : "s"} open for editing` : "",
  ].filter(Boolean).join(" and ");

  return (
    <div className="fixed inset-0 z-secure flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-quit-gate
        className="anim-modal w-[26rem] max-w-[92vw] overflow-hidden rounded-xl border border-border bg-bg-panel shadow-elev-3"
      >
        <div className="flex items-center gap-2.5 border-b border-border bg-bg-subtle px-4 py-3">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-danger-soft text-danger">
            <Power size={14} />
          </div>
          <div id={titleId} className="text-[13px] font-semibold">
            Quit Faro?
          </div>
        </div>
        <div className="px-4 py-4">
          <p className="mb-3 text-[12.5px] leading-relaxed text-text-muted">
            {what[0]?.toUpperCase()}{what.slice(1)}.
            {transfers + syncs > 0 && " Quitting interrupts work in progress."}
            {edits > 0 && " Changes in external editors may not be uploaded."}
          </p>
          <ul className="space-y-1" data-quit-list>
            {shown.map((p, i) => (
              <li key={i} className="flex min-w-0 items-center gap-2 text-[12.5px]">
                <span className="shrink-0 text-text-dim">
                  {p.kind === "transfer" ? <ArrowDownUp size={12} /> : <FilePen size={12} />}
                </span>
                <span className="truncate" title={p.label}>{p.label}</span>
              </li>
            ))}
            {more > 0 && (
              <li className="pl-5 text-[12px] text-text-dim" data-quit-more>
                …{more} more
              </li>
            )}
          </ul>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-bg-subtle px-4 py-3">
          <button
            ref={cancelRef}
            type="button"
            onClick={() => onDecide(false)}
            className="rounded-md border border-border bg-bg-panel px-3 py-1.5 text-xs font-medium hover:bg-bg-hover"
          >
            Cancel
          </button>
          <button
            type="button"
            data-quit-anyway
            disabled={saving}
            onClick={() => onDecide(true)}
            className="rounded-md bg-danger px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
          >
            {draft ? "Discard and quit" : "Quit anyway"}
          </button>
          {draft && (
            <button
              type="button"
              data-quit-save
              disabled={saving}
              onClick={async () => {
                setSaving(true);
                const ok = await draft.save().catch(() => false);
                // Cancel or Escape may have returned to the editor while
                // saving. Never resolve a newer quit request with this one.
                if (panelRef.current) onDecide(ok);
              }}
              className="btn-accent rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save and quit"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
