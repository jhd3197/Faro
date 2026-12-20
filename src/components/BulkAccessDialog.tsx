import { useMemo, useState } from "react";
import { useBridge } from "@/stores/bridgeStore";
import { useConnections } from "@/stores/connectionsStore";
import { accessSummary, ACCESS_COLUMNS } from "@/lib/agentAccess";
import { bulkCounts, bulkTitle, levelName, planBulk, runBulk, type BulkAction, type BulkChange, type BulkOutcome } from "@/lib/bulkAccess";
import { toast } from "@/stores/toastStore";
import { Dialog } from "./ui/Dialog";

/** Names every server a bulk access change touches before it runs, then says
 *  what happened to each. It stays open while anything has failed. */
export function BulkAccessDialog({
  action,
  profileIds,
  hidden,
  onClose,
}: {
  action: BulkAction;
  profileIds: string[];
  /** Selected servers the matrix isn't showing right now, with the reason. */
  hidden: Map<string, string>;
  /** `done`: every change went through. */
  onClose: (done: boolean) => void;
}) {
  // The preview is what was asked for, so it stays put while results come in.
  const [servers] = useState(() => {
    const profiles = useConnections.getState().profiles;
    return profileIds.map((id) => profiles.find((p) => p.id === id)).filter((p) => p !== undefined);
  });
  const [first] = useState(() => planBulk(servers, useBridge.getState().status, action));
  const [outcome, setOutcome] = useState<BulkOutcome | null>(null);
  const title = bulkTitle(action);
  const failed = useMemo(() => new Map(outcome?.failed.map((f) => [f.profileId, f.error])), [outcome]);
  const pending = outcome ? first.changes.filter((c) => failed.has(c.profileId)) : first.changes;

  const apply = async () => {
    const result = await runBulk(pending, useBridge.getState().applyProfileAccess);
    const changed = [...(outcome?.changed ?? []), ...result.changed];
    setOutcome({ changed, failed: result.failed });
    if (result.failed.length) return false;
    toast.success(title, `${bulkCounts(changed.length, first.skipped.length, 0)}.`);
  };

  const count = `${pending.length} server${pending.length === 1 ? "" : "s"}`;
  const tag = (id: string) =>
    hidden.has(id) && <span className="shrink-0 rounded border border-border px-1 text-[10px] text-text-dim">{hidden.get(id)}</span>;
  const was = (c: BulkChange) => action.kind === "revoke"
    ? accessSummary(c.from)
    : `${levelName(c.from[action.column])} → ${levelName(c.to[action.column])}`;

  return (
    <Dialog
      title={title}
      size="md"
      danger={action.kind === "revoke"}
      onClose={(reason) => onClose(reason === "confirm")}
      onConfirm={pending.length ? apply : undefined}
      confirmLabel={outcome ? `Try ${count} again` : action.kind === "revoke" ? `Revoke on ${count}` : `Change ${count}`}
      cancelLabel={pending.length && !outcome ? "Cancel" : "Close"}
      footerLeft={outcome ? (
        <span role="status" data-bulk-result="">{bulkCounts(outcome.changed.length, first.skipped.length, outcome.failed.length)}</span>
      ) : null}
      data-testid="bulk-access"
    >
      <div className="flex flex-col gap-3 text-[12px]">
        {first.changes.length > 0 && (
          <section aria-label="Servers that change">
            <h3 className="mb-1 font-medium text-text">
              {outcome ? "Asked for" : "Changes"} <span className="text-text-dim">{first.changes.length}</span>
            </h3>
            <ul className="divide-y divide-border-subtle rounded-md border border-border">
              {first.changes.map((c) => {
                const error = failed.get(c.profileId);
                return (
                  <li key={c.profileId} data-bulk-change={c.profileId} className="px-2.5 py-1.5">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 truncate text-text" title={c.name}>{c.name}</span>
                      {tag(c.profileId)}
                      <span className="flex-1" />
                      {outcome
                        ? <span className={error ? "text-danger" : "text-success"}>{error ? "Failed" : "Changed"}</span>
                        : <span className="shrink-0 text-text-dim">{was(c)}</span>}
                    </div>
                    {error && <p className="mt-0.5 text-danger [overflow-wrap:anywhere]">{error[0].toUpperCase() + error.slice(1).replace(/\.$/, "")}. Access is still {accessSummary(c.from)}.</p>}
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        {first.skipped.length > 0 && (
          <section aria-label="Servers that are skipped">
            <h3 className="mb-1 font-medium text-text">Skipped <span className="text-text-dim">{first.skipped.length}</span></h3>
            <ul className="divide-y divide-border-subtle rounded-md border border-border">
              {first.skipped.map((s) => (
                <li key={s.profileId} data-bulk-skip={s.profileId} className="flex items-center gap-2 px-2.5 py-1.5">
                  <span className="min-w-0 truncate" title={s.name}>{s.name}</span>
                  {tag(s.profileId)}
                  <span className="flex-1" />
                  <span className="shrink-0 text-text-dim">{s.why}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {action.kind === "set" && action.level === "auto" && ACCESS_COLUMNS.find((c) => c.key === action.column)?.risky && first.changes.length > 0 && !outcome && (
          <p className="text-warning">Auto runs these without asking you.</p>
        )}
      </div>
    </Dialog>
  );
}
