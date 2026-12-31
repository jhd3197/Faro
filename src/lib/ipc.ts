import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export const onNativeFileDrop = (cb: (event: DragDropEvent) => void) =>
  getCurrentWebview().onDragDropEvent((event) => cb(event.payload));

export const inspectUploadPaths = (paths: string[]) =>
  invoke<Array<{ path: string; kind: "file" | "directory"; files: number; directories: number; directoryPaths: string[]; fingerprint: string; size: number }>>(
    "inspect_upload_paths", { paths });

export const verifyUploadDirectories = (sessionId: string, paths: string[]) =>
  invoke<void>("verify_upload_directories", { sessionId, paths });
import type {
  CacheId,
  CacheUsage,
  HostProbe,
  SysSample,
  SysEndedEvent,
  DiskRow,
  ServiceUnit,
  ServiceAction,
  ServiceActionResult,
  PortsReport,
  FirewallReport,
  FirewallTool,
  Elevate,
  StreamLinesEvent,
  StreamEndedEvent,
  DockerAccess,
  DockerContainer,
  DockerStats,
  DockerContainerDetail,
  DockerContainerAction,
  DockerImage,
  DockerVolume,
  DockerNetwork,
  DockerDiskUse,
  DockerResourceKind,
  DockerPruneKind,
  CopyOptions,
  CopySourceRef,
  CopyPlan,
  CopyJob,
  RuleSet,
  RuleSample,
  RenameOp,
  Mount,
  MountView,
  IndexRow,
  IndexQuery,
  IndexFacets,
  IndexRootView,
  IndexEvent,
  TagsResult,
} from "./types";
import type {
  ConnectionProfile,
  GenerateKeyRequest,
  GeneratedKey,
  SshKeyDefaults,
  DirEntry,
  DirectoryListing,
  Capabilities,
  EditErrorEvent,
  EditSavedEvent,
  EditStartedEvent,
  HostDecision,
  HostPromptEvent,
  AuthPromptEvent,
  AuthChangedEvent,
  AuthNoticeEvent,
  AccessStatus,
  CloudflaredStatus,
  ImportedConnection,
  ImportNeed,
  ImporterPaths,
  FaroImport,
  CfAccountStatus,
  CfForwardStatus,
  CfSshHostname,
  CfTunnelHealth,
  CfInvitePlan,
  CfZone,
  CfCreated,
  CfSetupState,
  CfSetupRequest,
  RootRun,
  CfLoginState,
  CfLoginRequest,
  CfLoginPlan,
  CfLoginApplyResult,
  CfLoginCa,
  CfPersonCommand,
  ExportFormat,
  ExportSummary,
  ProfilePreview,
  SessionId,
  SyncDirection,
  SyncPlan,
  DiagnosticReport,
  SyncRecoveryEntry,
  SyncStrategy,
  TerminalDataEvent,
  LocalAgent,
  OpenSession,
  LocalShell,
  PersistedSession,
  EditorFile,
  FileStamp,
  TerminalExitEvent,
  Transfer,
  TransferQueueState,
  OverwritePolicy,
  BridgeStatus,
  BridgeActivity,
  BridgeApproval,
  ApprovalDecision,
  ApprovalPolicy,
  ProfileAccess,
  AgentExecStart,
  AgentOutput,
  SavedCommand,
  Snippet,
  Skill,
  SkillRunResult,
  SkillDryRunResult,
  DiscoveredAgent,
  AgentPairResult,
  AgentHostStatus,
  CliStatus,
  CliUpdateMode,
  PathStatus,
  DeepLink,
  GrantManifest,
  GrantImportResult,
  SyncPair,
  PairView,
  VirtualFsRootStatus,
  ScanSnapshot,
  DiskScanProgress,
  DiffSnapshot,
  DiffProgress,
  DedupeSnapshot,
  DedupeProgress,
  SearchQuery,
  SearchSnapshot,
  SearchProgress,
  SearchHitBatch,
  BackupSummary,
  ProxyConfig,
  AgentInfo,
  CredentialRef,
  PasswordManagerId,
  PmField,
  PmItem,
  PmStatus,
  ManagedToolId,
  ToolStatus,
  CliToolStatus,
  CliAuth,
} from "./types";

// Typed wrappers around the Tauri command surface. The string names must match
// the #[tauri::command] handlers registered in src-tauri/src/commands.rs.

/** The user's own OAuth app for a cloud drive. The secret goes straight to the
 *  keychain on a successful authorization and is never read back. */
export interface OAuthApp {
  clientId?: string;
  clientSecret?: string;
}

/** One diagnostic request only. Omit to use the saved credential. */
export type DiagnosticCredential =
  | { kind: "apiKey"; value: string }
  | { kind: "dynamicsDelegated" };

const oauthAppArgs = (app?: OAuthApp) => ({
  clientId: app?.clientId?.trim() || null,
  clientSecret: app?.clientSecret?.trim() || null,
});

/** One path's result from `trashPaths` (Plan 38). */
export interface TrashOutcome {
  path: string;
  ok: boolean;
  restore: string | null;
  error: { kind: string; message: string } | null;
}

/** One token's result from `restoreTrashed`. */
export interface RestoreOutcome {
  token: string;
  path: string | null;
  ok: boolean;
  error: { kind: string; message: string } | null;
}

export const ipc = {
  revealLocalPath: (path: string) => invoke<void>("reveal_local_path", { path }),
  /** The local crash log (`<app data>/logs/faro.log`), or null before it opens. */
  appLogPath: () => invoke<string | null>("app_log_path"),
  /** Write a line from the UI into the local crash log. */
  appLogWrite: (level: "error" | "warn" | "info", message: string) =>
    invoke<void>("app_log_write", { level, message }),
  listProfiles: () => invoke<ConnectionProfile[]>("list_profiles"),

  saveProfile: (profile: ConnectionProfile) =>
    invoke<void>("save_profile", { profile }),

  /** Persist a manual rail order: every profile id, in display order. */
  credentialProviders: () => invoke<string[]>("credential_providers"),

  // ---- Password managers (Plan 33). No command returns a secret value. ----
  passwordManagersStatus: () => invoke<PmStatus[]>("password_managers_status"),
  /** 1Password without the app: add the account to the CLI and sign in. */
  passwordManagerOpAddAccount: (address: string, email: string, secretKey: string, password: string) =>
    invoke<void>("password_manager_op_add_account", { address, email, secretKey, password }),
  /** Bitwarden with an empty password: unlock through Bitwarden Desktop
   *  (Windows Hello / Touch ID). 1Password with none: approve in its app. */
  passwordManagerUnlock: (provider: PasswordManagerId, password: string) =>
    invoke<void>("password_manager_unlock", { provider, password }),
  /** Bitwarden: pull the vault from the server (`bw sync`). */
  passwordManagerSync: (provider: PasswordManagerId) =>
    invoke<void>("password_manager_sync", { provider }),
  passwordManagerLock: (provider: PasswordManagerId) =>
    invoke<void>("password_manager_lock", { provider }),
  passwordManagerItems: (provider: PasswordManagerId, query: string) =>
    invoke<PmItem[]>("password_manager_items", { provider, query }),
  passwordManagerFields: (provider: PasswordManagerId, itemId: string) =>
    invoke<PmField[]>("password_manager_fields", { provider, itemId }),
  /** Resolves the reference and discards the value: OK or a plain error. */
  credentialRefTest: (reference: CredentialRef) =>
    invoke<void>("credential_ref_test", { reference }),
  sshAgents: () => invoke<AgentInfo[]>("ssh_agents"),
  groupGateways: () => invoke<Record<string, string>>("group_gateways"),
  setGroupGateway: (group: string, gateway: string | null) => invoke<void>("set_group_gateway", { group, gateway }),
  organizeProfiles: (changes: import("./types").Arrangement, expected?: import("./types").Arrangement) => invoke<import("./types").OrganizationChange>("organize_profiles", { changes, expected }),
  /** What is saved about the folders of the server list, by path. */
  profileFolders: () => invoke<import("./serverTree").FolderMap>("profile_folders"),
  /** Rename a group and the groups nested in it; what is saved for them moves
   *  along. */
  renameGroup: (from: string, to: string) => invoke<import("./types").OrganizationChange>("rename_group", { from, to }),
  reorderProfiles: (ids: string[]) =>
    invoke<void>("reorder_profiles", { ids }),

  deleteProfile: (id: string) => invoke<void>("delete_profile", { id }),

  // ---- In-app SSH key generation ----

  /** Suggested `~/.ssh` dir + a non-colliding filename for a new key. */
  sshKeyDefaults: () => invoke<SshKeyDefaults>("ssh_key_defaults"),

  /** Generate a keypair, write the private key + `.pub`, return the public key. */
  generateSshKey: (req: GenerateKeyRequest) =>
    invoke<GeneratedKey>("generate_ssh_key", { req }),

  /** Derive the public-key line for an existing private key path (needs the
   *  passphrase if the key is encrypted). */
  sshPublicKeyFor: (path: string, passphrase?: string) =>
    invoke<GeneratedKey>("ssh_public_key_for", { path, passphrase }),

  connect: (profileId: string) =>
    invoke<SessionId>("connect", { profileId }),

  disconnect: (sessionId: SessionId) =>
    invoke<void>("disconnect", { sessionId }),

  /** Connect with a profile as it stands in the editor (saved or not), then
   *  disconnect. Keychain-held secrets must be set first. */
  diagnoseConnection: (profile: ConnectionProfile, credential?: DiagnosticCredential) =>
    invoke<DiagnosticReport>("diagnose_connection", { profile, credential: credential ?? null }),

  testConnection: (profile: ConnectionProfile) =>
    invoke<void>("test_connection", { profile }),

  // ---- Faro Agent (Faro-to-Faro remote control) ----

  /** Browse the LAN for faro-agentd daemons over mDNS (best-effort). */
  discoverAgents: () => invoke<DiscoveredAgent[]>("discover_agents"),

  /** This controller's own agent public key, for the pairing UI. */
  agentPublicKey: () => invoke<string>("agent_public_key"),

  /** Pair with a faro-agentd at host:port using a one-time 6-digit code.
   *  Returns the daemon's key to pin into the profile; persists nothing itself,
   *  so a failed pairing leaves no half-configured connection behind. */
  pairAgent: (host: string, port: number, code: string, proxy?: ProxyConfig) =>
    invoke<AgentPairResult>("pair_agent", { host, port, code, proxy: proxy ?? null }),

  /** Run the interactive Dropbox OAuth flow for a profile (opens the browser,
   *  catches the loopback redirect, stores tokens in the OS keychain). Resolves
   *  with the authorized account label. The editor saves the profile on success. */
  dropboxAuthorize: (profileId: string, app?: OAuthApp) =>
    invoke<{ accountLabel: string }>("dropbox_authorize", { profileId, ...oauthAppArgs(app) }),

  /** Run the interactive OneDrive OAuth flow for a profile (Microsoft Graph). */
  onedriveAuthorize: (profileId: string, app?: OAuthApp) =>
    invoke<{ accountLabel: string }>("onedrive_authorize", { profileId, ...oauthAppArgs(app) }),

  /** Run the interactive Google Drive OAuth flow for a profile. */
  gdriveAuthorize: (profileId: string, app?: OAuthApp) =>
    invoke<{ accountLabel: string }>("gdrive_authorize", { profileId, ...oauthAppArgs(app) }),

  /** Run the interactive Box OAuth flow for a profile. */
  boxAuthorize: (profileId: string, app?: OAuthApp) =>
    invoke<{ accountLabel: string }>("box_authorize", { profileId, ...oauthAppArgs(app) }),

  /** Which cloud drives have an OAuth app built into this release
   *  (`protocol -> true`). The rest need the user's own app's Client ID. */
  oauthBuiltinApps: () => invoke<Record<string, boolean>>("oauth_builtin_apps"),

  /** Run the interactive Dynamics 365 (delegated) OAuth flow for a profile —
   *  the OneDrive pattern with the org's `user_impersonation` scope. `host` is
   *  the environment URL (`{org}.crm.dynamics.com`) the editor collected. */
  dynamicsAuthorize: (profileId: string, host: string) =>
    invoke<{ accountLabel: string }>("dynamics_authorize", { profileId, host }),

  /** Open the site's "Authorize Application" page in the browser with Faro's
   *  name filled in; WordPress shows the new Application Password there for
   *  the user to paste. Resolves to the normalized site address and the link
   *  (a fallback if no browser opened). */
  wordpressAuthorize: (site: string) =>
    invoke<{ site: string; authorizeUrl: string }>("wordpress_authorize", { site }),

  // ---- Remote control: host THIS machine as a Faro Agent (Settings) ----

  /** Current state of the in-app agent host (enabled, running, policy, peers,
   *  open pairing window). */
  agentHostSetRelay: (relay: { address: string; publicKey: string } | null) => invoke<AgentHostStatus>("agent_host_set_relay", { relay }),
  agentHostStatus: () => invoke<AgentHostStatus>("agent_host_status"),

  /** Turn the host on/off; optionally set the listen port. */
  agentHostSetEnabled: (enabled: boolean, port?: number) =>
    invoke<AgentHostStatus>("agent_host_set_enabled", { enabled, port }),

  /** Open a pairing window and get the fresh 6-digit code to read aloud. */
  agentHostOpenPairing: () =>
    invoke<AgentHostStatus>("agent_host_open_pairing"),

  /** Close the pairing window early (e.g. the dialog closed). */
  agentHostClosePairing: () =>
    invoke<AgentHostStatus>("agent_host_close_pairing"),

  /** Set what paired controllers may do on THIS machine. */
  agentHostSetPolicy: (allowExec: boolean, allowWrite: boolean) =>
    invoke<AgentHostStatus>("agent_host_set_policy", { allowExec, allowWrite }),

  /** Un-pin a controller by its public key. */
  agentHostRevokePeer: (publicKey: string) =>
    invoke<AgentHostStatus>("agent_host_revoke_peer", { publicKey }),

  // Release discovery when the signed desktop update feed is unavailable.
  appUpdateRelease: () => invoke<{
    version: string;
    currentVersion: string;
    notes: string | null;
    url: string;
    newer: boolean;
  }>("app_update_release"),
  /** Release notes for every published version with `from < v <= to`, newest first. */
  appReleaseNotesSince: (from: string | null, to: string) =>
    invoke<{ version: string; notes: string | null }[]>("app_release_notes_since", { from, to }),

  // --- CLI updater (Plan 10 Phase 0c/0d): keep faro-cli in step with the app.
  cliUpdaterStatus: () => invoke<CliStatus>("cli_updater_status"),
  cliUpdaterCheck: () => invoke<CliStatus>("cli_updater_check"),
  cliUpdaterUpdate: () => invoke<CliStatus>("cli_updater_update"),
  cliUpdaterSetMode: (mode: CliUpdateMode) =>
    invoke<CliStatus>("cli_updater_set_mode", { mode }),

  // ---- Cloudflare (Plan 29): managed cloudflared + Access sign-ins ----
  cloudflaredStatus: () => invoke<CloudflaredStatus>("cloudflared_status"),
  /** Also asks GitHub for the latest release. */
  cloudflaredCheck: () => invoke<CloudflaredStatus>("cloudflared_check"),
  /** Download, verify and use Faro's own copy of the official release. */
  cloudflaredInstall: () => invoke<CloudflaredStatus>("cloudflared_install"),
  cloudflaredSetCustomPath: (path: string | null) =>
    invoke<CloudflaredStatus>("cloudflared_set_custom_path", { path }),
  cfAccessStatus: (hostname: string) => invoke<AccessStatus>("cf_access_status", { hostname }),
  /** Browser sign-in; resolves once it finishes (or fails). */
  cfAccessLogin: (hostname: string) => invoke<AccessStatus>("cf_access_login", { hostname }),

  // ---- Faro-managed tools: cloudflared, the 1Password and Bitwarden CLIs ----
  toolStatus: (id: ManagedToolId) => invoke<ToolStatus>("tool_status", { id }),
  /** Also asks the publisher for the latest release. */
  toolCheck: (id: ManagedToolId) => invoke<ToolStatus>("tool_check", { id }),
  /** Download, verify and use Faro's own copy of the official release. */
  toolInstall: (id: ManagedToolId) => invoke<ToolStatus>("tool_install", { id }),
  toolSetCustomPath: (id: ManagedToolId, path: string | null) =>
    invoke<ToolStatus>("tool_set_custom_path", { id, path }),

  // ---- CLIs page (Plan 35): account checks, sign-in, discovery ----
  /** Every CLI as last checked; runs no account checks. */
  cliStatuses: () => invoke<CliToolStatus[]>("cli_statuses"),
  /** Run one CLI's account check now. */
  cliCheck: (id: ManagedToolId) => invoke<CliToolStatus>("cli_check", { id }),
  /** Open the CLI's own login in a window; a status event follows when it closes. */
  cliSignIn: (id: ManagedToolId, account?: string) => invoke<void>("cli_sign_in", { id, account: account ?? null }),
  /** Allow (or stop) Faro using an account's login for connections. */
  cliSetAllowed: (id: ManagedToolId, account: string, allowed: boolean) =>
    invoke<CliToolStatus>("cli_set_allowed", { id, account, allowed }),
  /** Servers, buckets or portals an account reaches, as import previews. */
  cliDiscover: (id: ManagedToolId, account?: string) =>
    invoke<ProfilePreview[]>("cli_discover", { id, account: account ?? null }),
  /** Fetch and drop a credential for the editor's Test button. */
  cliAuthTest: (auth: CliAuth) => invoke<string>("cli_auth_test", { auth }),

  // ---- One-click "Add faro-cli to PATH" (Plan 16 Phase 4): per-user, no admin.
  pathStatus: () => invoke<PathStatus>("path_status"),
  pathAdd: () => invoke<PathStatus>("path_add"),
  pathRemove: () => invoke<PathStatus>("path_remove"),

  listDirectory: (sessionId: SessionId, path: string) =>
    invoke<DirEntry[]>("list_directory", { sessionId, path }),
  browseDirectory: (sessionId: SessionId, path: string) =>
    invoke<DirectoryListing>("browse_directory", { sessionId, path }),

  capabilities: (sessionId: SessionId) =>
    invoke<Capabilities>("capabilities", { sessionId }),
  // Absolute form of a relative remote path ("." / ".."). SFTP only.
  resolvePath: (sessionId: SessionId, path: string) =>
    invoke<string>("resolve_path", { sessionId, path }),

  // Base64 of a small local file, for image thumbnails in the grid view.
  readFilePreview: (sessionId: SessionId, path: string) =>
    invoke<string>("read_file_preview", { sessionId, path }),
  /** First `maxBytes` (capped at 256 KiB) of a file, base64 — any backend. */
  readFileHead: (sessionId: SessionId, path: string, maxBytes: number) =>
    invoke<string>("read_file_head", { sessionId, path, maxBytes }),

  // Base64 of a Rust-decoded+downscaled thumbnail for a remote (or local) image
  // (Plan 13 Phase 1). `signal` is the file's change token (an object-store ETag
  // or "size:mtime") — it keys the disk cache so edits invalidate. Rejects for
  // oversized/undecodable/unsupported files; the adapter maps that to "no
  // preview" → the type icon.
  previewThumbnail: (
    sessionId: SessionId,
    path: string,
    fileSize: number,
    signal: string
  ) => invoke<string>("preview_thumbnail", { sessionId, path, fileSize, signal }),

  // Settings > Storage: size of each clearable cache, and clearing one
  // (returns its size afterwards).
  cacheUsage: () => invoke<CacheUsage[]>("cache_usage"),
  cacheClear: (id: CacheId) => invoke<CacheUsage>("cache_clear", { id }),

  /** `shell` (a local profile id) and `cwd` apply to the local machine only. */
  openTerminal: (
    sessionId: SessionId,
    cols: number,
    rows: number,
    opts?: { shell?: string; cwd?: string; persistName?: string; scrollback?: number }
  ) =>
    invoke<string>("open_terminal", {
      sessionId,
      cols,
      rows,
      shell: opts?.shell ?? null,
      cwd: opts?.cwd ?? null,
      persistName: opts?.persistName ?? null,
      scrollback: opts?.scrollback ?? null,
    }),

  /** Faro's tmux sessions on a connection's host. */
  terminalPersistList: (sessionId: SessionId) =>
    invoke<PersistedSession[]>("terminal_persist_list", { sessionId }),
  /** End one of them. */
  terminalPersistKill: (sessionId: SessionId, name: string) =>
    invoke<void>("terminal_persist_kill", { sessionId, name }),

  /** Save a pasted image (base64) where the session's shell runs; returns
   *  the path to type. */
  terminalPasteImage: (sessionId: SessionId, data: string, ext: string) =>
    invoke<string>("terminal_paste_image", { sessionId, data, ext }),

  /** Write base64-encoded bytes to a local path picked in a save dialog. */
  writeBase64File: (path: string, data: string) =>
    invoke<void>("write_base64_file", { path, data }),

  /** Write text to a local path picked in a save dialog. */
  writeTextFile: (path: string, contents: string) =>
    invoke<void>("write_text_file", { path, contents }),

  /** Shells installed on this machine, the default first. */
  listLocalShells: () => invoke<LocalShell[]>("list_local_shells"),

  /** AI agent CLIs on this machine, installed or not. */
  listLocalAgents: () => invoke<LocalAgent[]>("list_local_agents"),
  /** What an installed agent prints for `--help`. */
  localAgentHelp: (agent: string) => invoke<string>("local_agent_help", { agent }),
  /** Open connections, for a window without the app's connection list. */
  listOpenSessions: () => invoke<OpenSession[]>("list_open_sessions"),

  terminalWrite: (terminalId: string, data: string) =>
    invoke<void>("terminal_write", { terminalId, data }),

  terminalResize: (terminalId: string, cols: number, rows: number) =>
    invoke<void>("terminal_resize", { terminalId, cols, rows }),

  /** `endSession: false` leaves a persistent pane's shell running on the
   *  host (the connection is closing, not the pane). */
  closeTerminal: (terminalId: string, endSession = true) =>
    invoke<void>("close_terminal", { terminalId, endSession }),

  // ---- Command snippets (Plan 11 Phase 4) ----
  // Every mutation returns the full, re-ordered list (most-used first).
  snippetList: () => invoke<Snippet[]>("snippet_list"),
  snippetSave: (snippet: Snippet) =>
    invoke<Snippet[]>("snippet_save", { snippet }),
  snippetDelete: (id: string) => invoke<Snippet[]>("snippet_delete", { id }),
  /** Record one insertion so the snippet floats up the ordering. */
  snippetRun: (id: string) => invoke<Snippet[]>("snippet_run", { id }),

  startDownload: (
    sessionId: SessionId,
    remotePath: string,
    localDir: string,
    overwritePolicy?: OverwritePolicy
  ) =>
    invoke<string>("start_download", {
      sessionId,
      remotePath,
      localDir,
      overwritePolicy,
    }),

  startUpload: (
    sessionId: SessionId,
    localPath: string,
    remoteDir: string,
    overwritePolicy?: OverwritePolicy,
    expectedFingerprint?: string
  ) =>
    invoke<string>("start_upload", {
      sessionId,
      localPath,
      remoteDir,
      overwritePolicy,
      expectedFingerprint,
    }),

  cancelTransfer: (transferId: string) =>
    invoke<void>("cancel_transfer", { transferId }),

  listTransfers: () => invoke<Transfer[]>("list_transfers"),

  transferForgetFinished: (transferIds: string[]) =>
    invoke<void>("transfer_forget_finished", { transferIds }),

  transferPause: (transferId: string) =>
    invoke<void>("transfer_pause", { transferId }),

  transferResume: (transferId: string) =>
    invoke<void>("transfer_resume", { transferId }),

  transferRetry: (transferId: string) =>
    invoke<void>("transfer_retry", { transferId }),

  transferMove: (transferId: string, direction: "up" | "down") =>
    invoke<void>("transfer_move", { transferId, direction }),

  transferPauseAll: () => invoke<void>("transfer_pause_all"),

  transferResumeAll: () => invoke<void>("transfer_resume_all"),

  transferSetConcurrency: (count: number) =>
    invoke<void>("transfer_set_concurrency", { count }),

  transferSetThrottle: (kbps: number) =>
    invoke<void>("transfer_set_throttle", { kbps }),

  transferSetDeltaSync: (enabled: boolean) =>
    invoke<void>("transfer_set_delta_sync", { enabled }),

  /** Max parallel ranges/parts per file; 0 = auto (Plan 24). */
  transferSetSegments: (count: number) =>
    invoke<void>("transfer_set_segments", { count }),

  /** Send folders of many small files over SSH as one tar stream. */
  transferSetTarFolders: (enabled: boolean) =>
    invoke<void>("transfer_set_tar_folders", { enabled }),
  transferSetVerify: (enabled: boolean) =>
    invoke<void>("transfer_set_verify", { enabled }),

  transferQueueState: () => invoke<TransferQueueState>("transfer_queue_state"),

  startDirectoryDownload: (
    sessionId: SessionId,
    remoteDir: string,
    localDir: string,
    overwritePolicy?: OverwritePolicy
  ) =>
    invoke<string[]>("start_directory_download", {
      sessionId,
      remoteDir,
      localDir,
      overwritePolicy,
    }),

  startDirectoryUpload: (
    sessionId: SessionId,
    localDir: string,
    remoteDir: string,
    overwritePolicy?: OverwritePolicy,
    expectedFingerprint?: string
  ) =>
    invoke<string[]>("start_directory_upload", {
      sessionId,
      localDir,
      remoteDir,
      overwritePolicy,
      expectedFingerprint,
    }),

  renamePath: (sessionId: SessionId, from: string, to: string) =>
    invoke<void>("rename_path", { sessionId, from, to }),

  // Rename that refuses when `to` exists (undo / redo, Plan 38).
  renamePathNoReplace: (sessionId: SessionId, from: string, to: string) =>
    invoke<void>("rename_path", { sessionId, from, to, noReplace: true }),

  // Move local paths to the Recycle Bin / Trash, each on its own. `restore`
  // is a token for restoreTrashed (null when it can't be put back).
  trashPaths: (sessionId: SessionId, paths: string[]) =>
    invoke<TrashOutcome[]>("trash_paths", { sessionId, paths }),

  restoreTrashed: (tokens: string[]) =>
    invoke<RestoreOutcome[]>("restore_trashed", { tokens }),

  deletePath: (sessionId: SessionId, path: string, recursive: boolean) =>
    invoke<void>("delete_path", { sessionId, path, recursive }),

  createDirectory: (sessionId: SessionId, path: string) =>
    invoke<void>("create_directory", { sessionId, path }),

  chmodPath: (sessionId: SessionId, path: string, mode: number) =>
    invoke<void>("chmod_path", { sessionId, path, mode }),

  // Copy a file/folder alongside the original; backend picks a free name.
  duplicatePath: (sessionId: SessionId, path: string) =>
    invoke<string>("duplicate_path", { sessionId, path }),

  // Copy a file/folder to exactly `to` on the same connection (Paste after
  // Copy). Refuses to overwrite or to copy a folder into itself.
  copyPath: (sessionId: SessionId, from: string, to: string) =>
    invoke<void>("copy_path", { sessionId, from, to }),

  // Build a tar.gz/zip of a remote dir on the server, then download it. Returns
  // the resulting transfer id (the archive shows in the transfers panel).
  startArchiveDownload: (
    sessionId: SessionId,
    remotePath: string,
    format: "tar.gz" | "zip"
  ) =>
    invoke<string>("start_archive_download", {
      sessionId,
      remotePath,
      format,
    }),

  // Pack sibling items into a new archive in their folder (server-side over
  // SSH). Returns the archive path.
  compressPaths: (
    sessionId: SessionId,
    paths: string[],
    archiveName: string,
    format: "zip" | "tar.gz" | "tar" | "7z"
  ) =>
    invoke<string>("compress_paths", { sessionId, paths, archiveName, format }),

  // Unpack an archive; no destination means a new folder named after it.
  // Existing files are kept. Returns the destination folder.
  extractArchive: (sessionId: SessionId, path: string, destination?: string) =>
    invoke<string>("extract_archive", { sessionId, path, destination: destination ?? null }),

  pathOwnership: (sessionId: SessionId, path: string) =>
    invoke<{ owner: string; group: string }>("path_ownership", { sessionId, path }),

  chownPath: (sessionId: SessionId, path: string, owner: string, group: string, recursive: boolean) =>
    invoke<void>("chown_path", { sessionId, path, owner, group, recursive }),

  respondToHostPrompt: (requestId: string, decision: HostDecision) =>
    invoke<void>("respond_to_host_prompt", { requestId, decision }),

  // Answer a keyboard-interactive auth prompt; pass null to cancel (aborts connect).
  respondToAuthPrompt: (requestId: string, responses: string[] | null) =>
    invoke<void>("respond_to_auth_prompt", { requestId, responses }),

  importerDefaultPaths: () => invoke<ImporterPaths>("importer_default_paths"),

  importOpenssh: (path?: string) =>
    invoke<ProfilePreview[]>("import_openssh", { path }),

  importFilezilla: (path?: string) =>
    invoke<ProfilePreview[]>("import_filezilla", { path }),

  importPutty: () => invoke<ProfilePreview[]>("import_putty"),

  saveImportedProfiles: (previews: ProfilePreview[]) =>
    invoke<ImportedConnection[]>("save_imported_profiles", { previews }),
  /** What each saved connection still lacks before it can connect. */
  connectionNeeds: (ids: string[]) =>
    invoke<Record<string, ImportNeed[]>>("connection_needs", { ids }),

  // ---- Cloudflare account (issue #57) ----
  cfAccountStatus: () => invoke<CfAccountStatus>("cf_account_status"),
  cfAccountConnect: (token: string, accountId?: string) =>
    invoke<CfAccountStatus>("cf_account_connect", { token, accountId }),
  cfAccountDisconnect: () => invoke<void>("cf_account_disconnect"),
  cfAccountHostnames: () => invoke<CfSshHostname[]>("cf_account_hostnames"),
  cfAccountCreateServiceToken: () => invoke<CfAccountStatus>("cf_account_create_service_token"),
  cfAccountDeleteServiceToken: () => invoke<CfAccountStatus>("cf_account_delete_service_token"),
  cfAccountZones: () => invoke<CfZone[]>("cf_account_zones"),
  /** Named Access TCP forwards and whether each is listening. */
  cfForwardsStatus: () => invoke<CfForwardStatus[]>("cf_forwards_status"),
  cfForwardStart: (profileId: string, name: string) =>
    invoke<CfForwardStatus>("cf_forward_start", { profileId, name }),
  cfForwardStop: (profileId: string, name: string) =>
    invoke<void>("cf_forward_stop", { profileId, name }),
  /** Start a web-panel forward if needed and open it in the browser. */
  cfForwardOpen: (profileId: string, name: string) =>
    invoke<void>("cf_forward_open", { profileId, name }),
  /** The Cloudflare side of moving a server behind Cloudflare. */
  cfSetupCloudflare: (profileId: string, request: CfSetupRequest) =>
    invoke<CfSetupState>("cf_setup_cloudflare", { profileId, request }),
  cfTunnelStatus: (tunnelId: string) => invoke<CfTunnelHealth>("cf_tunnel_status", { tunnelId }),
  /** Delete what a setup created; returns what couldn't be deleted. */
  cfSetupUndo: (created: CfCreated[]) => invoke<string[]>("cf_setup_undo", { created }),
  /** Which of `ports` on `host` answer from this machine. */
  checkOpenPorts: (host: string, ports: number[]) => invoke<number[]>("check_open_ports", { host, ports }),
  /** Who a Cloudflare connection's Access application lets in. */
  cfAccessPeople: (profileId: string) => invoke<string[]>("cf_access_people", { profileId }),
  /** Invite (`add`) or remove `email`: Access policy now, root command back. */
  cfInvite: (profileId: string, email: string, add: boolean) =>
    invoke<CfInvitePlan>("cf_invite", { profileId, email, add }),
  /** Run a root command on a live SSH session: as root, sudo -n, or sudo with `password`. */
  sshRunAsRoot: (sessionId: string, script: string, password?: string) =>
    invoke<RootRun>("ssh_run_as_root", { sessionId, script, password }),
  /** Cloudflare login on the server behind an admin's live session. */
  cfLoginState: (sessionId: string, user: string) => invoke<CfLoginState>("cf_login_state", { sessionId, user }),
  /** Build a change against the server as it is now; nothing runs. */
  cfLoginPlan: (sessionId: string, request: CfLoginRequest) =>
    invoke<CfLoginPlan>("cf_login_plan", { sessionId, request }),
  /** Run a seen plan; `testProfile` is tried with Cloudflare sign-in after, and a failure restores. */
  cfLoginApply: (sessionId: string, plan: CfLoginPlan, testProfile: ConnectionProfile | null, password?: string) =>
    invoke<CfLoginApplyResult>("cf_login_apply", { sessionId, plan, testProfile, password }),
  /** The root command that adds (or removes) one person on a user's list. */
  cfLoginPersonCommand: (user: string, person: string, add: boolean) =>
    invoke<CfPersonCommand>("cf_login_person_command", { user, person, add }),
  /** The Access application's SSH CA key, through the API when an account is connected. */
  cfLoginCa: (hostname: string) => invoke<CfLoginCa>("cf_login_ca", { hostname }),

  /** Read a `.faro` connections file; an encrypted one needs `passphrase`. */
  importFaroFile: (path: string, passphrase?: string) =>
    invoke<FaroImport>("import_faro_file", { path, passphrase }),

  /** Write connections (and their jump hosts) as a `.faro` file or an
   *  OpenSSH config. Secrets only with `includeSecrets`, encrypted. */
  exportConnections: (args: {
    ids: string[];
    path: string;
    format: ExportFormat;
    includeSecrets: boolean;
    passphrase?: string;
  }) => invoke<ExportSummary>("export_connections", args),

  // ---- Access grants (faro://grant; docs/grant-links.md) ----
  /** Fetch the manifest a grant token offers (before consent). */
  fetchGrantManifest: (issuer: string, token: string) =>
    invoke<GrantManifest>("fetch_grant_manifest", { issuer, token }),

  /** After consent: generate a key, upload the public half, import the
   *  granted servers as ordinary profiles. */
  acceptGrant: (issuer: string, token: string, manifest: GrantManifest) =>
    invoke<GrantImportResult>("accept_grant", { issuer, token, manifest }),

  syncPlan: (
    sessionId: SessionId,
    localPath: string,
    remotePath: string,
    direction: SyncDirection,
    strategy: SyncStrategy
  ) =>
    invoke<SyncPlan>("sync_plan", {
      sessionId,
      localPath,
      remotePath,
      direction,
      strategy,
    }),

  syncExecute: (sessionId: SessionId, plan: SyncPlan) =>
    invoke<string[]>("sync_execute", { sessionId, plan }),

  folderSyncConflicts: (pairId: string) => invoke<import("./types").TwoWayConflict[]>("folder_sync_conflicts", { pairId }),
  /** Both versions of a conflicting text file; null for a deleted side. */
  folderSyncCompare: (pairId: string, relative: string) =>
    invoke<{ local: string | null; remote: string | null }>("folder_sync_compare", { pairId, relative }),
  folderSyncResolve: (pairId: string, conflict: import("./types").TwoWayConflict, local: boolean) => invoke<void>("folder_sync_resolve", { pairId, conflict, local }),
  syncRecoveryPurge: (sessionId: SessionId, root: string, local: boolean, staging: boolean, days: number, entries: SyncRecoveryEntry[]) => invoke<number>("sync_recovery_purge", { sessionId, root, local, staging, days, entries }),
  syncRecoveryList: (sessionId: SessionId, root: string, local: boolean, staging = false) =>
    invoke<SyncRecoveryEntry[]>("sync_recovery_list", { sessionId, root, local, staging }),
  syncRecoveryRestore: (sessionId: SessionId, root: string, local: boolean, entry: SyncRecoveryEntry) =>
    invoke<string>("sync_recovery_restore", { sessionId, root, local, entry }),

  startEdit: (sessionId: SessionId, remotePath: string, editor?: string) =>
    invoke<EditStartedEvent>("start_edit", { sessionId, remotePath, editor }),

  retryEdit: (editId: string) => invoke<void>("retry_edit", { editId }),

  /** An unsent revision stays open until retried or explicitly discarded. */
  stopEdit: (editId: string, discard?: string) =>
    invoke<string | null>("stop_edit", { editId, discard }),

  // ---- Built-in editor and image viewer (Plan 37 Phase 3) ----
  /** Read a UTF-8 text file (up to 5 MB) and the stamp of the version read. */
  editorRead: (sessionId: SessionId, path: string) =>
    invoke<EditorFile>("editor_read", { sessionId, path }),
  /** Save. Rejects with kind `conflict` when the file is no longer the
   *  version `expected` describes, unless `force`. */
  editorWrite: (
    sessionId: SessionId,
    path: string,
    text: string,
    expected: FileStamp | null,
    force = false
  ) => invoke<FileStamp | null>("editor_write", { sessionId, path, text, expected, force }),
  /** A whole image file (up to 25 MB), base64-encoded. */
  readImageFile: (sessionId: SessionId, path: string) =>
    invoke<string>("read_image_file", { sessionId, path }),

  // Agent Bridge
  bridgeStart: () => invoke<BridgeStatus>("bridge_start"),
  bridgeStop: () => invoke<BridgeStatus>("bridge_stop"),
  bridgeSetEnabled: (enabled: boolean) =>
    invoke<BridgeStatus>("bridge_set_enabled", { enabled }),
  bridgeSetPort: (port: number) => invoke<BridgeStatus>("bridge_set_port", { port }),
  bridgeRegenerateToken: () => invoke<BridgeStatus>("bridge_regenerate_token"),
  bridgeStatus: () => invoke<BridgeStatus>("bridge_status"),
  bridgeSetSessionAccess: (sessionId: SessionId, enabled: boolean) =>
    invoke<BridgeStatus>("bridge_set_session_access", { sessionId, enabled }),
  bridgeSetDirectCli: (enabled: boolean) =>
    invoke<BridgeStatus>("bridge_set_direct_cli", { enabled }),
  bridgeSetPolicy: (policy: ApprovalPolicy) =>
    invoke<BridgeStatus>("bridge_set_policy", { policy }),
  bridgeSetProfileAccess: (profileId: string, access: ProfileAccess) =>
    invoke<BridgeStatus>("bridge_set_profile_access", { profileId, access }),
  bridgeSetActiveSession: (sessionId: SessionId | null) =>
    invoke<void>("bridge_set_active_session", { sessionId }),
  bridgeRegisterMcp: (url: string, token: string) =>
    invoke<string>("bridge_register_mcp", { url, token }),
  // ---- Service credentials (Plan 12 Phase 1) ----
  // Secrets never cross IPC as readable values: the frontend writes (one-way)
  // and asks whether one exists, but never reads the value back. Rust fetches
  // it from the OS keychain at the point of use.
  /** Store (or clear, if `value` is "") a service credential by purpose. */
  setApiKey: (purpose: string, value: string) =>
    invoke<void>("set_api_key", { purpose, value }),
  /** Whether a credential exists for `purpose` (for the Set/••••/Clear UI). */
  apiKeyStatus: (purpose: string) =>
    invoke<boolean>("api_key_status", { purpose }),

  /** Open an http(s) link in the system browser (`window.open` can't). */
  openExternalUrl: (url: string) =>
    invoke<void>("open_external_url", { url }),

  // ---- Settings (Plan 12 Phase 2): faro.db is the source of truth ----
  /** Every setting as `key -> raw JSON value`. */
  settingsGetAll: () =>
    invoke<Record<string, string>>("settings_get_all"),
  /** One setting's raw JSON value; null when never set. */
  settingsGet: (key: string) => invoke<string | null>("settings_get", { key }),
  /** Upsert one setting (`value` is a JSON-stringified value). */
  settingsSet: (key: string, value: string) =>
    invoke<void>("settings_set", { key, value }),
  /** Delete one setting row (reset-to-default, e.g. clearing a shortcut override). */
  settingsDelete: (key: string) =>
    invoke<void>("settings_delete", { key }),
  /** Bulk-upsert (the one-time localStorage import). */
  settingsSetAll: (values: Record<string, string>) =>
    invoke<void>("settings_set_all", { values }),
  /** Whether saved passwords go to the OS keychain here, and which ones an
   *  older version left readable in profiles.json. */
  profilePasswordStorage: () =>
    invoke<{ keychain: boolean; exposed: string[] }>("profile_password_storage"),
  removeExposedPasswords: () => invoke<void>("remove_exposed_passwords"),
  /** Profiles whose keychain secret couldn't be read at launch. */
  profileKeychainWarnings: () => invoke<string[]>("profile_keychain_warnings"),

  // ---- Encrypted backup / restore (Plan 12 Phase 4) ----
  /** Write an encrypted backup to `path`, protected by `password`. */
  backupExport: (path: string, password: string) =>
    invoke<BackupSummary>("backup_export", { path, password }),
  /** Decrypt + report what's inside a backup, without applying it. */
  backupInspect: (path: string, password: string) =>
    invoke<BackupSummary>("backup_inspect", { path, password }),
  /** Restore a backup (staged for next launch; credentials injected now). */
  backupImport: (path: string, password: string) =>
    invoke<BackupSummary>("backup_import", { path, password }),

  respondToBridgeApproval: (requestId: string, decision: ApprovalDecision) =>
    invoke<void>("respond_to_bridge_approval", { requestId, decision }),
  bridgeActivity: () => invoke<BridgeActivity[]>("bridge_activity"),
  bridgeClearActivity: () => invoke<void>("bridge_clear_activity"),
  // Saved commands (pre-approved; managed only here, never over the bridge).
  bridgeListCommands: () => invoke<SavedCommand[]>("bridge_list_commands"),
  bridgeSaveCommand: (command: SavedCommand) =>
    invoke<SavedCommand[]>("bridge_save_command", { command }),
  bridgeDeleteCommand: (id: string) =>
    invoke<SavedCommand[]>("bridge_delete_command", { id }),
  // Skills (Plan 8): fleet automations. Hand-authored skills are born approved;
  // AI proposals are approved via bridgeApproveSkill before they can run.
  bridgeListSkills: () => invoke<Skill[]>("bridge_list_skills"),
  bridgeSaveSkill: (skill: Skill) => invoke<Skill[]>("bridge_save_skill", { skill }),
  bridgeDeleteSkill: (id: string) => invoke<Skill[]>("bridge_delete_skill", { id }),
  bridgeApproveSkill: (id: string) => invoke<Skill[]>("bridge_approve_skill", { id }),
  bridgeRunSkill: (
    name: string,
    params: Record<string, string>,
    targets: string[] | null,
    dryRun: boolean,
  ) =>
    invoke<SkillRunResult | SkillDryRunResult>("bridge_run_skill", {
      name,
      params,
      targets,
      dryRun,
    }),
  // Write the agent console text to disk (Downloads) and return the saved path.
  exportAgentLog: (content: string, name: string) =>
    invoke<string>("export_agent_log", { content, name }),

  // ---- Folder Sync (continuous watched sync pairs) ----
  // Every command returns the full, updated list of pairs.
  folderSyncList: () => invoke<PairView[]>("foldersync_list"),
  folderSyncUpsert: (pair: SyncPair) =>
    invoke<PairView[]>("foldersync_upsert", { pair }),
  folderSyncRemove: (id: string) =>
    invoke<PairView[]>("foldersync_remove", { id }),
  folderSyncSetEnabled: (id: string, enabled: boolean) =>
    invoke<PairView[]>("foldersync_set_enabled", { id, enabled }),
  folderSyncSyncNow: (id: string, workerId?: string) =>
    invoke<PairView[]>("foldersync_sync_now", { id, workerId }),

  // ---- Copy to… between connections (Plan 34) ----
  /** Scan and plan without copying. `sourceSessionId` may be the local pane. */
  copyToPlan: (sourceSessionId: SessionId, sources: CopySourceRef[], destProfileId: string, destDir: string, options: CopyOptions) =>
    invoke<CopyPlan>("copyto_plan", { sourceSessionId, sources, destProfileId, destDir, options }),
  /** Re-plan and run in the background; returns the job id. */
  copyToStart: (sourceSessionId: SessionId, sources: CopySourceRef[], destProfileId: string, destDir: string, options: CopyOptions) =>
    invoke<string>("copyto_start", { sourceSessionId, sources, destProfileId, destDir, options }),
  copyToJobs: () => invoke<CopyJob[]>("copyto_jobs"),
  copyToCancel: (id: string) => invoke<void>("copyto_cancel", { id }),
  /** Forget finished jobs. */
  copyToClear: () => invoke<void>("copyto_clear"),

  // ---- File index + tags (Plan 34) ----
  /** Index a folder now and keep it indexed. */
  indexStart: (sessionId: SessionId, path: string) => invoke<void>("index_start", { sessionId, path }),
  indexRoots: () => invoke<IndexRootView[]>("index_roots"),
  indexRefresh: (connectionId: string, root: string) => invoke<void>("index_refresh", { connectionId, root }),
  /** Stop indexing a folder and drop what was learned about it. */
  indexForget: (connectionId: string, root: string) => invoke<void>("index_forget", { connectionId, root }),
  indexSearch: (query: IndexQuery) => invoke<IndexRow[]>("index_search", { query }),
  indexFacets: (connectionId?: string | null) => invoke<IndexFacets>("index_facets", { connectionId: connectionId ?? null }),
  /** Base64 PNG thumbnail of an indexed image. */
  indexThumbnail: (connectionId: string, path: string) => invoke<string>("index_thumbnail", { connectionId, path }),
  tagsApply: (connectionId: string, paths: string[], add: string[], remove: string[]) =>
    invoke<TagsResult>("tags_apply", { connectionId, paths, add, remove }),
  tagsGet: (connectionId: string, path: string) => invoke<string[]>("tags_get", { connectionId, path }),
  /** The saved connection (profile id) behind a live session. */
  connectionOfSession: (sessionId: SessionId) => invoke<string>("connection_of_session", { sessionId }),

  // ---- Settings › Rules (Plan 34) ----
  rulesList: () => invoke<RuleSet[]>("rules_list"),
  /** Add or replace a rule set; returns every set. */
  rulesSave: (set: RuleSet) => invoke<RuleSet[]>("rules_save", { set }),
  rulesDelete: (id: string) => invoke<RuleSet[]>("rules_delete", { id }),
  /** Run `set` (unsaved edits included) over sample files from a folder. */
  rulesTest: (set: RuleSet, sessionId: SessionId, path: string) =>
    invoke<RuleSample[]>("rules_test", { set, sessionId, path }),
  /** Renames that would bring a folder in line with a rule set. */
  rulesPlanInPlace: (setId: string, sessionId: SessionId, path: string) =>
    invoke<RenameOp[]>("rules_plan_in_place", { setId, sessionId, path }),
  rulesApplyInPlace: (setId: string, sessionId: SessionId, path: string) =>
    invoke<{ renamed: number; errors?: string[] }>("rules_apply_in_place", { setId, sessionId, path }),
  /** Indexed files grouped into a rule set's view folders. */
  rulesViews: (setId: string, connectionId?: string | null) =>
    invoke<Record<string, IndexRow[]>>("rules_views", { setId, connectionId: connectionId ?? null }),

  // ---- On-demand virtual folders (Plan 9) ----
  /** Whether on-demand placeholders are available (Windows + `virtualfs` build). */
  virtualFsSupported: () => invoke<boolean>("virtualfs_supported"),
  /** Live status of every registered on-demand sync root. */
  virtualFsStatus: () => invoke<VirtualFsRootStatus[]>("virtualfs_status"),
  /** Explorer-style "free up space": dehydrate a pair's hydrated files back to
   *  placeholders. Returns the count dehydrated. */
  virtualFsFreeUpSpace: (pairId: string) =>
    invoke<number>("virtualfs_free_up_space", { pairId }),
  // Mount as folder (Plan 34): each returns every mount.
  mounts: () => invoke<MountView[]>("virtualfs_mounts"),
  mountSave: (mount: Mount) => invoke<MountView[]>("virtualfs_mount_save", { mount }),
  mountRemove: (id: string) => invoke<MountView[]>("virtualfs_mount_remove", { id }),
  mountSetEnabled: (id: string, enabled: boolean) =>
    invoke<MountView[]>("virtualfs_mount_set_enabled", { id, enabled }),
  /** The folder a new mount named `name` uses by default. */
  mountDefaultRoot: (name: string) => invoke<string>("virtualfs_default_mount_root", { name }),

  // ---- Disk Usage Explorer ----
  /** Kick off a recursive size scan of `path` on a session; returns a scan id. */
  diskScanStart: (sessionId: SessionId, path: string) =>
    invoke<string>("diskscan_start", { sessionId, path }),
  /** Full snapshot including the aggregated tree (present once done). */
  diskScanTree: (scanId: string) =>
    invoke<ScanSnapshot>("diskscan_tree", { scanId }),
  diskScanCancel: (scanId: string) =>
    invoke<void>("diskscan_cancel", { scanId }),
  /** Drop a finished scan from the backend (tab closed). */
  diskScanForget: (scanId: string) =>
    invoke<void>("diskscan_forget", { scanId }),

  // ---- Server view (Plan 30) ----
  /** What this host offers (Linux? systemd? which firewall?). One exec. */
  sysmonProbe: (sessionId: SessionId) =>
    invoke<HostProbe>("sysmon_probe", { sessionId }),
  /** Start (or restart) the metrics sampler; samples arrive as events. */
  sysmonStart: (sessionId: SessionId, intervalMs?: number) =>
    invoke<void>("sysmon_start", { sessionId, intervalMs }),
  sysmonStop: (sessionId: SessionId) =>
    invoke<void>("sysmon_stop", { sessionId }),
  sysmonDisks: (sessionId: SessionId) =>
    invoke<DiskRow[]>("sysmon_disks", { sessionId }),
  sysmonServices: (sessionId: SessionId) =>
    invoke<ServiceUnit[]>("sysmon_services", { sessionId }),
  sysmonServiceAction: (
    sessionId: SessionId,
    unit: string,
    action: ServiceAction,
    elevate: Elevate
  ) =>
    invoke<ServiceActionResult>("sysmon_service_action", {
      sessionId,
      unit,
      action,
      elevate,
    }),
  sysmonServiceLogs: (
    sessionId: SessionId,
    unit: string,
    elevate: Elevate,
    lines?: number
  ) =>
    invoke<string>("sysmon_service_logs", { sessionId, unit, lines, elevate }),
  sysmonPorts: (sessionId: SessionId, tool: "ss" | "netstat", elevate: Elevate) =>
    invoke<PortsReport>("sysmon_ports", { sessionId, tool, elevate }),
  sysmonFirewall: (sessionId: SessionId, tool: FirewallTool, elevate: Elevate) =>
    invoke<FirewallReport>("sysmon_firewall", { sessionId, tool, elevate }),
  /** Follow a unit's journal; lines arrive as stream events keyed `unit:<name>`. */
  sysmonServiceLogsFollow: (sessionId: SessionId, unit: string, elevate: Elevate) =>
    invoke<void>("sysmon_service_logs_follow", { sessionId, unit, elevate }),

  // ---- Live logs (Plan 31) ----
  /** Stop the followed log `key`; a no-op if the session moved on to another. */
  followStop: (sessionId: SessionId, key: string) =>
    invoke<void>("follow_stop", { sessionId, key }),

  // ---- Docker manager (Plan 31) ----
  dockerAccess: (sessionId: SessionId) =>
    invoke<DockerAccess>("docker_access", { sessionId }),
  dockerContainers: (sessionId: SessionId, elevate: Elevate) =>
    invoke<DockerContainer[]>("docker_containers", { sessionId, elevate }),
  dockerStats: (sessionId: SessionId, elevate: Elevate) =>
    invoke<DockerStats[]>("docker_stats", { sessionId, elevate }),
  dockerInspect: (sessionId: SessionId, id: string, elevate: Elevate) =>
    invoke<DockerContainerDetail>("docker_inspect", { sessionId, id, elevate }),
  dockerContainerAction: (
    sessionId: SessionId,
    id: string,
    action: DockerContainerAction,
    elevate: Elevate
  ) =>
    invoke<ServiceActionResult>("docker_container_action", {
      sessionId,
      id,
      action,
      elevate,
    }),
  /** Follow a container's log; lines arrive as stream events keyed `docker:<id>`. */
  dockerLogsStart: (sessionId: SessionId, id: string, elevate: Elevate, tail?: number) =>
    invoke<void>("docker_logs_start", { sessionId, id, tail, elevate }),
  dockerLogsTail: (sessionId: SessionId, id: string, elevate: Elevate, tail?: number) =>
    invoke<string>("docker_logs_tail", { sessionId, id, tail, elevate }),
  dockerImages: (sessionId: SessionId, elevate: Elevate) =>
    invoke<DockerImage[]>("docker_images", { sessionId, elevate }),
  dockerVolumes: (sessionId: SessionId, elevate: Elevate) =>
    invoke<DockerVolume[]>("docker_volumes", { sessionId, elevate }),
  dockerNetworks: (sessionId: SessionId, elevate: Elevate) =>
    invoke<DockerNetwork[]>("docker_networks", { sessionId, elevate }),
  dockerDiskUse: (sessionId: SessionId, elevate: Elevate) =>
    invoke<DockerDiskUse[]>("docker_disk_use", { sessionId, elevate }),
  dockerRemove: (
    sessionId: SessionId,
    kind: DockerResourceKind,
    id: string,
    elevate: Elevate
  ) => invoke<ServiceActionResult>("docker_remove", { sessionId, kind, id, elevate }),
  dockerPrune: (sessionId: SessionId, kind: DockerPruneKind, elevate: Elevate) =>
    invoke<ServiceActionResult>("docker_prune", { sessionId, kind, elevate }),

  /** Start a two-tree directory diff; returns a diff id. Each side is a session
   *  id (or LOCAL_SESSION) + a path. `hash` confirms same-size files by content. */
  diffStart: (
    sessionA: SessionId,
    pathA: string,
    sessionB: SessionId,
    pathB: string,
    hash: boolean
  ) =>
    invoke<string>("diff_start", { sessionA, pathA, sessionB, pathB, hash }),
  /** Full snapshot including the result (present once done). */
  diffResult: (diffId: string) =>
    invoke<DiffSnapshot>("diff_result", { diffId }),
  diffCancel: (diffId: string) => invoke<void>("diff_cancel", { diffId }),
  /** Drop a finished diff from the backend (view closed). */
  diffForget: (diffId: string) => invoke<void>("diff_forget", { diffId }),

  /** Start a duplicate scan under `path` on a session (or LOCAL_SESSION);
   *  returns a dedupe id. `hash` groups by content instead of name+size. */
  dedupeStart: (sessionId: SessionId, path: string, hash: boolean) =>
    invoke<string>("dedupe_start", { sessionId, path, hash }),
  /** Full snapshot including the result (present once done). */
  dedupeResult: (dedupeId: string) =>
    invoke<DedupeSnapshot>("dedupe_result", { dedupeId }),
  dedupeCancel: (dedupeId: string) =>
    invoke<void>("dedupe_cancel", { dedupeId }),
  /** Drop a finished scan from the backend (view closed). */
  dedupeForget: (dedupeId: string) =>
    invoke<void>("dedupe_forget", { dedupeId }),
  /** Delete an explicit list of paths on a session. Returns per-path errors
   *  (empty = everything deleted). */
  dedupeDelete: (sessionId: SessionId, paths: string[]) =>
    invoke<string[]>("dedupe_delete", { sessionId, paths }),

  /** Start a fleet search under `path` on a session; returns a search id. */
  searchStart: (sessionId: SessionId, path: string, query: SearchQuery) =>
    invoke<string>("search_start", { sessionId, path, query }),
  /** Full snapshot including the hit list (present once done). */
  searchResult: (searchId: string) =>
    invoke<SearchSnapshot>("search_result", { searchId }),
  searchCancel: (searchId: string) =>
    invoke<void>("search_cancel", { searchId }),
  /** Drop a finished search from the backend (panel closed). */
  searchForget: (searchId: string) =>
    invoke<void>("search_forget", { searchId }),
};

export async function onIndexProgress(cb: (e: IndexEvent) => void): Promise<UnlistenFn> {
  return listen<IndexEvent>("index://progress", (e) => cb(e.payload));
}

export async function onVirtualFsChanged(cb: () => void): Promise<UnlistenFn> {
  return listen("virtualfs://changed", () => cb());
}

export async function onCopyToProgress(cb: (job: CopyJob) => void): Promise<UnlistenFn> {
  return listen<CopyJob>("copyto://progress", (e) => cb(e.payload));
}

export async function onEditSaving(cb: (editId: string) => void): Promise<UnlistenFn> {
  return listen<string>("editor://saving", (e) => cb(e.payload));
}

export async function onEditSaved(
  cb: (event: EditSavedEvent) => void
): Promise<UnlistenFn> {
  return listen<EditSavedEvent>("editor://saved", (e) => cb(e.payload));
}

export async function onEditError(
  cb: (event: EditErrorEvent) => void
): Promise<UnlistenFn> {
  return listen<EditErrorEvent>("editor://error", (e) => cb(e.payload));
}

export async function onHostPrompt(
  cb: (event: HostPromptEvent) => void
): Promise<UnlistenFn> {
  return listen<HostPromptEvent>("host://prompt", (e) => cb(e.payload));
}

export async function onAuthPrompt(
  cb: (event: AuthPromptEvent) => void
): Promise<UnlistenFn> {
  return listen<AuthPromptEvent>("auth://prompt", (e) => cb(e.payload));
}

export async function onAuthChanged(
  cb: (event: AuthChangedEvent) => void
): Promise<UnlistenFn> {
  return listen<AuthChangedEvent>("auth://changed", (e) => cb(e.payload));
}

export async function onAuthNotice(
  cb: (event: AuthNoticeEvent) => void
): Promise<UnlistenFn> {
  return listen<AuthNoticeEvent>("auth://notice", (e) => cb(e.payload));
}

export async function onTerminalData(
  cb: (event: TerminalDataEvent) => void
): Promise<UnlistenFn> {
  return listen<TerminalDataEvent>("terminal://data", (e) => cb(e.payload));
}

export async function onTerminalExit(
  cb: (event: TerminalExitEvent) => void
): Promise<UnlistenFn> {
  return listen<TerminalExitEvent>("terminal://exit", (e) => cb(e.payload));
}

export async function onBridgeApproval(
  cb: (event: BridgeApproval) => void
): Promise<UnlistenFn> {
  return listen<BridgeApproval>("bridge://approval", (e) => cb(e.payload));
}

export async function onBridgeActivity(
  cb: (event: BridgeActivity) => void
): Promise<UnlistenFn> {
  return listen<BridgeActivity>("bridge://activity", (e) => cb(e.payload));
}

export async function onAgentExecStart(
  cb: (event: AgentExecStart) => void
): Promise<UnlistenFn> {
  return listen<AgentExecStart>("agent://exec-start", (e) => cb(e.payload));
}

/** The AI proposed a new Skill over the bridge (awaiting human approval). */
export async function onBridgeSkillProposed(
  cb: (skill: Skill) => void
): Promise<UnlistenFn> {
  return listen<Skill>("bridge://skill-proposed", (e) => cb(e.payload));
}

export async function onAgentOutput(
  cb: (event: AgentOutput) => void
): Promise<UnlistenFn> {
  return listen<AgentOutput>("agent://output", (e) => cb(e.payload));
}

/** A controller finished pairing with THIS machine's hosted agent. */
export async function onAgentHostPaired(
  cb: (event: { name: string; key: string }) => void
): Promise<UnlistenFn> {
  return listen<{ name: string; key: string }>("agent-host://paired", (e) =>
    cb(e.payload)
  );
}

/** CLI version-drift status changed (startup check, or an update finished). */
/** Access TCP forwards changed (a session connected, or one was started or stopped). */
export async function onCfForwardsChanged(cb: () => void): Promise<UnlistenFn> {
  return listen("cf-forward://status", () => cb());
}

/** A CLI's account state changed (`cli://status`). */
export async function onCliStatus(cb: (status: CliToolStatus) => void): Promise<UnlistenFn> {
  return listen<CliToolStatus>("cli://status", (e) => cb(e.payload));
}

/** A Faro-managed tool changed or has an update (`tools://status`). */
export async function onToolStatus(cb: (status: ToolStatus) => void): Promise<UnlistenFn> {
  return listen<ToolStatus>("tools://status", (e) => cb(e.payload));
}

export async function onCloudflaredStatus(
  cb: (status: CloudflaredStatus) => void
): Promise<UnlistenFn> {
  return listen<CloudflaredStatus>("cloudflared://status", (e) => cb(e.payload));
}

export async function onCliUpdaterStatus(
  cb: (status: CliStatus) => void
): Promise<UnlistenFn> {
  return listen<CliStatus>("cli-updater://status", (e) => cb(e.payload));
}

/** A folder-sync pair changed (config edited, or a background sync updated its
 *  runtime state). Payload is empty — re-fetch the list on receipt. */
export async function onFolderSyncChanged(
  cb: () => void
): Promise<UnlistenFn> {
  return listen("foldersync://changed", () => cb());
}

/** A faro:// deep link was opened (from a hosting panel like ServerKit). */
export async function onDeepLink(
  cb: (link: DeepLink) => void
): Promise<UnlistenFn> {
  return listen<DeepLink>("deep-link://open", (e) => cb(e.payload));
}

/** A followed log: batches of lines, then one `ended`. Filter by `key`. */
export async function onStreamEvent(
  onLines: (e: StreamLinesEvent) => void,
  onEnded: (e: StreamEndedEvent) => void
): Promise<UnlistenFn> {
  const unsubs = await Promise.all([
    listen<StreamLinesEvent>("stream://lines", (e) => onLines(e.payload)),
    listen<StreamEndedEvent>("stream://ended", (e) => onEnded(e.payload)),
  ]);
  return () => {
    unsubs.forEach((u) => u());
  };
}

/** Server view sampler: `sample` is one chart point, `ended` says the sampler
 *  stopped (and why, when Faro didn't stop it). */
export async function onSysmonEvent(
  onSample: (s: SysSample) => void,
  onEnded: (e: SysEndedEvent) => void
): Promise<UnlistenFn> {
  const unsubs = await Promise.all([
    listen<SysSample>("sysmon://sample", (e) => onSample(e.payload)),
    listen<SysEndedEvent>("sysmon://ended", (e) => onEnded(e.payload)),
  ]);
  return () => {
    unsubs.forEach((u) => u());
  };
}

/** Disk-usage scan lifecycle. `progress` carries live counts; the terminal
 *  events (`done`/`error`/`canceled`) carry a full ScanSnapshot with the tree. */
export async function onDiskScanEvent(
  cb: (
    kind: "progress" | "done" | "error" | "canceled",
    payload: DiskScanProgress | ScanSnapshot
  ) => void
): Promise<UnlistenFn> {
  const unsubs = await Promise.all([
    listen<DiskScanProgress>("diskscan://progress", (e) =>
      cb("progress", e.payload)
    ),
    listen<ScanSnapshot>("diskscan://done", (e) => cb("done", e.payload)),
    listen<ScanSnapshot>("diskscan://error", (e) => cb("error", e.payload)),
    listen<ScanSnapshot>("diskscan://canceled", (e) =>
      cb("canceled", e.payload)
    ),
  ]);
  return () => {
    unsubs.forEach((u) => u());
  };
}

/** Directory-diff lifecycle. `progress` carries live file counts + phase; the
 *  terminal events (`done`/`error`/`canceled`) carry a full DiffSnapshot. */
export async function onDiffEvent(
  cb: (
    kind: "progress" | "done" | "error" | "canceled",
    payload: DiffProgress | DiffSnapshot
  ) => void
): Promise<UnlistenFn> {
  const unsubs = await Promise.all([
    listen<DiffProgress>("diff://progress", (e) => cb("progress", e.payload)),
    listen<DiffSnapshot>("diff://done", (e) => cb("done", e.payload)),
    listen<DiffSnapshot>("diff://error", (e) => cb("error", e.payload)),
    listen<DiffSnapshot>("diff://canceled", (e) => cb("canceled", e.payload)),
  ]);
  return () => {
    unsubs.forEach((u) => u());
  };
}

/** Dedupe lifecycle. `progress` carries live counts + phase; the terminal
 *  events (`done`/`error`/`canceled`) carry a full DedupeSnapshot. */
export async function onDedupeEvent(
  cb: (
    kind: "progress" | "done" | "error" | "canceled",
    payload: DedupeProgress | DedupeSnapshot
  ) => void
): Promise<UnlistenFn> {
  const unsubs = await Promise.all([
    listen<DedupeProgress>("dedupe://progress", (e) => cb("progress", e.payload)),
    listen<DedupeSnapshot>("dedupe://done", (e) => cb("done", e.payload)),
    listen<DedupeSnapshot>("dedupe://error", (e) => cb("error", e.payload)),
    listen<DedupeSnapshot>("dedupe://canceled", (e) => cb("canceled", e.payload)),
  ]);
  return () => {
    unsubs.forEach((u) => u());
  };
}

/** Fleet-search lifecycle. `progress` carries live counts + strategy, `hit`
 *  streams batches of new hits, and the terminal events (`done`/`error`/
 *  `canceled`) carry a full SearchSnapshot (fetch the hit list on `done`). */
export async function onSearchEvent(
  cb: (
    kind: "progress" | "hit" | "done" | "error" | "canceled",
    payload: SearchProgress | SearchHitBatch | SearchSnapshot
  ) => void
): Promise<UnlistenFn> {
  const unsubs = await Promise.all([
    listen<SearchProgress>("search://progress", (e) => cb("progress", e.payload)),
    listen<SearchHitBatch>("search://hit", (e) => cb("hit", e.payload)),
    listen<SearchSnapshot>("search://done", (e) => cb("done", e.payload)),
    listen<SearchSnapshot>("search://error", (e) => cb("error", e.payload)),
    listen<SearchSnapshot>("search://canceled", (e) => cb("canceled", e.payload)),
  ]);
  return () => {
    unsubs.forEach((u) => u());
  };
}

export async function onTransferEvent(
  cb: (
    kind: "added" | "done" | "error" | "updated",
    t: Transfer
  ) => void
): Promise<UnlistenFn> {
  const unsubs = await Promise.all([
    listen<Transfer>("transfer://added", (e) => cb("added", e.payload)),
    listen<Transfer>("transfer://done", (e) => cb("done", e.payload)),
    listen<Transfer>("transfer://error", (e) => cb("error", e.payload)),
    listen<Transfer>("transfer://updated", (e) => cb("updated", e.payload)),
  ]);
  return () => {
    unsubs.forEach((u) => u());
  };
}

/** Batched progress (Plan 24): one event every 250 ms carrying every running
 *  transfer whose bytes, speed or state changed. */
export async function onTransferProgressBatch(
  cb: (transfers: Transfer[]) => void
): Promise<UnlistenFn> {
  return listen<Transfer[]>("transfer://progress-batch", (e) => cb(e.payload));
}

export async function onTransferQueue(
  cb: (q: TransferQueueState) => void
): Promise<UnlistenFn> {
  return listen<TransferQueueState>("transfer://queue", (e) => cb(e.payload));
}
