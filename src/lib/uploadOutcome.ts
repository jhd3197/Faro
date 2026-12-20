import { tallyTransfers, type CountedRow } from "./transferSummary";

/** A missing engine row is pending, never implicitly successful. */
export function uploadOutcome(report: {
  validation?: string; bytes?: number; preparing: boolean; files: number; directories: number;
  verifiedDirectories: number; errors: string[]; skipped: number; canceled: boolean;
}, rows: Array<(CountedRow & { transferred?: number }) | undefined>) {
  const tally = tallyTransfers(rows);
  const arrived = tally.done + tally.folders;
  const skipped = report.skipped + tally.skipped;
  const canceled = report.canceled || tally.canceled > 0;
  const failures = tally.failed + report.errors.length;
  const pending = report.preparing || report.validation === "checking" || tally.pending > 0;
  const complete = !pending && !canceled && !skipped && !failures &&
    (report.bytes === undefined || rows.reduce((total, row) => total + (row?.transferred ?? 0), 0) === report.bytes) &&
    (report.validation === undefined || report.validation === "done") && tally.done === report.files && report.verifiedDirectories === report.directories;
  const status = pending ? "Upload in progress"
    : complete ? "Upload complete"
    : canceled ? "Upload canceled"
    : arrived && !failures && skipped ? "Upload finished, some files skipped"
    : arrived && !failures && tally.folders ? "Upload finished, existing files kept"
    : arrived ? "Upload partially complete"
    : skipped && !failures ? "Upload skipped" : "Upload failed";
  return { tally, done: tally.done, failed: tally.failed, skipped, canceled, pending, complete, status };
}
