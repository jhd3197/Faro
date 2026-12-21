import { expandTransferIds, tallyTransfers, type CountedRow } from "./transferSummary";
import type { Transfer } from "./types";
import type { UploadReport } from "../stores/transfersStore";

/** Dismissed rows still contribute their last result, but cannot be retried.
 * An ID we have never seen must still wait for its first engine event. */
export function uploadResult(report: UploadReport, byId: Record<string, Transfer>) {
  const ids = expandTransferIds(report.transferIds, byId);
  const rows = ids.map(id => byId[id]);
  const results = report.dismissed ? ids.map(id => byId[id] ?? report.dismissed?.[id]) : rows;
  return { rows, ...uploadOutcome(report, results) };
}

/** A missing engine row is pending, never implicitly successful. */
export function uploadOutcome(report: {
  validation?: string; bytes?: number; preparing: boolean; files: number; directories: number;
  verifiedDirectories: number; errors: string[]; skipped: number; skippedFolders?: number; canceled: boolean;
}, rows: Array<(CountedRow & { transferred?: number }) | undefined>) {
  const tally = tallyTransfers(rows);
  const bytesSent = rows.reduce((total, row) => total + (row?.transferred ?? 0), 0);
  const arrived = tally.done + tally.folders;
  const skipped = report.skipped + tally.skipped;
  const canceled = report.canceled || tally.canceled > 0;
  const failures = tally.failed + report.errors.length;
  const pending = report.preparing || report.validation === "checking" || tally.pending > 0;
  const complete = !pending && !canceled && !skipped && !report.skippedFolders && !failures &&
    (report.bytes === undefined || bytesSent === report.bytes) &&
    (report.validation === undefined || report.validation === "done") && tally.done === report.files && report.verifiedDirectories === report.directories;
  const status = pending ? "Upload in progress"
    : complete ? "Upload complete"
    : canceled ? "Upload canceled"
    : arrived && !failures && skipped ? "Upload finished, some files skipped"
    : arrived && !failures && report.skippedFolders ? "Upload finished, some folders skipped"
    : arrived && !failures && tally.folders ? "Upload finished, existing files kept"
    : arrived ? "Upload partially complete"
    : (skipped || report.skippedFolders) && !failures ? "Upload skipped" : "Upload failed";
  return { tally, bytesSent, done: tally.done, failed: tally.failed, skipped, canceled, pending, complete, status };
}
