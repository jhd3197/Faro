import { lazy, Suspense, useState } from "react";
import { GitCompare, Loader2 } from "lucide-react";
import { ipc } from "@/lib/ipc";
import { messageOf } from "@/lib/errors";
import { fmtMtime, fmtSize } from "@/lib/format";
import { useSettings, themeIsDark } from "@/stores/settingsStore";
import { Dialog } from "./ui/Dialog";
import { Btn, InfoTip, Note } from "./settings/kit";
import type { PairView, SyncFileState, TwoWayConflict } from "@/lib/types";

// The editor's side-by-side view, loaded only when a comparison is opened.
const MergePane = lazy(() => import("./editor/TextEditor").then((m) => ({ default: m.MergePane })));

type Texts = { local: string | null; remote: string | null };

/** Where the version that isn't chosen is kept. */
function recoveryOf(root: string) {
  const sep = root.includes("\\") ? "\\" : "/";
  return `${root.replace(/[\\/]+$/, "")}${sep}.faro-sync-recovery`;
}

function describe(file: SyncFileState | null) {
  if (!file) return "Deleted";
  return `${file.modified ? fmtMtime(file.modified) : "Time unknown"} · ${fmtSize(file.size)}`;
}

/** The files a two-way pair can't decide on: both versions with their times,
 *  a comparison for text files, and where the other version goes. */
export function SyncConflicts({ pair, server, conflicts, disabled, onUse }: {
  pair: PairView;
  server: string;
  conflicts: TwoWayConflict[];
  disabled: boolean;
  onUse: (conflict: TwoWayConflict, local: boolean) => void;
}) {
  const [comparing, setComparing] = useState<TwoWayConflict | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [texts, setTexts] = useState<Texts | null>(null);
  const [problem, setProblem] = useState<{ relative: string; message: string } | null>(null);

  const compare = async (conflict: TwoWayConflict) => {
    setLoading(conflict.relative);
    setProblem(null);
    try {
      setTexts(await ipc.folderSyncCompare(pair.id, conflict.relative));
      setComparing(conflict);
    } catch (e) {
      setProblem({ relative: conflict.relative, message: messageOf(e) });
    } finally {
      setLoading(null);
    }
  };
  const close = () => {
    setComparing(null);
    setTexts(null);
  };

  return (
    <div data-sync-conflicts="" className="space-y-1.5">
      <div className="flex items-center gap-1.5 text-xs text-warning">
        {conflicts.length} conflict{conflicts.length === 1 ? "" : "s"}
        <InfoTip text="Both sides changed since the last sync. Choose a version for each file. Choices are rechecked before applying." />
      </div>
      <Note>
        The version you don’t choose is moved to <span className="break-all font-mono">{recoveryOf(pair.remoteRoot)}</span> on{" "}
        {server}, or <span className="break-all font-mono">{recoveryOf(pair.localRoot)}</span> on this computer.
      </Note>
      {conflicts.map((conflict) => {
        const { local, remote } = conflict.state;
        return (
          <div key={conflict.relative} data-sync-conflict={conflict.relative} className="rounded border border-border px-2 py-1.5">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-text" title={conflict.relative}>
                {conflict.relative}
              </span>
              {local && remote && (
                <Btn
                  size="sm"
                  icon={<GitCompare size={12} />}
                  busy={loading === conflict.relative}
                  disabled={loading !== null}
                  onClick={() => void compare(conflict)}
                >
                  Compare
                </Btn>
              )}
            </div>
            {([["This computer", local, true], [server, remote, false]] as const).map(([where, file, isLocal]) => (
              <div key={String(isLocal)} className="mt-1 flex min-h-7 items-center gap-2 text-xs">
                <span className="w-28 shrink-0 truncate text-text-muted" title={where}>{where}</span>
                <span className="min-w-0 flex-1 truncate tabular-nums">{describe(file)}</span>
                <Btn size="sm" disabled={disabled} onClick={() => onUse(conflict, isLocal)}>
                  {file ? `Use ${isLocal ? "local" : "remote"}` : `Use ${isLocal ? "local" : "remote"} deletion`}
                </Btn>
              </div>
            ))}
            {problem?.relative === conflict.relative && (
              <div role="alert" className="mt-1">
                <Note tone="warning">Can’t compare this file. {problem.message}</Note>
              </div>
            )}
          </div>
        );
      })}
      {comparing && texts && (
        <CompareDialog
          conflict={comparing}
          server={server}
          texts={texts}
          disabled={disabled}
          onClose={close}
          onUse={(local) => {
            close();
            onUse(comparing, local);
          }}
        />
      )}
    </div>
  );
}

function CompareDialog({ conflict, server, texts, disabled, onClose, onUse }: {
  conflict: TwoWayConflict;
  server: string;
  texts: Texts;
  disabled: boolean;
  onClose: () => void;
  onUse: (local: boolean) => void;
}) {
  const dark = themeIsDark(useSettings((s) => s.appTheme));
  const local = texts.local ?? "";
  const remote = texts.remote ?? "";
  return (
    <Dialog
      title={<span className="block truncate">Compare {conflict.relative}</span>}
      size="lg"
      onClose={onClose}
      className="w-[60rem]"
      bodyClassName="flex flex-col gap-2 overflow-hidden"
      data-testid="sync-compare"
      footer={
        <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
          <Btn variant="ghost" onClick={onClose}>Decide later</Btn>
          <Btn disabled={disabled} onClick={() => onUse(true)}>Use local</Btn>
          <Btn disabled={disabled} onClick={() => onUse(false)}>Use remote</Btn>
        </div>
      }
    >
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div><span className="text-text">This computer</span> · {describe(conflict.state.local)}</div>
        <div><span className="text-text">{server}</span> · {describe(conflict.state.remote)}</div>
      </div>
      {local === remote && <Note>Both versions have the same text.</Note>}
      <div className="relative h-[55vh] overflow-hidden rounded border border-border">
        <Suspense fallback={<div className="flex h-full items-center justify-center"><Loader2 size={16} className="animate-spin" /></div>}>
          <MergePane theirs={local} mine={remote} dark={dark} />
        </Suspense>
      </div>
    </Dialog>
  );
}
