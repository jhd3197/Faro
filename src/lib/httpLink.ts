import type { ConnectionProfile } from "./types";

/** The web address of a file on a plain HTTP connection, or null for any other
 *  kind. Built the way the backend requests it (`HttpSession::url_for`), but
 *  never with a name or password in it. */
export function httpFileLink(profile: Pick<ConnectionProfile, "protocol" | "endpoint"> | null | undefined, path: string): string | null {
  const raw = profile?.protocol === "http" ? profile.endpoint?.trim() : "";
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  url.username = "";
  url.password = "";
  const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
  // An address that names a file is a connection to that one file.
  if (!url.pathname.endsWith("/") && last.includes(".")) return url.href;
  const parts = path.split("/").filter((p) => p && p !== ".");
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${parts.map(encodeURIComponent).join("/")}`;
  return url.href;
}
