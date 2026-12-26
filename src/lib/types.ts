// Shared types mirroring the Rust serde structs in src-tauri/src/.
// Keep these in sync with src-tauri/src/remotefs/mod.rs and profiles/mod.rs.

export type AuthMethod =
  | { kind: "password"; password: string }
  // `certPath`: an OpenSSH user certificate for the key. Absent = the
  // backend tries `<path>-cert.pub`, as OpenSSH does.
  | { kind: "key"; path: string; passphrase?: string; certPath?: string }
  | { kind: "agent" }
  // A fresh Cloudflare Access short-lived certificate on every connect.
  // Needs the Cloudflare Access route without a service token.
  | { kind: "cloudflarecert" }
  // Grant-imported profile: the private key lives in the OS keychain under
  // `keyRef`; it never crosses IPC. Not user-selectable in the editor.
  | { kind: "keyref"; keyRef: string };

// ---- Password managers (Plan 33, mirrors src-tauri/src/password_managers.rs) ----

/** A secret held outside Faro. 1Password: item = "op://vault/item/field";
 *  Bitwarden: item = "<itemId>/<field>". */
export interface CredentialRef {
  provider: string;
  item: string;
}

export type PasswordManagerId = "1password" | "bitwarden";

export type PmState = "missing" | "signedOut" | "locked" | "ready";

export interface PmStatus {
  id: PasswordManagerId;
  name: string;
  cliPath?: string;
  state: PmState;
  account?: string;
  detail?: string;
  /** 1Password: how to sign in from here. `add` = no account in the CLI yet,
   *  `password` = sign in with the account password, `app` = approve in the
   *  1Password app. */
  signIn?: "add" | "password" | "app";
  /** 1Password: the desktop app is on this computer. */
  appInstalled?: boolean;
}

export interface PmItem {
  id: string;
  title: string;
  subtitle?: string;
  category: string;
  vault?: string;
  url?: string;
  username?: string;
}

export type PmFieldKind = "password" | "username" | "otp" | "text" | "note";

export interface PmField {
  label: string;
  reference: string;
  kind: PmFieldKind;
  concealed: boolean;
}

export type SshAgentId = "system" | "1password" | "bitwarden";

export interface AgentInfo {
  id: SshAgentId;
  label: string;
  path: string;
  available: boolean;
}

// ---- In-app SSH key generation (mirrors src-tauri/src/keys.rs) ----

export type SshKeyType = "ed25519" | "rsa";

/** Request to generate a new SSH keypair on disk. */
export interface GenerateKeyRequest {
  keyType: SshKeyType;
  /** RSA modulus size; ignored for ed25519. Backend defaults to 4096. */
  bits?: number;
  /** Encrypt the private key with this passphrase. Empty/absent = unencrypted. */
  passphrase?: string;
  /** Where to write the private key (may start with `~`). `.pub` sits alongside. */
  path: string;
  /** Trailing comment on the public-key line (e.g. `user@host`). */
  comment?: string;
  /** Overwrite an existing key at `path` instead of erroring. Default false. */
  overwrite?: boolean;
}

/** A generated (or derived) key, as the editor needs it. */
export interface GeneratedKey {
  /** Absolute path the private key was written to (`.pub` sits beside it). */
  path: string;
  /** Full public-key line, ready for the server's `~/.ssh/authorized_keys`. */
  publicKey: string;
  /** OpenSSH-style `SHA256:…` fingerprint. */
  fingerprint: string;
  /** Wire key type: `ssh-ed25519` or `ssh-rsa`. */
  keyType: string;
}

/** Suggested defaults for the generator UI. */
export interface SshKeyDefaults {
  /** Absolute path of the user's `~/.ssh` directory. */
  dir: string;
  /** A ready-to-use, non-colliding private-key path under `dir`. */
  suggestedPath: string;
}

export type Protocol =
  | "sftp"
  | "ftp"
  | "ftps"
  | "s3"
  | "azure"
  | "gcs"
  | "webdav"
  | "http"
  | "dropbox"
  | "onedrive"
  | "gdrive"
  | "box"
  | "shopify"
  | "hubspot"
  | "dynamics"
  | "wordpress"
  | "faro-agent";

export interface ConnectionProfile {
  id: string;
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  auth: AuthMethod;
  defaultRemotePath?: string;
  defaultLocalPath?: string;
  color?: string;
  /** Connect automatically on app launch (and on a single click in the rail). */
  autoConnect?: boolean;
  // Object-store fields (used when protocol === "s3" or "azure").
  bucket?: string; // bucket (S3) or container (Azure)
  region?: string;
  endpoint?: string;
  account?: string; // Azure storage account name
  // Faro Agent (protocol === "faro-agent"): the paired daemon's pinned public
  // key (base64). Present === paired; absent === still needs a pairing code.
  agentKey?: string;
  notes?: string;
  credentialRef?: CredentialRef;
  /** SSH agent for `auth.kind === "agent"`. Absent = automatic; otherwise
   *  "system", "1password", "bitwarden" or an absolute socket/pipe path. */
  identityAgent?: string;
  agentRelay?: { address: string; publicKey: string };
  /** Rail folder this server lives in. Absent = ungrouped (top of the rail). */
  group?: string;
  /** Manual drag-and-drop position in the rail. Absent = sorted after ordered
   *  profiles, by protocol then name. */
  sortOrder?: number;
  /** Custom rail bubble glyph: an emoji/short string, or a bundled Iconify
   *  key ("prefix:name", see brandIconData). Absent = the name monogram. */
  icon?: string;
  // Bastion/ProxyJump hop (grant-imported profiles only for now — read-only in
  // the editor). Connect to jumpHost, then tunnel to the target.
  jumpHost?: string;
  jumpPort?: number;
  jumpUsername?: string;
  /** FTP/FTPS character set for path names. Absent = auto (UTF-8, falling
   *  back to Windows-1252 when the server sends non-UTF-8 names); otherwise a
   *  WHATWG label like "windows-1252" or "shift_jis". */
  ftpEncoding?: string;
  /** FTP/FTPS: open data connections in active (PORT) mode. Absent = passive. */
  ftpActiveMode?: boolean;
  /** FTP/FTPS: logged-in connections kept for transfers, separate from
   *  browsing (Plan 24). Absent = 2. */
  ftpMaxConnections?: number;
  /** FTP/FTPS: parallel connections one download may use. Absent = 1. */
  ftpSegments?: number;
  // SOCKS5 / HTTP CONNECT proxy for the connection's first TCP hop.
  proxy?: ProxyConfig;
  /** SFTP: run a local command and speak SSH over its stdin/stdout
   *  (OpenSSH ProxyCommand, Cloudflare Access). Exclusive with `proxy`. */
  proxyCommand?: ProxyCommandConfig;
  // Id of another SFTP profile to connect through (ProxyJump), with its own
  // login. Distinct from the grant-only inline jumpHost above.
  jumpProfile?: string;
  /** Cloud drives: client id of the user's own registered OAuth app. Absent =
   *  the app built into this release, when there is one. */
  oauthClientId?: string;
  /** Named Cloudflare Access TCP forwards for this connection. */
  cfForwards?: CfForward[];
  /** Sign in with a CLI's login (Plan 35). Exclusive with credentialRef. */
  cliAuth?: CliAuth;
  /** The CLI this connection was imported from (Plan 35). */
  cliSource?: CliSource;
}

/** An Access-protected service exposed on a local port (`cloudflared access tcp`). */
export interface CfForward {
  /** Unique on this connection. The CLI addresses it by this name. */
  name: string;
  /** Access hostname. Absent = the connection's Cloudflare hostname. */
  hostname?: string;
  localPort: number;
  /** Web panel: the rail offers Open in browser for the local port. */
  web?: boolean;
}

/** A forward plus whether it is listening right now. */
export interface CfForwardStatus {
  profileId: string;
  profileName: string;
  name: string;
  hostname: string;
  localPort: number;
  web: boolean;
  running: boolean;
  pid?: number;
  error?: string;
}

export type ProxyKind = "socks5" | "http";

export interface ProxyConfig {
  kind: ProxyKind;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export type ProxyCommandKind = "command" | "cloudflare" | "awsSsm" | "gcpIap";

export interface ProxyCommandConfig {
  kind: ProxyCommandKind;
  /** OpenSSH-style command line with %h %p %r (kind "command"). */
  command?: string;
  /** Cloudflare Access hostname; absent = the connection's host. */
  hostname?: string;
  serviceTokenId?: string;
  /** Kept in the keychain when keychain mode is on. */
  serviceTokenSecret?: string;
  /** awsSsm: the EC2 instance id; gcpIap: the VM name. Absent = the host. */
  target?: string;
  /** The AWS profile or gcloud account the tunnel runs as. */
  cliAccount?: string;
  /** AWS region, or the VM's Google Cloud zone. */
  region?: string;
  /** Google Cloud project. */
  project?: string;
}

/** Sign in with a CLI's own login (Plan 35): `aws` for S3, `az` for Azure
 *  Blob, `gcloud` for Cloud Storage. Short-lived, in memory only. */
export interface CliAuth {
  tool: "aws" | "az" | "gcloud";
  /** AWS profile, Azure subscription id or gcloud account; "" = default. */
  account: string;
}

/** Where an imported connection came from (Plan 35). */
export interface CliSource {
  tool: string;
  account: string;
  remoteId: string;
}

export const PROTOCOL_DEFAULT_PORT: Record<Protocol, number> = {
  sftp: 22,
  ftp: 21,
  ftps: 21,
  s3: 443,
  azure: 443,
  gcs: 443,
  webdav: 443,
  http: 443,
  dropbox: 443,
  onedrive: 443,
  gdrive: 443,
  box: 443,
  shopify: 443,
  hubspot: 443,
  dynamics: 443,
  wordpress: 443,
  "faro-agent": 8722,
};

export const PROTOCOL_LABEL: Record<Protocol, string> = {
  sftp: "SFTP",
  ftp: "FTP",
  ftps: "FTPS",
  s3: "S3",
  azure: "Azure",
  gcs: "GCS",
  webdav: "WebDAV",
  http: "HTTP",
  dropbox: "Dropbox",
  onedrive: "OneDrive",
  gdrive: "Google Drive",
  box: "Box",
  shopify: "Shopify",
  hubspot: "HubSpot",
  dynamics: "Dynamics 365",
  wordpress: "WordPress",
  "faro-agent": "Faro Agent",
};

export function isObjectProtocol(p: Protocol): boolean {
  return p === "s3" || p === "azure" || p === "gcs";
}

/** A Faro Agent connection controls a whole remote machine, not a login on a
 *  server — it has no username/auth, and is paired with a code instead. */
export function isAgentProtocol(p: Protocol): boolean {
  return p === "faro-agent";
}

/** A daemon found on the LAN by mDNS discovery (mirrors DiscoveredAgent in Rust). */
export interface DiscoveredAgent {
  hostname: string;
  host: string;
  port: number;
  fingerprint: string;
  os: string;
  version: string;
  /** Whether the machine reports an open pairing window right now (null/absent
   *  on daemons too old to say). */
  pairable?: boolean | null;
  /** Id of a saved profile already pinned to this machine's key, if any. */
  pairedProfileId?: string | null;
}

/** Result of a successful pairing (mirrors AgentPairResult in Rust). */
export interface AgentPairResult {
  /** The daemon's static public key (base64) — pin it into the profile. */
  serverKey: string;
  fingerprint: string;
  hostname: string;
  os: string;
}

// ---- Remote control: this machine hosted as a Faro Agent (mirrors agent_host.rs) ----

/** A controller pinned to THIS machine. */
export interface AgentHostPeer {
  name: string;
  publicKey: string;
  fingerprint: string;
  pairedAt: number;
}

/** The open pairing window, if any. */
export interface AgentHostPairing {
  code: string;
  remainingSecs: number;
}

/** State of the in-app agent host (Settings → Remote control). */
export interface AgentHostStatus {
  relayOnline?: boolean;
  relay?: { address: string; publicKey: string } | null;
  publicKey?: string;
  enabled: boolean;
  running: boolean;
  port: number;
  hostname: string;
  os: string;
  fingerprint: string;
  allowExec: boolean;
  allowWrite: boolean;
  peers: AgentHostPeer[];
  pairing: AgentHostPairing | null;
}

/** How to handle a stale `faro-cli` (Plan 10 Phase 0c/0d). Mirrors Rust's
 *  CliUpdateMode. `ask` prompts, `auto` updates silently, `off` never checks. */
export type CliUpdateMode = "ask" | "auto" | "off";

/** Which cloudflared Faro runs (mirrors Rust's cloudflared::BinaryStatus). */
/** A Faro-managed command-line tool (managed_tools::ToolStatus): which copy
 *  runs, its version, and the latest official release once checked. */
export interface ToolStatus extends CloudflaredStatus {
  /** `cloudflared`, `op`, `bw`, `aws`, … */
  id: ManagedToolId;
  name: string;
  roles?: CliRole[];
  /** Faro can install and update its own copy. */
  installable?: boolean;
  /** Where to get a tool Faro doesn't install. */
  installUrl?: string;
  /** When the publisher's current build came out, for a tool with no
   *  version list ("20 Nov 2026"). */
  published?: string;
}

export type ManagedToolId =
  | "cloudflared"
  | "op"
  | "bw"
  | "aws"
  | "gcloud"
  | "gwscli"
  | "az"
  | "gh"
  | "tailscale"
  | "doctl"
  | "hcloud"
  | "render"
  | "hs"
  | "shopify";

/** What a CLI does for Faro (managed_tools::Role). */
export type CliRole = "tunnel" | "secrets" | "signIn" | "discover";

/** cli_integrations::CliState. */
export type CliState = "missing" | "signedOut" | "ready" | "expired" | "error" | "unknown";

export interface CliAccount {
  id: string;
  label: string;
  state: CliState;
  detail?: string;
  active?: boolean;
  /** Faro may use this account's login for connections. */
  allowed?: boolean;
}

/** One CLI on the CLIs page (cli_integrations::CliStatus). */
export interface CliToolStatus {
  id: ManagedToolId;
  name: string;
  roles: CliRole[];
  installed: boolean;
  path?: string;
  version?: string;
  state: CliState;
  accounts: CliAccount[];
  detail?: string;
  /** Unix seconds; 0 = never checked. */
  checkedAt: number;
  /** The login command Sign in runs: "aws sso login --profile x". */
  signIn?: string;
  installUrl?: string;
  hasAccount: boolean;
  docsUrl: string;
  /** Something to set up next to the CLI (the AWS Session Manager plugin). */
  hint?: string;
  /** The publisher has a newer build than the installed copy. */
  update?: string;
  /** Where the publisher lists what changed. */
  releaseNotesUrl?: string;
}

export interface CloudflaredStatus {
  source: "custom" | "managed" | "path" | "missing";
  path?: string;
  version?: string;
  customPath?: string;
  managedPath: string;
  latest?: string;
  updateAvailable: boolean;
  message?: string;
}

/** Cloudflare Access sign-in for one hostname (cloudflared::AccessStatus). */
export interface AccessStatus {
  hostname: string;
  state: "loggedIn" | "loggedOut" | "expired" | "notProtected" | "unknown";
  /** Signed-in email, or the service token's name. */
  identity?: string;
  /** Unix seconds. */
  expiresAt?: number;
  message?: string;
}

/** CLI version-drift status (mirrors Rust's CliStatus). */
export interface CliStatus {
  mode: CliUpdateMode;
  installed: boolean;
  cliPath: string | null;
  cliVersion: string | null;
  appVersion: string;
  /** installed && cliVersion < appVersion — the CLI lags the app. */
  stale: boolean;
  /** One-line result of the last update/install action, if any. */
  message: string | null;
}

/** One-click "Add faro-cli to PATH" status (Plan 16 Phase 4; mirrors Rust's
 *  PathStatus). Per-user only — never needs admin. */
export interface PathStatus {
  /** The app-owned bin dir Faro manages (where the CLI is downloaded). */
  binDir: string;
  /** Whether a faro-cli binary actually exists in binDir (else: install first). */
  binHasCli: boolean;
  /** Whether faro-cli resolves on PATH right now, and where. */
  onPath: boolean;
  cliLocation: string | null;
  /** Whether Faro's own managed entry is present (its bin dir on the Windows
   *  per-user Path, or the ~/.local/bin symlink on macOS/Linux). */
  managed: boolean;
  /** Short platform note after an add/remove ("Open a new terminal…"). */
  detail: string | null;
}

/** A parsed faro:// deep link forwarded from Rust (mirrors DeepLink there).
 *  Every field optional; never carries a password. */
export interface DeepLink {
  action: "connect" | "site" | "pair" | "terminal" | string;
  protocol?: string;
  /** Rail folder for a connection the link creates. */
  group?: string;
  host?: string;
  port?: number;
  username?: string;
  path?: string;
  name?: string;
  code?: string;
  bucket?: string;
  region?: string;
  endpoint?: string;
  account?: string;
  // faro://grant: issuer base URL + redemption token (docs/grant-links.md).
  issuer?: string;
  token?: string;
  /** "cloudflare": through Cloudflare Access, `access` = its hostname. */
  via?: string;
  access?: string;
  /** "agent" | "cloudflarecert": a login that needs no secret. */
  auth?: string;
}

// ---- Access grants (faro://grant; docs/grant-links.md) ----

/** Bastion/ProxyJump hop described by a grant manifest. */
export interface GrantJump {
  host: string;
  port?: number;
  username?: string;
}

export interface GrantConnection {
  name?: string;
  protocol: string;
  host: string;
  port?: number;
  username: string;
  path?: string;
  jump?: GrantJump;
}

/** What the issuer offers (fetched before consent, shown in the dialog). */
export interface GrantManifest {
  version: number;
  issuer: string;
  name: string;
  group?: string;
  expiresAt?: string;
  auth: { type: string };
  connections: GrantConnection[];
}

/** Result of the key-exchange + import after the user accepts a grant. */
export interface GrantImportResult {
  group: string;
  imported: ConnectionProfile[];
  failed: { name: string; error: string }[];
  /** `SHA256:…` fingerprint of the key Faro generated for this grant. */
  fingerprint: string;
  /** The issuer must approve this device before the connections work. */
  pendingApproval: boolean;
  message?: string | null;
}

// ---- Importers ----

export interface ProfilePreview {
  previewId: string;
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  identityFile?: string;
  note?: string;
  ftpEncoding?: string;
  ftpActiveMode?: boolean;
  proxy?: ProxyConfig;
  proxyCommand?: ProxyCommandConfig;
  jumpPreviewId?: string;
  jumpName?: string;
  /** SSH agent login (OpenSSH `IdentityAgent`). */
  agent?: boolean;
  /** Cloudflare short-lived certificate login. */
  cloudflareCert?: boolean;
  /** The whole connection, from a `.faro` file. */
  profile?: ConnectionProfile;
  /** A keychain-held key, from an encrypted `.faro` file. */
  keyMaterial?: string;
  /** What it still needs on this machine. */
  needs?: ImportNeed[];
  /** An existing connection with the same name or host. */
  conflict?: ImportConflict;
  resolution?: ImportResolution;
}

/** A connection the Import dialog saved, and what it still lacks. */
export interface ImportedConnection {
  id: string;
  name: string;
  needs: ImportNeed[];
}

export type ImportNeed = "key" | "password" | "sign-in" | "token secret" | "token" | "offline";

export interface ImportConflict {
  id: string;
  name: string;
  /** Matched by name, else by host, port and user. */
  byName: boolean;
}

export type ImportResolution = "skip" | "copy" | "replace";

/** A `.faro` file read for import (mirrors `commands::FaroImport`).
 *  `previews` is absent while an encrypted file waits for its passphrase. */
export interface FaroImport {
  encrypted: boolean;
  secrets: boolean;
  previews?: ProfilePreview[] | null;
}

export type ExportFormat = "faro" | "openssh";

// ---- Cloudflare account (mirrors src-tauri/src/cloudflare_api.rs) ----

export interface CfAccount {
  id: string;
  name: string;
}

export interface CfAccountStatus {
  connected: boolean;
  accountId?: string | null;
  accountName?: string | null;
  serviceTokenClientId?: string | null;
  /** Several accounts behind the token, none chosen yet. */
  choices: CfAccount[];
  /** The API token permissions Faro needs. */
  permissions: string[];
}

/** An invite's steps 1 and 2 (mirrors `cf_setup::InvitePlan`). */
export interface CfInvitePlan {
  email: string;
  principal: string;
  username: string;
  hostname: string;
  policyChanged: boolean;
  /** Run as root on the server: the principals file change. */
  rootCommand: string;
}

/** A root command run over SSH (mirrors `cf_setup::RootRun`). */
export interface RootRun {
  ok: boolean;
  output: string;
  exitCode?: number | null;
  /** sudo wants a password and none was given. */
  needsPassword: boolean;
}

/** Cloudflare login on a server (mirrors `cf_login`). */
export type CfLoginMode = "notSetUp" | "listed" | "policy";

export interface CfLoginState {
  user: string;
  mode: CfLoginMode;
  caInstalled: boolean;
  caKey?: string | null;
  /** A `TrustedUserCAKeys` set by hand, outside Faro's block. */
  otherCa?: string | null;
  /** Certificate names allowed to log in as `user`. */
  people: string[];
  /** Users anyone in the Access policy may log in as. */
  policyUsers: string[];
  unreadable: boolean;
}

export interface CfLoginRequest {
  user: string;
  caKey?: string;
  addPeople?: string[];
  policy?: boolean;
  remove?: boolean;
}

/** What a change does, shown before it runs. */
export interface CfLoginPlan {
  user: string;
  changes: string[];
  files: string[];
  script: string;
  restoreScript: string;
  principals: string[];
  policyUsers: string[];
}

export interface CfLoginApplyResult {
  ok: boolean;
  needsPassword: boolean;
  output: string;
  tested: boolean;
  testError?: string | null;
  restored: boolean;
  restoreOutput?: string | null;
}

export interface CfLoginCa {
  key?: string | null;
  error?: string | null;
  /** A Cloudflare account is connected in Settings. */
  account: boolean;
}

export interface CfPersonCommand {
  principal: string;
  command: string;
}

export interface CfZone {
  id: string;
  name: string;
}

/** Something setup created in the account (mirrors `cf_setup::Created`). */
export interface CfCreated {
  label: string;
  path: string;
}

/** After the Cloudflare side of a setup (mirrors `cf_setup::SetupState`). */
export interface CfSetupState {
  sshHostname: string;
  panelHostname?: string | null;
  tunnelId: string;
  caPublicKey: string;
  /** Run once as root on the server. */
  script: string;
  undoScript: string;
  created: CfCreated[];
}

export interface CfSetupRequest {
  name: string;
  zoneId: string;
  zoneName: string;
  panelPort?: number;
  people: string[];
}

/** An SSH hostname in the connected account. */
export interface CfSshHostname {
  hostname: string;
  label: string;
  tunnelId?: string;
  /** "healthy" | "degraded" | "down" | "inactive". */
  tunnelStatus?: string;
  /** When the connector was last seen (ISO-8601). */
  connectorLastSeen?: string;
  /** cloudflared version on the server. */
  connectorVersion?: string;
  appId?: string;
}

/** Tunnel status plus connector last-seen and the server's cloudflared. */
export interface CfTunnelHealth {
  status: string;
  connectorLastSeen?: string;
  connectorVersion?: string;
}

/** What an export wrote (mirrors `faro_file::ExportSummary`). */
export interface ExportSummary {
  connections: number;
  /** Jump hosts added because a chosen connection goes through them. */
  addedJumps: string[];
  /** Left out: not SSH (OpenSSH export). */
  skipped: string[];
}

export type ImporterKind = "faro" | "openssh" | "filezilla" | "putty" | "cli";

export interface ImporterPaths {
  openssh: string | null;
  filezilla: string | null;
  putty: string | null;
  /** Whether the default files exist; a missing one isn't an error. */
  opensshExists: boolean;
  filezillaExists: boolean;
}

// ---- Sync ----

export type SyncDirection = "localToRemote" | "remoteToLocal";
export type SyncStrategy = "additive" | "mirror";
export type SyncReason = "missing" | "newer" | "sizeChanged" | "edited";
/** How a pair materializes files locally. `mirror` moves whole files eagerly;
 *  `onDemand` registers OneDrive-style placeholders that hydrate on open
 *  (Plan 9 — Windows-only, inert elsewhere). */
export type SyncMode = "mirror" | "onDemand";

export interface SyncFileState {
  size: number;
  modified: number;
  etag: string | null;
}

export interface SyncRecoveryEntry {
  batch: string;
  relative: string;
  size: number;
  state: SyncFileState;
}

export interface SyncFile {
  relative: string;
  sourcePath: string;
  destinationPath: string;
  size: number;
  reason: SyncReason;
  destinationState?: SyncFileState | null;
}

export interface SyncDelete {
  relative: string;
  path: string;
  kind: FileKind;
  size: number;
  destinationState?: SyncFileState | null;
}

export interface SyncPlan {
  direction: SyncDirection;
  strategy: SyncStrategy;
  localRoot: string;
  remoteRoot: string;
  copies: SyncFile[];
  directories?: string[];
  deletes: SyncDelete[];
  totalBytes: number;
}

/** Plan snapshot or exact saved worker that queued a replacement. */
export type SyncOrigin =
  | { kind: "manual"; localPath: string; remotePath: string; direction: SyncDirection; strategy: SyncStrategy }
  | { kind: "pair"; pairId: string; workerId: string };

// ---- Folder Sync (continuous watched sync pairs; mirrors foldersync.rs) ----

export type PairState = "idle" | "scanning" | "syncing" | "error";

/** A configured, persisted sync pair (the user-editable half). */
export interface SyncPair {
  twoWay?: boolean;
  id: string; // "" when creating; backend assigns a uuid
  name: string;
  localRoot: string;
  profileId: string; // a ConnectionProfile.id
  remoteRoot: string;
  direction: SyncDirection;
  strategy: SyncStrategy;
  mode: SyncMode; // default "mirror"
  enabled: boolean;
  pollIntervalSecs: number; // default 60
  exclude: string[]; // gitignore-style patterns; never pushed nor mirror-deleted
  mirrorDeleteCap: number; // max deletes per Mirror reconcile; 0 = unlimited
}

/** A sync pair plus its live runtime status (what the backend returns). */
export interface PairView extends SyncPair {
  running: boolean;
  workerId?: string | null;
  state: PairState;
  inFlight: number;
  lastSynced: number | null; // ms epoch
  lastError: string | null;
  unfinishedPaths?: string[];
}

// ---- On-demand virtual folders (Plan 9; mirrors src-tauri/src/virtualfs) ----

/** Live status of one on-demand sync root (placeholders that hydrate on open). */
export interface VirtualFsRootStatus {
  pairId: string;
  localRoot: string;
  running: boolean; // a provider is connected and serving hydration callbacks
  lastError: string | null;
}

// ---- Disk Usage Explorer (mirrors src-tauri/src/diskscan.rs) ----

export type ScanState = "scanning" | "done" | "error" | "canceled";
/** Which strategy produced the scan. Phase 1 is always "generic"; the exec and
 *  object-store fast paths report "shell" / "objectFlat". */
export type ScanStrategy = "generic" | "shell" | "objectFlat";

/** One node in the aggregated size tree. `size` is total bytes under the node
 *  (own size for a file, sum of descendants for a directory). */
export interface DuNode {
  name: string;
  path: string;
  kind: FileKind;
  size: number;
  children?: DuNode[];
}

/** A scan snapshot: live progress while scanning, the `tree` once done. */
export interface ScanSnapshot {
  id: string;
  sessionId: string;
  root: string;
  state: ScanState;
  strategy: ScanStrategy;
  dirsScanned: number;
  filesFound: number;
  totalBytes: number;
  error?: string;
  /** Why the fast path fell back to the walk, when it did. */
  note?: string;
  tree?: DuNode;
  startedAt: number;
}

/** The lightweight `diskscan://progress` event body. */
export interface DiskScanProgress {
  id: string;
  dirsScanned: number;
  filesFound: number;
  totalBytes: number;
  strategy: ScanStrategy;
}

// ---- Directory Diff (mirrors src-tauri/src/diff.rs) ----

export type DiffClass = "onlyInA" | "onlyInB" | "different" | "same";
/** Why a both-present file was classified "different". */
export type DiffReason = "size" | "content";
export type DiffRunState = "comparing" | "done" | "error" | "canceled";
export type DiffPhase = "walkingA" | "walkingB" | "hashing";

/** One path in the diff, with whichever side(s) it appears on. */
export interface DiffEntry {
  relative: string;
  class: DiffClass;
  reason?: DiffReason;
  aPath?: string;
  aSize?: number;
  aModified?: number;
  bPath?: string;
  bSize?: number;
  bModified?: number;
  /** Set when `--hash` couldn't hash a side; the size classification stands. */
  hashError?: string;
}

export interface DiffSummary {
  onlyInA: number;
  onlyInB: number;
  different: number;
  same: number;
  total: number;
}

export interface DiffResult {
  rootA: string;
  rootB: string;
  hashed: boolean;
  summary: DiffSummary;
  entries: DiffEntry[];
}

/** A diff snapshot: live counts while comparing, the `result` once done. */
export interface DiffSnapshot {
  id: string;
  sessionA: string;
  pathA: string;
  sessionB: string;
  pathB: string;
  hashed: boolean;
  state: DiffRunState;
  phase: DiffPhase;
  filesA: number;
  filesB: number;
  error?: string;
  result?: DiffResult;
  startedAt: number;
}

/** The lightweight `diff://progress` event body. */
export interface DiffProgress {
  id: string;
  phase: DiffPhase;
  filesA: number;
  filesB: number;
}

// ---- Duplicate finder (mirrors src-tauri/src/dedupe.rs) ----

export type DedupeMode = "name" | "hash";
export type DedupeRunState = "scanning" | "done" | "error" | "canceled";
export type DedupePhase = "walking" | "hashing";

/** One file inside a duplicate group. */
export interface DedupeFile {
  path: string;
  size: number;
  modified: number;
}

/** A set of files believed identical; `keep` is the suggested survivor index. */
export interface DedupeGroup {
  key: string;
  size: number;
  hash?: string;
  files: DedupeFile[];
  keep: number;
}

export interface DedupeSummary {
  filesScanned: number;
  groups: number;
  /** Files that would be deleted keeping one per group. */
  duplicateFiles: number;
  /** Bytes reclaimed keeping one per group. */
  wastedBytes: number;
  hashErrors: number;
}

export interface DedupeResult {
  root: string;
  mode: DedupeMode;
  summary: DedupeSummary;
  groups: DedupeGroup[];
}

/** A dedupe snapshot: live counts while scanning, the `result` once done. */
export interface DedupeSnapshot {
  id: string;
  sessionId: string;
  path: string;
  mode: DedupeMode;
  state: DedupeRunState;
  phase: DedupePhase;
  filesFound: number;
  hashed: number;
  error?: string;
  result?: DedupeResult;
  startedAt: number;
}

/** The lightweight `dedupe://progress` event body. */
export interface DedupeProgress {
  id: string;
  phase: DedupePhase;
  filesFound: number;
  hashed: number;
}

// ---- Fleet Search (mirrors src-tauri/src/search.rs) ----

export type SearchKind = "name" | "content";
export type SearchRunState = "searching" | "done" | "error" | "canceled";
/** Which strategy ran: "generic" walk, "shell" (server-side rg/grep/find), or
 *  "objectFlat" (a bucket key listing, name search only). */
export type SearchStrategy = "generic" | "shell" | "objectFlat";

/** A search request sent to `search_start` (camelCase mirrors SearchQuery). */
export interface SearchQuery {
  pattern: string;
  kind: SearchKind;
  /** Content: treat the pattern as a regex. Ignored for name search. */
  regex: boolean;
  caseSensitive: boolean;
  includeGlobs: string[];
  excludeGlobs: string[];
  /** Allow content search to download files on grep-less backends. */
  contentRemote: boolean;
  maxResults: number;
  maxFileBytes: number;
}

/** One search hit. Name hits carry the entry; content hits add line/column/preview. */
export interface SearchHit {
  path: string;
  relative: string;
  isDir: boolean;
  size: number;
  line?: number;
  column?: number;
  preview?: string;
}

/** A search snapshot: live counts while searching, the `hits` once done. */
export interface SearchSnapshot {
  id: string;
  sessionId: string;
  root: string;
  kind: SearchKind;
  state: SearchRunState;
  strategy: SearchStrategy;
  filesScanned: number;
  hitCount: number;
  truncated: boolean;
  note?: string;
  error?: string;
  hits?: SearchHit[];
  startedAt: number;
}

/** The lightweight `search://progress` event body. */
export interface SearchProgress {
  id: string;
  strategy: SearchStrategy;
  filesScanned: number;
  hitCount: number;
}

/** A batch of newly-found hits streamed over `search://hit`. */
export interface SearchHitBatch {
  id: string;
  hits: SearchHit[];
}

// ---- Edit-in-place ----

export interface EditStartedEvent {
  editId: string;
  sessionId: string;
  remotePath: string;
  localTempPath: string;
}

export interface EditSavedEvent {
  editId: string;
  remotePath: string;
  bytes: number;
}

export interface EditErrorEvent {
  editId: string;
  remotePath: string;
  message: string;
}

export type S3Provider =
  | "aws"
  | "r2"
  | "b2"
  | "wasabi"
  | "spaces"
  | "minio"
  | "storj"
  | "hetzner"
  | "scaleway"
  | "oci"
  | "ibm"
  | "supabase"
  | "generic";

export interface S3ProviderPreset {
  label: string;
  /** Short vendor sub-label under the button (e.g. "Amazon", "Cloudflare"). */
  vendor: string;
  description: string;
  endpointHint: string; // displayed as placeholder
  defaultRegion: string;
}

// Curated S3-compatible presets. Each is purely a New-Connection convenience:
// the backend (`session/object.rs`) treats every non-AWS endpoint the same —
// path-style addressing, credentials from access-key/secret. Providers with a
// per-account endpoint (R2, MinIO, Spaces, Hetzner, OCI, IBM, Supabase) show the
// template as a placeholder; the user fills in their account/region/namespace.
export const S3_PROVIDER_PRESETS: Record<S3Provider, S3ProviderPreset> = {
  aws: {
    label: "AWS S3",
    vendor: "Amazon",
    description: "Native Amazon S3; endpoint derived from region.",
    endpointHint: "(leave blank — derived from region)",
    defaultRegion: "us-east-1",
  },
  r2: {
    label: "Cloudflare R2",
    vendor: "Cloudflare",
    description: "S3-compatible. Region is always 'auto'.",
    endpointHint: "https://<account>.r2.cloudflarestorage.com",
    defaultRegion: "auto",
  },
  b2: {
    label: "Backblaze B2",
    vendor: "Backblaze",
    description: "S3-compatible. Endpoint is per-bucket region.",
    endpointHint: "https://s3.us-west-002.backblazeb2.com",
    defaultRegion: "us-west-002",
  },
  wasabi: {
    label: "Wasabi",
    vendor: "Wasabi",
    description: "S3-compatible hot storage. Endpoint is region-specific.",
    endpointHint: "https://s3.us-east-1.wasabisys.com",
    defaultRegion: "us-east-1",
  },
  spaces: {
    label: "DO Spaces",
    vendor: "DigitalOcean",
    description: "DigitalOcean Spaces. Endpoint is the datacenter region.",
    endpointHint: "https://nyc3.digitaloceanspaces.com",
    defaultRegion: "nyc3",
  },
  minio: {
    label: "MinIO",
    vendor: "Self-hosted",
    description: "Self-hosted MinIO. Point the endpoint at your server.",
    endpointHint: "https://minio.example.com:9000",
    defaultRegion: "us-east-1",
  },
  storj: {
    label: "Storj",
    vendor: "Storj DCS",
    description: "Storj S3-compatible gateway. Region is ignored.",
    endpointHint: "https://gateway.storjshare.io",
    defaultRegion: "us-east-1",
  },
  hetzner: {
    label: "Hetzner",
    vendor: "Hetzner",
    description: "Hetzner Object Storage. Endpoint is the location.",
    endpointHint: "https://fsn1.your-objectstorage.com",
    defaultRegion: "fsn1",
  },
  scaleway: {
    label: "Scaleway",
    vendor: "Scaleway",
    description: "Scaleway Object Storage. Endpoint is region-specific.",
    endpointHint: "https://s3.fr-par.scw.cloud",
    defaultRegion: "fr-par",
  },
  oci: {
    label: "Oracle OCI",
    vendor: "Oracle",
    description: "OCI Object Storage (S3 compat). Endpoint carries the namespace.",
    endpointHint: "https://<namespace>.compat.objectstorage.us-ashburn-1.oraclecloud.com",
    defaultRegion: "us-ashburn-1",
  },
  ibm: {
    label: "IBM COS",
    vendor: "IBM Cloud",
    description: "IBM Cloud Object Storage (S3 compat). Endpoint is region-specific.",
    endpointHint: "https://s3.us-south.cloud-object-storage.appdomain.cloud",
    defaultRegion: "us-south",
  },
  supabase: {
    label: "Supabase",
    vendor: "Supabase",
    description: "Supabase Storage S3 endpoint. Region matches the project.",
    endpointHint: "https://<project>.supabase.co/storage/v1/s3",
    defaultRegion: "us-east-1",
  },
  generic: {
    label: "S3-compatible",
    vendor: "Self-hosted",
    description: "Any S3 API server (Ceph RGW, Garage, SeaweedFS, …).",
    endpointHint: "https://s3.example.com",
    defaultRegion: "us-east-1",
  },
};

export type WebdavProvider = "nextcloud" | "owncloud" | "storagebox" | "generic";

export interface WebdavProviderPreset {
  label: string;
  vendor: string;
  description: string;
  /** URL template shown as a placeholder; `<user>` is substituted from the
   *  username when a preset is applied. */
  urlHint: string;
  /** Whether this preset expects a username (Basic auth). */
  wantsUser: boolean;
}

// WebDAV presets (the Phase-0 preset idea generalized beyond S3). Selecting one
// prefills the server-URL template; the user swaps in their host/username.
export const WEBDAV_PROVIDER_PRESETS: Record<WebdavProvider, WebdavProviderPreset> = {
  nextcloud: {
    label: "Nextcloud",
    vendor: "Nextcloud",
    description: "Use an app password (Settings → Security → Devices & sessions).",
    urlHint: "https://cloud.example.com/remote.php/dav/files/<user>/",
    wantsUser: true,
  },
  owncloud: {
    label: "ownCloud",
    vendor: "ownCloud",
    description: "Same DAV path as Nextcloud; an app password is recommended.",
    urlHint: "https://cloud.example.com/remote.php/dav/files/<user>/",
    wantsUser: true,
  },
  storagebox: {
    label: "Storage Box",
    vendor: "Hetzner",
    description: "Hetzner Storage Box over WebDAV. Enable WebDAV in the panel.",
    urlHint: "https://<user>.your-storagebox.de",
    wantsUser: true,
  },
  generic: {
    label: "Generic",
    vendor: "WebDAV",
    description: "Any WebDAV server. Basic auth, or leave the user blank for a bearer token.",
    urlHint: "https://dav.example.com/",
    wantsUser: true,
  },
};

// File-system types live in the @faro/file-ui package (the open-source UI owns
// them) and are re-exported here so the rest of the app keeps importing from
// "@/lib/types" unchanged. Single source of truth, no duplication.
export {
  LOCAL_SESSION,
  type FileKind,
  type DirEntry,
  type DirectoryListing,
  type Capabilities,
  type SessionId,
} from "@faro/file-ui";

// Local re-import so types defined in THIS file (e.g. SyncDelete) can still
// reference FileKind below.
import type { FileKind } from "@faro/file-ui";

/** A shell installed on this machine (Plan 36 Phase 1). */
/** An AI agent CLI on this computer that can be opened on a connection. */
/** An open connection as a secondary window sees it. */
export interface OpenSession {
  sessionId: string;
  profileId: string;
  name: string;
  protocol: ConnectionProfile["protocol"];
}

export interface LocalAgent {
  /** `claude`, `codex`, `gemini`. */
  id: string;
  name: string;
  installed: boolean;
  path?: string;
  installUrl: string;
}

export interface LocalShell {
  /** Stable id: `pwsh`, `cmd`, `git-bash`, `wsl:<distro>`, `zsh`, … */
  id: string;
  name: string;
  program: string;
  args: string[];
}

/** Identifies one version of a file (built-in editor, Plan 37 Phase 3). */
export interface FileStamp {
  size: number;
  /** Opaque decimal timestamp. Local nanoseconds must round-trip without rounding. */
  modified: string | null;
  etag: string | null;
}

export interface EditorFile {
  text: string;
  /** Null when the backend can't tell versions apart. */
  stamp: FileStamp | null;
}

/** One of Faro's tmux sessions on a host (Plan 36 Phase 4). */
export interface PersistedSession {
  name: string;
  /** Clients attached right now; 0 = detached. */
  attached: number;
  /** Seconds since the epoch; 0 when unknown. */
  lastActivity: number;
}

export interface TerminalDataEvent {
  terminalId: string;
  data: string;
}

export interface TerminalExitEvent {
  terminalId: string;
  code: number | null;
}

// Server-side asks the user whether to trust a host fingerprint we've never
// seen, or whose stored key has changed (potential MITM). The user replies via
// `respondToHostPrompt`. Mirrors src-tauri/src/session/mod.rs.
export type HostPromptKind = "unknown" | "mismatch";
export type HostDecision = "accept" | "trust" | "reject";

export interface HostPromptEvent {
  requestId: string;
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  storedFingerprint?: string | null;
  kind: HostPromptKind;
  /** Present when the prompt is about an FTPS server certificate the OS
   *  trust store rejected (rather than an SSH host key): the reason why. */
  tlsReason?: string;
}

// ---- Keyboard-interactive auth (e.g. forced password change for a temp pw) ----

export interface AuthPromptField {
  prompt: string;
  /** Whether the server wants the typed value echoed (false for passwords). */
  echo: boolean;
}

export interface AuthPromptEvent {
  requestId: string;
  profileId: string;
  host: string;
  name: string;
  instructions: string;
  prompts: AuthPromptField[];
}

export interface AuthChangedEvent {
  profileId: string;
}

/** Something to show while connecting, e.g. a Cloudflare Access sign-in a
 *  proxy command opened in the browser. Silent reconnects carry no profile. */
export interface AuthNoticeEvent {
  profileId?: string;
  host?: string;
  message: string;
  url?: string;
}

// ---- Agent Bridge ----

export interface ApprovalPolicy {
  /** Master switch — approve every agent request on enabled sessions. */
  allowAll: boolean;
  /** Auto-approve read-only ops (list_dir, read_file, download, search). */
  autoRead: boolean;
  /** Auto-approve shell commands that look read-only (best-effort heuristic). */
  autoSafeExec: boolean;
  /** Answer sudo's prompt with the connection password (password-auth only).
   *  A capability gate, not an auto-approve — sudo commands still prompt. */
  allowSudo: boolean;
}

/** How much the agent may do for one class of operation on one server. */
export type AccessLevel = "off" | "ask" | "auto";

/** Per-server agent access from the access matrix (keyed by profile id). */
export interface ProfileAccess {
  /** list, read, search. */
  read: AccessLevel;
  /** Uploads, downloads, deletes, renames, syncs. */
  write: AccessLevel;
  /** Shell commands. */
  exec: AccessLevel;
  /** off: sudo prompts are never answered · ask: sudo always prompts ·
   *  auto: sudo follows `exec`. */
  sudo: AccessLevel;
}

export interface BridgeStatus {
  running: boolean;
  /** Master on/off switch (persisted, default off). When false nothing listens. */
  enabled: boolean;
  url: string | null;
  port: number | null;
  /** Persisted port the bridge binds on next start (stable across launches). */
  configuredPort: number;
  /** Port that was already taken, forcing this run onto another one. */
  portConflict: number | null;
  token: string | null;
  enabledSessions: string[];
  policy: ApprovalPolicy;
  /** Profiles granted access (persisted), including offline ones. */
  enabledProfiles: string[];
  /** Explicit per-server levels; absent profiles use the policy defaults. */
  profileAccess: Record<string, ProfileAccess>;
  /** "Allow direct CLI access": whether `faro-cli exec/ls/cp/…` (which open
   *  their own connection) may run at all. Default off. */
  directCli: boolean;
}

export interface BridgeContext {
  bridgeRunning: boolean;
  policy: ApprovalPolicy;
  activeSessionId: string | null;
  sessions: Array<{
    id: string;
    name: string;
    protocol: string;
    host: string;
    canExec: boolean;
  }>;
  savedCommands: Array<{
    name: string;
    description: string;
  }>;
}

export interface BridgeActivity {
  id: string;
  sessionId: string;
  kind: string; // "exec" | "read" | "download" | "upload" | "upload_dir" | "sync" | "search" | "denied" | "error"
  detail: string;
  ok: boolean;
  at: number; // unix millis
  /** Set on direct `faro-cli` calls, which have no app session. */
  profileId?: string;
  /** "cli" for a direct `faro-cli` call; "terminal" when a person forced a
   *  refused one through at an interactive prompt. */
  via?: "cli" | "terminal";
}

export interface BridgeApproval {
  requestId: string;
  sessionId: string;
  sessionName: string;
  /** Operation kind: "exec" | "read" | "download" | "upload" | "upload_dir"
   *  | "sync" | "search". */
  kind: string;
  /** Human-readable summary of what the agent wants to do. */
  command: string;
}

export type ApprovalDecision = "approve" | "deny";

/** A user-defined, pre-approved command the agent can run by name. The agent
 *  only supplies the name; the exact `command` was vetted by the user, so it
 *  runs with no approval prompt. Managed only in Faro's UI (never over the
 *  bridge), so the agent can't author one. */
export interface SavedCommand {
  id: string;
  name: string;
  command: string;
  description: string;
}

// ---- Command snippets (Plan 11 Phase 4): the low-friction, single-session
// counterpart to Fleet Skills — a saved command line with optional {{variable}}
// placeholders, inserted into a live shell with one keystroke. ----
export interface Snippet {
  id: string;
  name: string;
  body: string;
  /** Optional grouping label shown in the panel. */
  folder: string | null;
  /** Times inserted — drives palette ordering (most-used first). */
  useCount: number;
  createdMs: number;
  updatedMs: number;
}

// ---- Skills (Plan 8): parameterized, fleet-targetable, AI-authorable) ----

export type SkillStatus = "approved" | "proposed";

/** One named input a Skill's steps interpolate via `${name}`. */
export interface SkillParam {
  name: string;
  description: string;
  required: boolean;
  default: string | null;
}

/** One linear step of a Skill: a shell command template (`${param}` allowed). */
export interface SkillStep {
  name: string;
  command: string;
}

/** Which connected servers a Skill runs on by default. */
export interface TargetSelector {
  all: boolean;
  sessions: string[];
}

/** A saved, AI-authorable Skill: a named, parameterized, multi-step workflow the
 *  agent (or the user) can run across one or many connected servers. Proposed
 *  skills are AI-authored and need one human approval before they can run. */
export interface Skill {
  id: string;
  name: string;
  description: string;
  params: SkillParam[];
  steps: SkillStep[];
  targets: TargetSelector;
  status: SkillStatus;
  createdBy: string; // "user" | "ai"
  stopOnError: boolean;
}

/** Result of one step on one target in a skill run. */
export interface SkillStepResult {
  step: number;
  name: string;
  command: string;
  ok: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
  timedOut?: boolean;
  error?: string;
}

export interface SkillTargetResult {
  sessionId: string;
  sessionName: string;
  ok: boolean;
  steps: SkillStepResult[];
}

export interface SkillSkipped {
  target: string;
  reason: string;
}

/** Aggregated result of running a skill (real run). */
export interface SkillRunResult {
  skill: string;
  status: string;
  targetCount: number;
  succeeded: number;
  failed: number;
  results: SkillTargetResult[];
  skipped: SkillSkipped[];
}

/** Result of a dry-run: resolved commands per target, nothing executed. */
export interface SkillDryRunResult {
  dryRun: true;
  skill: string;
  proposal: boolean;
  stepCount: number;
  targets: { sessionId: string; sessionName: string; commands: string[] }[];
  skipped: SkillSkipped[];
  needsApproval: boolean;
}

// Live agent console (streamed exec output + op feed).
export interface AgentExecStart {
  opId: string;
  sessionId: string;
  sessionName: string;
  command: string;
}

export interface AgentOutput {
  opId: string;
  stream: "stdout" | "stderr";
  chunk: string;
}

export interface AgentConsoleEntry {
  id: string;
  sessionId: string;
  sessionName?: string;
  kind: string; // exec | read | download | upload | search | denied | error
  command: string; // command (exec) or op summary
  output: string; // streamed stdout/stderr (exec only)
  status: "running" | "done";
  ok?: boolean;
  at: number;
}

export type TransferKind = "download" | "upload";
export type TransferStatus =
  | "queued"
  | "transferring"
  | "paused"
  | "done"
  | "skipped"
  | "error"
  | "canceled";
export type OverwritePolicy = "overwrite" | "skip" | "rename";

export interface Transfer {
  id: string;
  kind: TransferKind;
  source: string;
  destination: string;
  size: number;
  transferred: number;
  status: TransferStatus;
  error?: string;
  /** Set while the backend auto-retries a failed transfer (`error` reads
   *  "retrying in Ns (attempt N/3)"). */
  retryAttempt?: number;
  /** Delta-sync stats (Plan 23), present only when the transfer ran over the
   *  Faro Agent backend with delta enabled. `sent` = literal bytes that
   *  crossed the wire; `reused` = bytes sourced from the basis instead.
   *  `sent + reused` equals the total file size. Set before finalize, so it
   *  persists on done transfers. */
  delta?: { sent: number; reused: number };
  startedAt: number;
  /** Moving-average speed over the last ~10 s (Plan 24), while transferring. */
  bytesPerSec?: number;
  /** Seconds left at the current speed; absent when unknown. */
  etaSecs?: number;
  /** Parallel ranges/parts in flight (segmented transfers). */
  segments?: number;
  /** No bytes have moved for a few seconds ("not responding"). */
  stalled?: boolean;
  /** One-line note about the run, e.g. "remote changed, restarted". */
  notice?: string;
  /** Unfinished transfer restored from the last session (Plan 24): Paused,
   *  resumable once its connection is open. */
  restored?: boolean;
  /** Files carried by this one row: a folder sent as a single tar stream. */
  files?: number;
  /** Existing files a folder stream left alone (not counted in `files`). */
  kept?: number;
  /** The server kept existing files without saying how many. */
  uncounted?: boolean;
  /** The connection this row runs on. */
  profileId?: string;
  /** The strongest check a finished upload passed on the server. "sent" means
   *  the service reports no size that could be compared. */
  verified?: "sent" | "size" | "checksum";
  /** What gets a failed or canceled row moving again. "perFile": a folder
   *  stream that failed and is being sent one file at a time instead. */
  recovery?: "retry" | "replan" | "startAgain" | "perFile";
  syncOrigin?: SyncOrigin;
  /** The rows that took over from a failed folder stream. */
  replacedBy?: string[];
}

/** Live transfer-queue snapshot (Plan 17) — payload of `transfer://queue` and
 *  the return of `transfer_queue_state`. `waiting` holds the FIFO order of
 *  queued transfer ids. */
export interface TransferQueueState {
  waiting: string[];
  pausedAll: boolean;
  concurrency: number;
  throttleKbps: number;
}

/** What an encrypted backup contains (Plan 12 Phase 4). */
/** A clearable cache in Settings > Storage. */
export type CacheId = "thumbnails" | "transferResume" | "editCopies";

export interface CacheUsage {
  id: CacheId;
  bytes: number;
  items: number;
}

export interface BackupSummary {
  profiles: number;
  credentials: number;
  hasBridge: boolean;
  hasSync: boolean;
  dbBytes: number;
}

export interface DiagnosticReport {
  ok: boolean;
  steps: { label: string; ok: boolean; detail: string; elapsedMs: number }[];
}

export interface ProfileOrganization { id: string; group?: string; sortOrder?: number }

/** One side of a server list change: where servers sit, and the gateway and
 *  settings of each group it touched (null = none of its own). */
export interface Arrangement {
  profiles: ProfileOrganization[];
  gateways: Record<string, string | null>;
  folders?: Record<string, import("./serverTree").FolderInfo | null>;
}

/** A saved rail change. Undo puts `before` back while `after` still holds. */
export interface OrganizationChange { before: Arrangement; after: Arrangement }

export interface TwoWayConflict { identity: string; relative: string; revision: number; state: { local: SyncRecoveryEntry["state"] | null; remote: SyncRecoveryEntry["state"] | null } }

// ---- Server view (Plan 30) ----

/** What one host offers; decides which Server view tabs show. */
export interface HostProbe {
  os: string;
  kernel: string;
  hostname: string;
  distro: string;
  /** `/proc/stat` is readable: live metrics work. */
  proc: boolean;
  /** systemd is PID 1 and `systemctl` is on PATH. */
  systemd: boolean;
  docker: boolean;
  /** `ss` or `netstat`, whichever lists sockets here. */
  ports: "ss" | "netstat" | null;
  /** Firewall front ends present, most specific first. */
  firewall: FirewallTool[];
  /** `root`: already root. `sudo`: passwordless. `password`: sudo asks.
   *  `none`: no sudo. */
  root: "root" | "sudo" | "password" | "none";
  /** The connection logged in with a password Faro could hand to sudo. */
  hasPassword: boolean;
}

export type FirewallTool = "ufw" | "firewalld" | "nft" | "iptables";

/** How a Server view command gets root. */
export type Elevate = "none" | "sudo" | "password";

export interface IfaceRate {
  name: string;
  rxBps: number;
  txBps: number;
}

/** One chart point. Rates are null on the first sample. Sizes are bytes. */
export interface SysSample {
  sessionId: string;
  /** When Faro received it, Unix ms. */
  t: number;
  uptimeSecs: number;
  cpuPct: number | null;
  iowaitPct: number | null;
  /** Per-core busy %, empty on the first sample. */
  cores: number[];
  memTotal: number;
  memUsed: number;
  memAvailable: number;
  swapTotal: number;
  swapUsed: number;
  load: [number, number, number];
  rxBps: number | null;
  txBps: number | null;
  ifaces: IfaceRate[];
}

export interface SysEndedEvent {
  sessionId: string;
  /** True when Faro stopped the sampler itself. */
  stopped: boolean;
  reason: string | null;
}

export interface DiskRow {
  filesystem: string;
  mount: string;
  total: number;
  used: number;
  available: number;
}

export interface ServiceUnit {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
}

export type ServiceAction = "start" | "stop" | "restart" | "reload";

export interface ServiceActionResult {
  ok: boolean;
  output: string;
}

export interface ListeningPort {
  proto: string;
  address: string;
  port: number;
  /** Empty when the socket belongs to another user and we aren't root. */
  process: string;
  pid: number | null;
}

export interface PortsReport {
  ports: ListeningPort[];
  /** Set when root was asked for but the list is the plain user's view. */
  note: string | null;
}

export interface FirewallRule {
  to: string;
  action: string;
  from: string;
}

export interface FirewallReport {
  tool: string;
  /** Whether the firewall is on, when the tool says so. */
  active: boolean | null;
  summary: [string, string][];
  /** Parsed rules (ufw, firewalld). Empty for nft / iptables: read `raw`. */
  rules: FirewallRule[];
  raw: string;
  /** The command failed; `raw` holds what it said. */
  failed: boolean;
}

// ---- Live logs (Plan 31) ----

/** A batch of followed log lines. `key` names the log, e.g. `docker:<id>`. */
export interface StreamLinesEvent {
  sessionId: string;
  key: string;
  lines: string[];
  /** Lines this batch had no room for. */
  dropped: number;
}

export interface StreamEndedEvent {
  sessionId: string;
  key: string;
  /** True when Faro stopped the follow itself. */
  stopped: boolean;
  reason: string | null;
}

// ---- Docker manager (Plan 31) ----

/** How this user reaches the Docker daemon. */
export interface DockerAccess {
  /** `direct`: docker group or root. `sudo`: passwordless sudo. `needsRoot`:
   *  the socket refused us and sudo wants a password. `unavailable`: no
   *  daemon answered. */
  mode: "direct" | "sudo" | "needsRoot" | "unavailable";
  version: string;
  error: string | null;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  command: string;
  createdAt: string;
  runningFor: string;
  ports: string;
  /** `running`, `exited`, `paused`, `restarting`, `created`, `dead`. */
  state: string;
  /** Docker's own wording, e.g. `Up 2 hours (healthy)`. */
  status: string;
  networks: string[];
  /** Volume names and bind sources. */
  mounts: string[];
  /** Compose project and service, when the container has the labels. */
  project: string | null;
  service: string | null;
}

export interface DockerStats {
  id: string;
  name: string;
  cpuPct: number;
  memUsed: number;
  memLimit: number;
  netRx: number;
  netTx: number;
  blockRead: number;
  blockWrite: number;
  pids: number;
}

export interface DockerMount {
  /** `bind`, `volume`, `tmpfs`. */
  kind: string;
  source: string;
  destination: string;
  rw: boolean;
  name: string | null;
}

export interface DockerPort {
  /** `80/tcp`. */
  container: string;
  /** `0.0.0.0:8080`, or empty when exposed but not published. */
  host: string;
}

export interface DockerContainerDetail {
  id: string;
  name: string;
  image: string;
  command: string;
  created: string;
  status: string;
  health: string | null;
  startedAt: string;
  finishedAt: string;
  exitCode: number;
  restartCount: number;
  restartPolicy: string;
  /** Values can be secrets: masked until asked for. */
  env: [string, string][];
  labels: [string, string][];
  mounts: DockerMount[];
  /** Network name and the container's address on it. */
  networks: [string, string][];
  ports: DockerPort[];
}

export type DockerContainerAction =
  | "start"
  | "stop"
  | "restart"
  | "pause"
  | "unpause"
  | "kill"
  | "remove";

export interface DockerImage {
  id: string;
  repository: string;
  tag: string;
  size: number;
  createdSince: string;
  createdAt: string;
}

export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
  size: number | null;
  /** How many containers reference it, when Docker could say. */
  links: number | null;
}

export interface DockerNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
  /** `bridge`, `host`, `none`: cannot be removed. */
  builtin: boolean;
}

/** One row of `docker system df`. */
export interface DockerDiskUse {
  /** `Images`, `Containers`, `Local Volumes`, `Build Cache`. */
  kind: string;
  totalCount: string;
  active: string;
  size: string;
  reclaimable: string;
}

export type DockerResourceKind = "image" | "volume" | "network";
export type DockerPruneKind = "containers" | "images" | "volumes" | "networks";

// ---- Copy to… (Plan 34 Phase 1; mirrors src-tauri/src/copyto.rs) ----

export type CopyOverwrite = "skip" | "newer" | "always";

export interface CopyOptions {
  overwrite: CopyOverwrite;
  /** Check each destination file's size after it lands. */
  verify: boolean;
  /** A Settings › Rules rule set id to rename files on the way. */
  ruleSet?: string | null;
}

export interface CopySourceRef {
  path: string;
  isDir: boolean;
}

export type CopyItemAction = "copy" | "overwrite" | "skip";

export interface CopyItem {
  source: string;
  dest: string;
  relDest: string;
  size: number;
  action: CopyItemAction;
  renamed?: boolean;
}

export interface CopyPlan {
  destRoot: string;
  items: CopyItem[];
  directories: string[];
  filesToCopy: number;
  bytesToCopy: number;
  skipped: number;
  renamed: number;
  collisions: number;
}

export type CopyJobState = "running" | "done" | "failed" | "canceled";

export interface CopyJob {
  id: string;
  state: CopyJobState;
  sourceLabel: string;
  destLabel: string;
  total: number;
  done: number;
  failed: number;
  skipped: number;
  bytesTotal: number;
  bytesDone: number;
  current?: string;
  report?: string;
  error?: string;
}

// ---- Settings › Rules (Plan 34 Phase 5; mirrors src-tauri/src/rules.rs) ----

export type RuleKind = "rename" | "sort" | "view";

/** Which files a rule applies to. Empty fields match everything. */
export interface RuleCondition {
  /** `image`, `video`, `audio`, `document`, `archive`, `other`. */
  kinds?: string[];
  /** Glob on the file name, e.g. `*.jpg` or `IMG_*`. */
  nameGlob?: string;
  tag?: string;
  camera?: string;
  /** ISO dates (yyyy-mm-dd), inclusive. */
  takenFrom?: string;
  takenTo?: string;
  minSize?: number;
  maxSize?: number;
}

export interface RuleCleanup {
  lowercaseExt?: boolean;
  spacesTo?: string;
  stripIllegal?: boolean;
}

export interface Rule {
  id: string;
  kind: RuleKind;
  enabled: boolean;
  when: RuleCondition;
  /** rename: a file-name template (`{taken:yyyy-MM-dd}_{name}{ext}`);
   *  sort: a folder template (`{taken:yyyy}/{taken:MM}`);
   *  view: the folder name the matching files show under. */
  template: string;
  cleanup?: RuleCleanup;
  /** Value for a missing token (no date, no camera). */
  fallback?: string;
}

export interface RuleSet {
  id: string;
  name: string;
  rules: Rule[];
}

/** One sample file run through a rule set (the editor's live test). */
export interface RuleSample {
  from: string;
  to: string;
  /** View folders the file would show in. */
  views: string[];
}

// ---- Mount as folder (Plan 34 Phase 2; mirrors src-tauri/src/virtualfs/mod.rs) ----

export interface Mount {
  id: string;
  name: string;
  profileId: string;
  remoteRoot: string;
  /** Empty = the default `%USERPROFILE%\Faro\<name>`. */
  localRoot: string;
  enabled: boolean;
  /** Upload files saved in the folder back to the connection. */
  writeBack: boolean;
  /** With write-back on, also apply deletes and renames. */
  allowDeletes: boolean;
  /** Keep a searchable index (dates, camera, thumbnails). */
  index: boolean;
  /** Rule set whose view rules show as extra folders. */
  ruleSet?: string | null;
}

export interface MountView extends Mount {
  running: boolean;
  lastError?: string;
  /** Files edited or created in the folder that the connection doesn't have. */
  localChanges: string[];
}

// ---- File index + tags (Plan 34 Phases 3–4; mirrors src-tauri/src/fileindex.rs) ----

export type IndexKind = "image" | "video" | "audio" | "document" | "archive" | "other";

export interface IndexRow {
  connectionId: string;
  path: string;
  root: string;
  name: string;
  size: number;
  changeToken: string;
  kind: IndexKind;
  takenMs?: number | null;
  width?: number | null;
  height?: number | null;
  camera?: string | null;
  lens?: string | null;
  gpsLat?: number | null;
  gpsLon?: number | null;
  contentHash?: string | null;
  mtimeMs?: number | null;
  tags: string[];
}

export interface IndexQuery {
  connectionId?: string | null;
  under?: string | null;
  text?: string | null;
  kinds?: string[];
  takenFromMs?: number | null;
  takenToMs?: number | null;
  camera?: string | null;
  tag?: string | null;
  hasGps?: boolean | null;
  limit?: number;
}

export interface IndexFacets {
  cameras: string[];
  tags: string[];
  files: number;
}

export interface IndexRootView {
  connectionId: string;
  root: string;
  files: number;
  lastRunMs?: number | null;
  running: boolean;
  done: number;
  total: number;
}

export interface IndexEvent {
  connectionId: string;
  root: string;
  running: boolean;
  done: number;
  total: number;
  error?: string;
}

export interface TagsResult {
  updated: number;
  storedRemote: number;
  /** The connection can't hold tags; they're kept on this PC only. */
  localOnly: boolean;
  errors?: string[];
}

export interface RenameOp {
  from: string;
  to: string;
}
