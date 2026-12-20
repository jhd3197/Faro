// One way to count transfers. The queue header, Upload results and desktop
// alerts all read these, so they can't disagree about what arrived. Type-only
// imports, so scripts/transfer-summary.test.mjs can load this file on its own.
import type { Transfer } from "./types";

/** The parts of a row the counts depend on. */
export type CountedRow = Pick<Transfer, "status"> &
  Partial<Pick<Transfer, "files" | "kept" | "uncounted" | "recovery" | "replacedBy" | "verified">>;

export interface TransferTally {
  /** Files that arrived. */
  done: number;
  /** Folder streams that arrived where existing files were kept without a count. */
  folders: number;
  skipped: number;
  /** Transfers, not files: how much of a stopped folder arrived is unknown. */
  canceled: number;
  failed: number;
  /** Still running, waiting or paused. */
  pending: number;
}

/** A folder stream that failed and whose files now have rows of their own. */
export function handedOver(t: CountedRow): boolean {
  return t.status === "error" && t.recovery === "perFile" && !!t.replacedBy;
}

export function tallyTransfers(rows: Iterable<CountedRow | undefined>): TransferTally {
  const tally: TransferTally = { done: 0, folders: 0, skipped: 0, canceled: 0, failed: 0, pending: 0 };
  for (const t of rows) {
    if (!t) { tally.pending++; continue; }
    switch (t.status) {
      case "done":
        if (t.uncounted) tally.folders++;
        else tally.done += t.files ?? 1;
        tally.skipped += t.kept ?? 0;
        break;
      case "skipped": tally.skipped += t.files ?? 1; break;
      case "canceled": tally.canceled++; break;
      case "error":
        // The stream's files are about to get rows, or already have them.
        if (t.recovery === "perFile") { if (!t.replacedBy) tally.pending++; }
        else tally.failed++;
        break;
      default: tally.pending++;
    }
  }
  return tally;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "3 files transferred · 1 skipped · 1 failed". Empty when nothing finished. */
export function describeTally(t: TransferTally): string {
  const parts: string[] = [];
  if (t.done) parts.push(`${plural(t.done, "file")} transferred`);
  if (t.folders) parts.push(`${plural(t.folders, "folder")} transferred, existing files kept`);
  if (t.skipped) parts.push(`${t.skipped} skipped`);
  if (t.canceled) parts.push(`${t.canceled} canceled`);
  if (t.failed) parts.push(`${t.failed} failed`);
  return parts.join(" · ");
}

/** The headline for a finished batch. "Complete" only when everything arrived. */
export function tallyTitle(t: TransferTally): string {
  const arrived = t.done + t.folders > 0;
  if (t.failed) return arrived ? "Transfers finished with errors" : "Transfers failed";
  if (arrived) return t.skipped || t.canceled ? "Transfers finished" : "Transfers complete";
  if (t.canceled) return t.skipped ? "Nothing transferred" : "Transfers canceled";
  return "Transfers skipped";
}

/** Swap a failed folder stream for the rows that took over from it. */
export function expandTransferIds(ids: string[], byId: Record<string, CountedRow | undefined>): string[] {
  return ids.flatMap((id) => {
    const t = byId[id];
    return t && handedOver(t) ? t.replacedBy! : [id];
  });
}

/** Which checks the finished uploads passed, strongest first. */
export function describeChecks(rows: Iterable<CountedRow | undefined>): string {
  let checksum = 0, size = 0, sent = 0;
  for (const t of rows) {
    if (t?.status !== "done") continue;
    const n = t.files ?? 1;
    if (t.verified === "checksum") checksum += n;
    else if (t.verified === "size") size += n;
    else sent += n;
  }
  const parts: string[] = [];
  if (checksum) parts.push(`${plural(checksum, "checksum")} matched`);
  if (size) parts.push(`${plural(size, "file size")} confirmed`);
  if (sent) parts.push(`${plural(sent, "file")} sent, size not confirmed by the server`);
  return parts.join(" · ");
}
