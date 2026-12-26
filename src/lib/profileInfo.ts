// How a saved connection is described in one line: its address, the route it
// takes, and what the server search looks at. Used by both server lists.
import { PROTOCOL_DEFAULT_PORT, PROTOCOL_LABEL, type ConnectionProfile } from "./types";
import type { SearchField } from "./serverSearch";

export function profileAddress(p: ConnectionProfile): string {
  if (p.protocol === "s3") return `s3://${p.bucket ?? "?"}`;
  if (p.protocol === "azure") return `az://${p.account ?? "?"}/${p.bucket ?? "?"}`;
  if (p.protocol === "gcs") return `gs://${p.bucket ?? "?"}`;
  if (p.protocol === "webdav" || p.protocol === "http") return p.endpoint ?? p.host;
  if (p.protocol === "dropbox") return p.account ? `Dropbox · ${p.account}` : "Dropbox";
  if (p.protocol === "onedrive") return p.account ? `OneDrive · ${p.account}` : "OneDrive";
  if (p.protocol === "gdrive") return p.account ? `Drive · ${p.account}` : "Google Drive";
  if (p.protocol === "box") return p.account ? `Box · ${p.account}` : "Box";
  if (p.protocol === "shopify") return p.host;
  if (p.protocol === "hubspot") return p.host;
  if (p.protocol === "dynamics") return p.host;
  if (p.protocol === "wordpress") {
    const site = (p.endpoint ?? p.host).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    return p.username ? `${p.username}@${site}` : site;
  }
  const port =
    p.port !== PROTOCOL_DEFAULT_PORT[p.protocol] ? `:${p.port}` : "";
  // A Faro Agent connection controls a machine, not a login — no username.
  if (p.protocol === "faro-agent") return `${p.host}${port}`;
  return `${p.username}@${p.host}${port}`;
}

/** How the connection reaches its server: "via <bastion>", "via SOCKS5 proxy
 *  host:port" or "via Cloudflare Access". Empty for a direct connection. */
export function profileRoute(p: ConnectionProfile, profiles: ConnectionProfile[]): string {
  if (p.protocol === "sftp" && p.jumpProfile) {
    const bastion = profiles.find((b) => b.id === p.jumpProfile);
    return `via ${bastion?.name ?? "a deleted jump host"}`;
  }
  if (p.jumpHost) return `via ${p.jumpHost}`;
  if (p.proxy) {
    return `via ${p.proxy.kind === "socks5" ? "SOCKS5" : "HTTP"} proxy ${p.proxy.host}:${p.proxy.port}`;
  }
  if (p.proxyCommand?.kind === "cloudflare") {
    // A service token is a standing credential; say so.
    const login = p.auth.kind === "cloudflarecert" ? " · Cloudflare certificate" : "";
    return `via Cloudflare Access${p.proxyCommand.serviceTokenId ? " · service token" : login}`;
  }
  if (p.proxyCommand?.kind === "command") return "via proxy command";
  return "";
}

/** "Password from 1Password" when a password manager supplies the login. */
export function vaultSource(p: ConnectionProfile): string {
  const provider = p.credentialRef?.provider;
  if (provider === "1password") return "Password from 1Password";
  if (provider === "bitwarden") return "Password from Bitwarden";
  return "";
}

/** What a search over saved servers looks at, the name first. */
export function searchFields(p: ConnectionProfile): SearchField[] {
  return [
    { text: p.name, weight: 40 },
    { text: p.group, weight: 25 },
    { text: p.host, weight: 20 },
    { text: p.username, weight: 10 },
    { text: p.bucket, weight: 10 },
    { text: p.account, weight: 10 },
    { text: PROTOCOL_LABEL[p.protocol], weight: 0, words: true },
  ];
}
