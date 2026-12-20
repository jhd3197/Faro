// Trash for local files outside the file panes (Disk Usage, Find Duplicates),
// Plan 38: move to the Recycle Bin / Trash, record one undo step and confirm
// with an Undo button. The panes do the same through the file-ui adapter.
import { LOCAL_SESSION, recordOp, trashRecovery } from "@faro/file-ui";
import { ipc, type TrashOutcome } from "./ipc";
import { toast } from "@/stores/toastStore";

export const TRASH_NAME = /win/i.test(navigator.platform || navigator.userAgent) ? "the Recycle Bin" : "the Trash";

/** Move local `paths` to the trash. Resolves to each path's outcome; the
 *  caller decides what to show for the failures. */
export async function trashLocal(paths: string[], what: string): Promise<TrashOutcome[]> {
  const res = await ipc.trashPaths(LOCAL_SESSION, paths);
  const done = res.filter((r) => r.ok);
  if (done.length) {
    const items = done.map((d) => ({ path: d.path, restore: d.restore }));
    const id = recordOp(LOCAL_SESSION, { kind: "trash", items });
    const { instructions, undoLabel } = trashRecovery(items, TRASH_NAME);
    const moved = done.length === paths.length ? what : `${done.length} of ${paths.length} items`;
    toast.success(`Moved ${moved} to ${TRASH_NAME}`, instructions || undefined, id ? { label: undoLabel, fileUndo: id } : undefined);
  }
  return res;
}
