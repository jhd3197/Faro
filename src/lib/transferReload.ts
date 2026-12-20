import type { Transfer } from "./types";

type Row = Pick<Transfer, "id" | "kind" | "destination" | "status" | "profileId">;

const ENDED = new Set(["done", "error", "canceled", "skipped"]);
const clean = (path: string) => {
  const p = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return p === "." ? "" : p;
};
const absolute = (p: string) => p.startsWith("/") || /^[A-Za-z]:/.test(p);

/** Whether a transfer writes into `folder` or below it (a new subfolder shows
 *  up in the folder too). `profileId` is the connection the pane shows, or
 *  null for this computer. */
export function writesInto(t: Row, folder: string, profileId: string | null): boolean {
  if (profileId === null ? t.kind !== "download" : t.kind !== "upload") return false;
  if (profileId !== null && t.profileId && t.profileId !== profileId) return false;
  // Windows paths ignore case; a remote path is compared as it is.
  const fold = (p: string) => (profileId === null && /^[A-Za-z]:|^\/\//.test(p) ? p.toLowerCase() : p);
  const to = fold(clean(t.destination));
  const root = fold(clean(folder));
  // One relative to the login folder and one absolute can't be compared.
  if (folder !== "/" && absolute(root) !== absolute(to)) return true;
  return root === "" ? true : to.startsWith(`${root}/`);
}

/** While more transfers are on their way, a folder is listed again at most
 *  this often; once the last one ends it is listed right after. */
export const BATCH_MS = 2000;
export const SETTLE_MS = 250;

/** Watches the transfer list and calls `reload` when something that ended
 *  wrote into the folder being shown. Many files make few reloads. */
export function createTransferReload(
  reload: () => void,
  timers: { set: (fn: () => void, ms: number) => unknown; clear: (id: unknown) => void } = {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  }
) {
  let seen: Map<string, string> | null = null;
  let timer: unknown = null;
  let soon = false;
  const stop = () => {
    if (timer !== null) timers.clear(timer);
    timer = null;
    soon = false;
  };
  return {
    stop,
    update(rows: Row[], folder: string, profileId: string | null) {
      const before = seen;
      seen = new Map(rows.map((t) => [t.id, t.status]));
      // The first look only learns what is already there.
      if (!before) return;
      const landed = rows.some((t) => ENDED.has(t.status) && before.get(t.id) !== t.status && writesInto(t, folder, profileId));
      if (!landed && timer === null) return;
      const busy = rows.some((t) => (t.status === "transferring" || t.status === "queued") && writesInto(t, folder, profileId));
      if (timer !== null && (busy || soon)) return;
      stop();
      soon = !busy;
      timer = timers.set(() => {
        timer = null;
        soon = false;
        reload();
      }, busy ? BATCH_MS : SETTLE_MS);
    },
  };
}
