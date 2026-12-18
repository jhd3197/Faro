// Faro command-line client. Reuses faro_lib's RemoteFs / Session layers
// (the same code the GUI runs against) so any backend the GUI supports —
// SFTP, FTP, FTPS, S3, R2, B2, Azure Blob — works here too.
//
// Path syntax:
//   ./local/path             local
//   /etc/hosts               local (absolute)
//   C:\Users\me              local (Windows)
//   prod:/var/log            remote, using saved profile "prod"
//
// Saved profiles are read from the same on-disk store the GUI uses, so
// connections you set up in the app are immediately scriptable.

use object_store::ObjectStoreExt as _;
use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use clap::{Parser, Subcommand};
use faro_lib::profiles::{ConnectionProfile, ProfileStore};
use faro_lib::remotefs::{DirEntry, FileKind, RemoteFs};
use faro_lib::session::{
    open_session as faro_open_session, FtpSession, HostDecision, HostKeyVerifier,
    HostPromptKind, ObjectSession, Session,
};
use futures::StreamExt;
use indicatif::{ProgressBar, ProgressStyle};
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Parser)]
#[command(
    name = "faro-cli",
    about = "Faro CLI — SFTP / FTP / S3 / R2 / B2 / Azure Blob from the terminal",
    version,
    after_help = "Agent Bridge governance:\n  \
        `agent` and `skill` run through the Bridge session open in Faro. The direct\n  \
        subcommands (exec, ls, cp, mv, rm, mkdir, sync, diff, dedupe, search, fetch, wp)\n  \
        open their own connection, so the running Faro app checks each call first:\n  \
        'Allow direct CLI access' must be on in Agent Bridge settings, and the server's\n  \
        access matrix applies (Off refuses, Ask prompts in Faro, Auto runs). Every call\n  \
        is logged in the Bridge. With Faro closed they are refused. At an interactive\n  \
        terminal you can confirm a refused call by hand. `cf forward start` is checked\n  \
        the same way (as a command), `cf status` only lists granted servers, and\n  \
        `backup` only runs at an interactive terminal. AI agents: use `faro-cli agent`."
)]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// List a directory.
    Ls {
        /// Path. Use `profile:/path` for a saved profile.
        target: String,
        /// Show file sizes in bytes (default: human-readable).
        #[arg(long)]
        bytes: bool,
    },

    /// Run a shell command on a saved SSH profile's server.
    ///
    /// Connects with the profile's stored credentials and runs the command
    /// non-interactively, the same as typing it into that server's shell.
    /// stdout/stderr are passed through and the command's exit code becomes
    /// this process's exit code.
    Exec {
        /// Saved profile name or id (must be SSH/SFTP).
        profile: String,
        /// Give up after this many milliseconds and exit 124, like coreutils
        /// `timeout`. No limit by default. Put it before the profile name.
        #[arg(long)]
        timeout_ms: Option<u64>,
        /// The command to run. Quote it, or pass it as trailing arguments.
        #[arg(trailing_var_arg = true, required = true)]
        command: Vec<String>,
    },

    /// Copy a file from one location to another. Between two saved
    /// connections (`a:/x b:/y`) it plans first, then copies; a re-run skips
    /// what already landed.
    Cp {
        source: String,
        /// Destination filename or directory. End remote directories with `/`.
        destination: String,
        /// Copy a whole folder (connection to connection).
        #[arg(short, long)]
        recursive: bool,
        /// Print the plan and copy nothing.
        #[arg(long)]
        dry_run: bool,
        /// Machine-readable output (plan or result).
        #[arg(long)]
        json: bool,
        /// When a destination file exists: skip (default), newer, always.
        #[arg(long, value_enum, default_value = "skip")]
        overwrite: CpOverwrite,
        /// Check each destination file's size after it lands.
        #[arg(long)]
        verify: bool,
        /// Rename on the way with a Settings › Rules rule set (name or id).
        #[arg(long)]
        rules: Option<String>,
    },

    /// Rename / move a file (must be within a single backend).
    Mv { source: String, destination: String },

    /// Remove a file. Use --recursive for directories.
    Rm {
        target: String,
        #[arg(short, long)]
        recursive: bool,
    },

    /// Create a directory.
    Mkdir { target: String },

    /// Mirror or copy a directory tree between local and remote.
    Sync {
        /// Local directory.
        local: String,
        /// Remote directory (must be `profile:/path`).
        remote: String,
        /// Direction. Defaults to push (local to remote).
        #[arg(long, value_enum, default_value = "push")]
        direction: Dir,
        /// Mirror mode also deletes destination files that don't exist on the
        /// source. Off by default — the planner is additive.
        #[arg(long)]
        mirror: bool,
        /// Show the plan without executing.
        #[arg(long)]
        dry_run: bool,
    },

    /// Compare two directory trees and report what differs.
    ///
    /// Each side is `profile:/path` (a saved profile), `local:/path`, or a plain
    /// local path — so **remote↔remote** works too (staging vs prod, two servers,
    /// two buckets), which no local diff tool can do. By default files are
    /// compared by size; `--hash` confirms same-size files by content (sha256).
    /// Exits 0 when the trees are identical, 1 when they differ.
    Diff {
        /// Side A: `profile:/path`, `local:/path`, or a local path.
        a: String,
        /// Side B: `profile:/path`, `local:/path`, or a local path.
        b: String,
        /// Confirm same-size files by content hash (sha256). Opt-in — it reads
        /// every same-size file (server-side over SSH where possible).
        #[arg(long)]
        hash: bool,
        /// Emit the full result as JSON (every entry, including unchanged).
        #[arg(long)]
        json: bool,
        /// Also list unchanged files in the human output (JSON always includes them).
        #[arg(long)]
        all: bool,
    },

    /// Find duplicate files in one tree — the `name_1.ext` copies Faro's
    /// rename-on-conflict creates, or (with --hash) exact content duplicates.
    ///
    /// The target is `profile:/path`, `local:/path`, or a plain local path.
    /// Read-only unless --delete is passed (keeps the unsuffixed/oldest file
    /// per group, deletes the rest — requires --yes).
    Dedupe {
        /// Target: `profile:/path`, `local:/path`, or a local path.
        target: String,
        /// Group by content hash (sha256) instead of name — catches duplicates
        /// with unrelated names, anywhere in the tree. Slower: reads files.
        #[arg(long)]
        hash: bool,
        /// Emit the raw JSON result.
        #[arg(long)]
        json: bool,
        /// Delete the duplicates (every non-keeper in each group).
        #[arg(long)]
        delete: bool,
        /// Confirm the deletion (required together with --delete).
        #[arg(long)]
        yes: bool,
    },

    /// Search a directory tree by file name or by content (grep).
    ///
    /// The target is `profile:/path` (a saved profile) or a local path. Name
    /// search matches each entry's name (a `*`/`?` makes it a glob, else a
    /// substring); `--content` greps file contents (literal, or `--regex`).
    /// On SSH / Faro Agent servers content search runs `rg`/`grep` server-side;
    /// object stores name-match a flat key listing. Exits 0 when something
    /// matched, 1 when nothing did.
    Search {
        /// Target: `profile:/path` or a local path.
        target: String,
        /// What to look for (a name glob/substring, or a content pattern).
        pattern: String,
        /// Grep file contents instead of matching names.
        #[arg(long)]
        content: bool,
        /// Treat the content pattern as a regular expression (implies --content).
        #[arg(long)]
        regex: bool,
        /// Case-sensitive matching (default: insensitive).
        #[arg(long)]
        case_sensitive: bool,
        /// Only consider files whose name matches this glob (repeatable).
        #[arg(long)]
        include: Vec<String>,
        /// Skip files whose name matches this glob (repeatable).
        #[arg(long)]
        exclude: Vec<String>,
        /// Allow content search to DOWNLOAD every file on backends with no
        /// server-side grep (object stores, FTP, WebDAV, cloud). Off by default.
        #[arg(long)]
        content_remote: bool,
        /// Cap on returned hits (default 1000).
        #[arg(long)]
        max: Option<usize>,
        /// Emit the raw JSON result.
        #[arg(long)]
        json: bool,
    },

    /// Manage saved profiles.
    Profiles {
        #[command(subcommand)]
        action: ProfileCmd,
    },

    /// Operate a server through Faro's running Agent Bridge.
    ///
    /// Unlike the direct subcommands (which open their own connection and are
    /// refused unless 'Allow direct CLI access' is on), `agent` talks to the
    /// Bridge you already have open in the Faro app — so commands go through
    /// Faro's per-command approval and show up in its live console. AI agents
    /// should use this.
    /// The bridge URL + token are read from Faro's local discovery file, so you
    /// only pass a server name; you never handle a URL or token.
    Agent {
        #[command(subcommand)]
        action: AgentCmd,
    },

    /// Run saved Skills (fleet automations) through Faro's Agent Bridge.
    ///
    /// A Skill is a named, parameterized, multi-step workflow that fans shell
    /// commands across one or many connected servers. Like `agent`, this talks
    /// to the Bridge open in the Faro app, so a run goes through Faro's approval
    /// and shows up in its live console.
    Skill {
        #[command(subcommand)]
        action: SkillCmd,
    },

    /// Update this faro-cli binary to the latest release (or a specific --tag).
    ///
    /// Downloads the matching release asset from GitHub (the same source the
    /// agent installer uses) and swaps it in place. faro-cli and the Faro app
    /// ship as separate downloads, so the CLI can lag the app after an app
    /// update — this catches it up. Use --check to only compare versions.
    SelfUpdate {
        /// Update to a specific release tag (e.g. v1.4.0) instead of the latest.
        #[arg(long)]
        tag: Option<String>,
        /// Only report current vs latest version; don't download or replace anything.
        #[arg(long)]
        check: bool,
    },

    /// Fetch a URL behind HTTP Basic Auth using a saved profile's creds.
    ///
    /// Reuses the stored login of a saved HTTP(S) or WordPress connection (an
    /// Application Password is Basic Auth) to request an auth-walled URL — a
    /// rendered page on a staging site, or a REST endpoint — and writes the
    /// body to stdout. GET by default; `-X PUT -d @form.json` sends changes.
    /// The profile is matched by the URL's host; pass --profile to choose
    /// explicitly. Never echoes credentials.
    Fetch {
        /// The URL to request (http/https).
        url: String,
        /// Saved HTTP(S)/WordPress profile to use (by name/id). Omit to match on the host.
        #[arg(long)]
        profile: Option<String>,
        /// HTTP method: GET, HEAD, POST, PUT, PATCH or DELETE.
        #[arg(long, short = 'X', default_value = "GET")]
        method: String,
        /// Request body: `@file`, `-` for stdin, or the literal text. JSON
        /// bodies are sent as application/json.
        #[arg(long, short = 'd')]
        data: Option<String>,
        /// Extra header, `Name: value` (repeatable).
        #[arg(long = "header", short = 'H')]
        headers: Vec<String>,
    },

    /// WordPress helpers over the REST API of a saved WordPress connection.
    ///
    /// Uses the connection's Application Password. Reads print JSON; writes go
    /// straight to the site — there is no undo, so `GET` first and keep a copy.
    Wp {
        /// Saved WordPress connection (name or id).
        connection: String,
        #[command(subcommand)]
        action: WpCmd,
    },

    /// Export or restore an encrypted backup of profiles, secrets, and state.
    ///
    /// The backup is a single password-protected file (Argon2id + AES-256-GCM)
    /// carrying every connection profile, its keychain credentials, app settings,
    /// and sync pairs — enough to move Faro to a new machine. Provide the password
    /// with --password or the FARO_BACKUP_PASSWORD environment variable.
    Backup {
        #[command(subcommand)]
        action: BackupCmd,
    },

    /// Cloudflare Access: the cloudflared Faro uses, and sign-ins.
    ///
    /// Uses the same cloudflared and token cache as the app, so a sign-in
    /// here is one there too.
    Cf {
        #[command(subcommand)]
        action: CfCmd,
    },

    /// The command-line tools Faro uses (aws, gcloud, az, gh, cloudflared,
    /// 1Password, ...): installed or not, who is signed in, and how many
    /// connections use each. Runs each CLI's own account check; never prints
    /// a token.
    Tools {
        #[command(subcommand)]
        action: Option<ToolsCmd>,
        /// Machine-readable output.
        #[arg(long, global = true)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum ToolsCmd {
    /// Check one tool's login now (`aws`, `gcloud`, `gh`, ...).
    Check { id: String },
}

#[derive(Subcommand)]
enum CfCmd {
    /// Which cloudflared runs, and the sign-in state of each Access
    /// hostname your connections use (or just HOST).
    Status { host: Option<String> },
    /// Sign in to an Access hostname (or a connection's) in the browser.
    Login { host: String },
    /// Install or update Faro's own copy of the official cloudflared.
    Install,
    /// Start or stop a named Access TCP forward saved on a connection.
    ///
    /// Uses the same cloudflared, Access credentials and forward definitions
    /// as the app. `name` is the forward's name, or `connection/name` when
    /// more than one connection uses it.
    Forward {
        #[command(subcommand)]
        action: CfForwardCmd,
    },
}

#[derive(Subcommand)]
enum CfForwardCmd {
    /// Listen on the forward's local port (`cloudflared access tcp`).
    Start {
        /// Forward name, or `connection/name` when it isn't unique.
        name: String,
    },
    /// Stop a forward started from the app or from `start`.
    Stop {
        /// Forward name, or `connection/name` when it isn't unique.
        name: String,
    },
}

#[derive(Subcommand)]
enum BackupCmd {
    /// Write an encrypted backup to a file.
    Export {
        /// Destination path (e.g. faro-backup.farobak).
        path: String,
        /// Encryption password. Falls back to $FARO_BACKUP_PASSWORD.
        #[arg(long)]
        password: Option<String>,
    },
    /// Restore an encrypted backup, overwriting local profiles/settings/secrets.
    Import {
        /// Backup file to restore.
        path: String,
        /// Decryption password. Falls back to $FARO_BACKUP_PASSWORD.
        #[arg(long)]
        password: Option<String>,
    },
}

#[derive(Subcommand)]
enum ProfileCmd {
    /// List every saved profile.
    List,
    /// Show details for one profile by name or id.
    Show { name: String },
}

#[derive(Subcommand)]
enum SkillCmd {
    /// List the saved Skills (name, status, params, step count, default targets).
    List {
        /// Emit the raw JSON result.
        #[arg(long)]
        json: bool,
    },
    /// Run a Skill across its targets.
    Run {
        /// The Skill's name (as shown by `skill list`).
        name: String,
        /// Server(s) to run on (name or id). Repeatable. Pass `all` for every
        /// exec-capable connection. Omit to use the Skill's default targets.
        #[arg(long)]
        target: Vec<String>,
        /// Parameter value as `key=value`. Repeatable.
        #[arg(long)]
        param: Vec<String>,
        /// Show the resolved commands per target without running anything.
        #[arg(long)]
        dry_run: bool,
        /// Emit the raw JSON result.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum AgentCmd {
    /// Show agent context: bridge state, policy, enabled sessions, saved commands.
    Context,
    /// List the servers the Agent Bridge can currently reach.
    Sessions,
    /// List the approval requests waiting on the user in Faro right now.
    ///
    /// Approving always happens in Faro's UI; the Bridge exposes no approve
    /// call (a caller can only deny, over the REST endpoint).
    Approvals,
    /// Run a shell command on a server (SSH or Faro Agent). Exits with its exit code.
    ///
    /// For a multi-line program (heredocs, nested quotes) pass `--file <path>` or
    /// `--stdin` instead of a command: the script bytes are read locally and run
    /// verbatim on the server, so nothing gets re-parsed at a shell boundary. See
    /// also `agent script`.
    Exec {
        /// Saved server name (as shown in Faro) or its session id.
        server: String,
        /// Show what would run and whether it would need approval, without executing.
        #[arg(long)]
        dry_run: bool,
        /// Timeout in milliseconds (default 60000; clamped to 1000–900000).
        #[arg(long)]
        timeout_ms: Option<u64>,
        /// Read the program to run from this local file, verbatim (no shell
        /// re-parsing). Mutually exclusive with a trailing command / --stdin.
        #[arg(long, conflicts_with = "stdin")]
        file: Option<String>,
        /// Read the program to run from stdin, verbatim.
        #[arg(long)]
        stdin: bool,
        /// Launch as a background job and return a job id immediately (poll with
        /// `agent job`). For multi-minute work that would time out. Works on SSH
        /// servers and paired Faro Agent machines (agent needs faro-agentd from
        /// Plan 10+). Can't be combined with --file/--stdin yet.
        #[arg(long)]
        detach: bool,
        /// The command to run. Quote it, or pass it as trailing arguments. Omit
        /// when using --file / --stdin.
        #[arg(trailing_var_arg = true)]
        command: Vec<String>,
    },
    /// Run a whole local script file on a server (SSH or Faro Agent), verbatim.
    ///
    /// Reads the file's bytes locally and ships them as an opaque payload, so
    /// heredocs, nested quotes and newlines survive intact — no base64 or quoting
    /// gymnastics. Shorthand for `agent exec <server> --file <script>`.
    Script {
        /// Saved server name (as shown in Faro) or its session id.
        server: String,
        /// Local path to the script to run.
        file: String,
        /// Show what would run and whether it would need approval, without executing.
        #[arg(long)]
        dry_run: bool,
        /// Timeout in milliseconds (default 60000; clamped to 1000–900000).
        #[arg(long)]
        timeout_ms: Option<u64>,
    },
    /// Poll a background job started with `agent exec --detach` (SSH server or
    /// paired Faro Agent).
    Job {
        /// Saved server name (as shown in Faro) or its session id.
        server: String,
        /// The job id returned by `agent exec --detach`.
        job_id: String,
    },
    /// List background jobs on a server (SSH only).
    Jobs {
        /// Saved server name (as shown in Faro) or its session id.
        server: String,
    },
    /// List a remote directory.
    Ls {
        server: String,
        /// Remote directory (default: ".").
        path: Option<String>,
    },
    /// Read a remote text file (any protocol, capped at 256 KiB).
    Read { server: String, path: String },
    /// Read several remote text files at once (any protocol, total capped at 1 MiB).
    ReadBatch {
        server: String,
        /// Remote file paths. Pass multiple times or space-separated.
        #[arg(required = true)]
        paths: Vec<String>,
    },
    /// Find files whose name matches a glob pattern, recursively (SSH only).
    Glob {
        server: String,
        /// Root directory to search under (default: ".").
        path: Option<String>,
        /// Glob pattern, e.g. '*.log'.
        pattern: String,
    },
    /// Search a connected server by file name or by content (grep).
    ///
    /// Name search (default) matches entry names (a `*`/`?` makes it a glob).
    /// `--content` greps file contents — server-side via `rg`/`grep` on SSH /
    /// Faro Agent servers. Read-only; goes through Faro's approval + console.
    Search {
        server: String,
        /// What to look for (a name glob/substring, or a content pattern).
        query: String,
        /// Root directory to search under (default: ".").
        path: Option<String>,
        /// Grep file contents instead of matching names.
        #[arg(long)]
        content: bool,
        /// Treat the content pattern as a regex (implies --content).
        #[arg(long)]
        regex: bool,
        /// Case-sensitive matching (default: insensitive).
        #[arg(long)]
        case_sensitive: bool,
        /// Only consider files whose name matches this glob (repeatable).
        #[arg(long)]
        include: Vec<String>,
        /// Skip files whose name matches this glob (repeatable).
        #[arg(long)]
        exclude: Vec<String>,
        /// Allow content search to download files on grep-less backends.
        #[arg(long)]
        content_remote: bool,
    },
    /// Write text straight into a remote file — no local staging file, no upload.
    ///
    /// Drops a debug script, a config snippet or a one-file patch directly on the
    /// server (SSH via SFTP, a Faro Agent via a ranged write), bypassing the
    /// mangling-prone upload path. Provide the content with exactly one of
    /// --from-file / --stdin / --content. Refuses to overwrite unless --overwrite.
    Write {
        /// Saved server name (as shown in Faro) or its session id.
        server: String,
        /// Absolute remote file path to write.
        remote_path: String,
        /// Read the content from this local file.
        #[arg(long, conflicts_with_all = ["stdin", "content"])]
        from_file: Option<String>,
        /// Read the content from stdin.
        #[arg(long, conflicts_with = "content")]
        stdin: bool,
        /// Inline content to write.
        #[arg(long)]
        content: Option<String>,
        /// Replace the file if it already exists (default: refuse).
        #[arg(long)]
        overwrite: bool,
    },
    /// Download a remote file to a local dir (default: your Downloads).
    Download {
        server: String,
        remote_path: String,
        local_dir: Option<String>,
    },
    /// Upload a local file into a remote directory.
    ///
    /// A name collision is RENAMED by default (uploading `x.php` next to an
    /// existing `x.php` lands as `x_1.php`, leaving the original in place). To
    /// REPLACE the remote file, pass `--overwrite` — or use `agent write` for
    /// text you can pass inline.
    Upload {
        server: String,
        local_path: String,
        remote_dir: String,
        /// Replace an existing remote file of the same name (default: rename).
        #[arg(long)]
        overwrite: bool,
    },
    /// Delete a remote file or directory (any protocol).
    Rm {
        server: String,
        path: String,
        /// Required to delete a directory: removes everything inside it.
        #[arg(long, short)]
        recursive: bool,
    },
    /// Rename or move a remote path, server-side (any protocol that supports it).
    Mv {
        server: String,
        from: String,
        to: String,
    },
    /// Create a remote directory (one level; the parent must exist).
    Mkdir { server: String, path: String },
    /// Upload a whole local directory tree into a remote directory. One
    /// approval covers the tree; the prompt shows file/byte counts.
    UploadDir {
        server: String,
        /// Local directory to upload (recreated INSIDE the remote directory).
        local_dir: String,
        /// Remote destination directory.
        remote_dir: String,
        /// Replace existing remote files (default: rename colliding uploads).
        #[arg(long)]
        overwrite: bool,
    },
    /// One-way sync between a local directory and a remote directory. Use
    /// --dry-run first: it prints the plan without changing anything.
    Sync {
        server: String,
        /// Local directory (source for push, destination for pull).
        local_dir: String,
        /// Remote directory (destination for push, source for pull).
        remote_dir: String,
        /// Direction. Defaults to push (local to remote).
        #[arg(long, value_enum, default_value = "push")]
        direction: Dir,
        /// Mirror mode ALSO DELETES destination files missing from the source.
        /// The approval prompt in Faro shows the exact delete count.
        #[arg(long)]
        mirror: bool,
        /// Show the plan without executing.
        #[arg(long)]
        dry_run: bool,
    },
    /// Diff two directory trees through the Agent Bridge — any two connected
    /// servers (remote↔remote), or a server vs local. Read-only.
    ///
    /// Each side is `server:/path` (a connected server), `local:/path`, or a
    /// plain path (local). By default files compare by size; `--hash` confirms
    /// same-size files by content.
    Diff {
        /// Side A: `server:/path`, `local:/path`, or a local path.
        a: String,
        /// Side B: `server:/path`, `local:/path`, or a local path.
        b: String,
        /// Confirm same-size files by content hash (sha256).
        #[arg(long)]
        hash: bool,
        /// Emit the raw JSON result.
        #[arg(long)]
        json: bool,
    },
    /// Check a transfer started via `agent download` / `agent upload`.
    Transfer { transfer_id: String },
    /// Tail a remote log file for up to 30 seconds (SSH only).
    Tail {
        server: String,
        /// Remote log file path.
        path: String,
        /// Number of trailing lines to start with (default 50).
        #[arg(long, default_value_t = 50)]
        lines: usize,
    },
    /// Show context about a server (protocol, host, port, …).
    Info { server: String },
    /// Recent Agent Bridge activity (what's already run), newest first.
    History {
        /// Limit to one server (name or session id).
        #[arg(long)]
        server: Option<String>,
        /// Max entries (default 50, max 200).
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
    /// Run one of your SAVED, pre-approved commands by name (SSH only). These run
    /// with no approval prompt because you wrote and vetted them in Faro.
    Run {
        /// Saved server name (as shown in Faro) or its session id.
        server: String,
        /// Show the saved command without running it.
        #[arg(long)]
        dry_run: bool,
        /// The saved command's name (see `agent commands`).
        name: String,
    },
    /// List your saved, pre-approved commands.
    Commands,
}

#[derive(Clone, Copy, clap::ValueEnum)]
enum Dir {
    /// Local → remote.
    Push,
    /// Remote → local.
    Pull,
}

// clap's derive builds the whole subcommand graph (every `Cmd`/`AgentCmd`
// variant) via nested generic calls; in debug builds that recursion now
// overflows the Windows main thread's default 1 MiB stack, so run on a thread
// with headroom.
fn main() {
    std::thread::Builder::new()
        .name("faro-cli-main".into())
        .stack_size(32 * 1024 * 1024)
        .spawn(async_main)
        .expect("spawn faro-cli main thread")
        .join()
        .expect("join faro-cli main thread");
}

#[tokio::main]
async fn async_main() {
    let cli = Cli::parse();
    if let Err(e) = run(cli).await {
        report_direct_failure(format!("{e:#}").lines().next().unwrap_or("failed"));
        eprintln!("\x1b[31merror:\x1b[0m {e:#}");
        std::process::exit(1);
    }
}

async fn run(cli: Cli) -> Result<()> {
    let store = open_store()?;
    // The tools picked in the app (custom or Faro-managed copies).
    faro_lib::managed_tools::configure_all(&default_data_dir()?);
    // No browser here: Cloudflare routes without a token of their own use
    // the connected account's service token.
    faro_lib::proxy_command::set_fallback_service_token(faro_lib::cloudflare_api::service_token(&default_data_dir()?));

    match cli.command {
        Cmd::Tools { action, json } => {
            let only = action.map(|ToolsCmd::Check { id }| id);
            cmd_tools(&store, only.as_deref(), json).await
        }
        Cmd::Ls { target, bytes } => cmd_ls(&store, &target, bytes).await,
        Cmd::Exec { profile, timeout_ms, command } => cmd_exec(&store, &profile, timeout_ms, &command).await,
        Cmd::Cp { source, destination, recursive, dry_run, json, overwrite, verify, rules } => {
            let opts = CpFlags { recursive, dry_run, json, overwrite, verify, rules };
            cmd_cp(&store, &source, &destination, &opts).await
        }
        Cmd::Mv { source, destination } => cmd_mv(&store, &source, &destination).await,
        Cmd::Rm { target, recursive } => cmd_rm(&store, &target, recursive).await,
        Cmd::Mkdir { target } => cmd_mkdir(&store, &target).await,
        Cmd::Sync {
            local,
            remote,
            direction,
            mirror,
            dry_run,
        } => cmd_sync(&store, &local, &remote, direction, mirror, dry_run).await,
        Cmd::Diff { a, b, hash, json, all } => cmd_diff(&store, &a, &b, hash, json, all).await,
        Cmd::Dedupe { target, hash, json, delete, yes } => {
            cmd_dedupe(&store, &target, hash, json, delete, yes).await
        }
        Cmd::Search {
            target,
            pattern,
            content,
            regex,
            case_sensitive,
            include,
            exclude,
            content_remote,
            max,
            json,
        } => {
            cmd_search(
                &store, &target, &pattern, content, regex, case_sensitive, include, exclude,
                content_remote, max, json,
            )
            .await
        }
        Cmd::Profiles { action } => match action {
            ProfileCmd::List => cmd_profiles_list(&store).await,
            ProfileCmd::Show { name } => cmd_profiles_show(&store, &name).await,
        },
        // The agent subcommands talk to the running bridge over HTTP (blocking
        // ureq); they need no profile store and don't await.
        Cmd::Agent { action } => cmd_agent(action),
        // Skills likewise run through the bridge.
        Cmd::Skill { action } => cmd_skill(action),
        // Self-update fetches a release asset from GitHub over HTTPS.
        Cmd::SelfUpdate { tag, check } => cmd_self_update(tag, check),
        // Authenticated GET through a saved HTTP profile's creds.
        Cmd::Fetch { url, profile, method, data, headers } => {
            cmd_fetch(&store, &url, profile, &method, data.as_deref(), &headers).await
        }
        // WordPress REST helpers through a saved WordPress connection.
        Cmd::Wp { connection, action } => cmd_wp(&store, &connection, action).await,
        // Encrypted backup / restore — sync, no bridge or session needed.
        Cmd::Backup { action } => cmd_backup(action),
        Cmd::Cf { action } => cmd_cf(&store, action).await,
    }
}

// ---- Cloudflare Access -------------------------------------------------

/// The Access hostname of each saved Cloudflare connection, deduplicated.
async fn access_hostnames(store: &ProfileStore) -> Result<Vec<(String, String)>> {
    use faro_lib::profiles::ProxyCommandKind;
    let visible = visible_profile_ids()?;
    let mut out: Vec<(String, String)> = Vec::new();
    for p in store.list().await? {
        if visible.as_ref().is_some_and(|ids| !ids.contains(&p.id)) {
            continue;
        }
        let Some(cmd) = p.proxy_command.as_ref().filter(|c| c.kind == ProxyCommandKind::Cloudflare) else {
            continue;
        };
        let host = cmd.hostname.clone().filter(|h| !h.trim().is_empty()).unwrap_or(p.host.clone());
        if !out.iter().any(|(h, _)| *h == host) {
            out.push((host, p.name.clone()));
        }
    }
    Ok(out)
}

fn describe_access(s: &faro_lib::cloudflared::AccessStatus) -> String {
    use faro_lib::cloudflared::AccessState;
    let expires = s.expires_at.map(|exp| {
        let left = exp - std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
        if left > 3600 {
            format!(", expires in {}h{:02}m", left / 3600, left % 3600 / 60)
        } else {
            format!(", expires in {}m", left.max(0) / 60)
        }
    });
    match s.state {
        AccessState::LoggedIn => format!(
            "signed in as {}{}",
            s.identity.as_deref().unwrap_or("?"),
            expires.unwrap_or_default()
        ),
        AccessState::Expired => "sign-in expired — run `faro-cli cf login` again".into(),
        AccessState::LoggedOut => "not signed in".into(),
        AccessState::NotProtected => "no Access sign-in needed".into(),
        AccessState::Unknown => format!("unknown ({})", s.message.as_deref().unwrap_or("no answer")),
    }
}

async fn cmd_cf(store: &ProfileStore, action: CfCmd) -> Result<()> {
    use faro_lib::cloudflared;
    let dir = default_data_dir()?;
    match action {
        CfCmd::Status { host } => {
            let (source, path) = cloudflared::locate(&dir, &cloudflared::read_config(&dir));
            match &path {
                Some(p) => {
                    let version = cloudflared::version(p).await.unwrap_or_else(|| "?".into());
                    println!("cloudflared {version}  {}  ({source:?})", p.display());
                }
                None => {
                    println!("{}", warn("cloudflared isn't installed — run `faro-cli cf install`"));
                    return Ok(());
                }
            }
            let bin = faro_lib::proxy_command::resolve_cloudflared()?;
            let hosts = match host {
                Some(h) => vec![(h, String::new())],
                None => access_hostnames(store).await?,
            };
            if hosts.is_empty() {
                println!("{}", dim("No connections use Cloudflare Access."));
            }
            for (h, name) in hosts {
                let s = cloudflared::access_status(&bin, &h).await;
                let label = if name.is_empty() { String::new() } else { dim(&format!(" ({name})")) };
                println!("{h}{label}: {}", describe_access(&s));
            }
            Ok(())
        }
        CfCmd::Login { host } => {
            // A connection name works too.
            let host = match access_hostnames(store).await?.into_iter().find(|(_, name)| *name == host) {
                Some((h, _)) => h,
                None => host,
            };
            let bin = faro_lib::proxy_command::resolve_cloudflared()?;
            eprintln!("Signing in to {host} — a browser window should open…");
            let s = cloudflared::access_login(&bin, &host, |url| {
                eprintln!("If it didn't, open:\n  {url}");
            })
            .await?;
            println!("{host}: {}", describe_access(&s));
            Ok(())
        }
        CfCmd::Forward { action } => cmd_cf_forward(store, action).await,
        CfCmd::Install => {
            let dest = cloudflared::managed_path(&dir);
            eprintln!("Downloading the official cloudflared release…");
            let version = cloudflared::Installer::default().install(&dest).await?;
            // Installing means "use this one", as in the app.
            let mut cfg = cloudflared::read_config(&dir);
            if cfg.custom_path.take().is_some() {
                std::fs::write(dir.join("cloudflared.json"), serde_json::to_vec_pretty(&cfg)?)?;
            }
            println!("Installed cloudflared {version} to {} (checksum verified)", dest.display());
            Ok(())
        }
    }
}

async fn cmd_cf_forward(store: &ProfileStore, action: CfForwardCmd) -> Result<()> {
    let dir = default_data_dir()?;
    let profiles = store.list().await?;
    match action {
        CfForwardCmd::Start { name } => {
            let (profile, forward) = faro_lib::cf_forward::resolve(&profiles, &name)?;
            // A forward puts the server's port on localhost for anything to
            // reach, so it counts as a command on that server.
            authorize_direct(profile, Access::Exec, "forward", &format!("cf forward start {}", forward.name))?;
            let running = faro_lib::cf_forward::start(&dir, profile, forward, "cli", None)?;
            if running.already {
                println!("{} is already listening on 127.0.0.1:{}", running.name, running.local_port);
            } else {
                println!(
                    "{} listening on 127.0.0.1:{} → {}",
                    running.name, running.local_port, running.hostname
                );
            }
            Ok(())
        }
        CfForwardCmd::Stop { name } => {
            let (profile, forward) = faro_lib::cf_forward::resolve(&profiles, &name)?;
            faro_lib::cf_forward::stop(&dir, &profile.id, &forward.name)?;
            println!("stopped {}", forward.name);
            Ok(())
        }
    }
}

// ---- Backup / restore --------------------------------------------------

fn resolve_backup_password(flag: Option<String>) -> Result<String> {
    if let Some(p) = flag {
        if !p.is_empty() {
            return Ok(p);
        }
    }
    if let Ok(p) = std::env::var("FARO_BACKUP_PASSWORD") {
        if !p.is_empty() {
            return Ok(p);
        }
    }
    anyhow::bail!("provide a password with --password or the FARO_BACKUP_PASSWORD env var")
}

fn cmd_backup(action: BackupCmd) -> Result<()> {
    // Export writes every saved credential to a file under a password the
    // caller picks; import overwrites them all. Neither is something a
    // headless caller (an AI agent's shell) may do, whatever the Bridge says.
    if !interactive() {
        bail!(
            "`faro-cli backup` needs a person at an interactive terminal: it exports or \
             replaces every saved credential. Run it yourself, or use Faro → Settings → Backup."
        );
    }
    let dir = default_data_dir()?;
    match action {
        BackupCmd::Export { path, password } => {
            let pw = resolve_backup_password(password)?;
            let db = faro_lib::db::Db::open(&dir.join("faro.db"))?;
            let s = faro_lib::backup::export(&dir, &db, &pw, std::path::Path::new(&path))?;
            println!(
                "Exported {} profile(s), {} credential(s), and {} KiB of app state to {path}",
                s.profiles,
                s.credentials,
                s.db_bytes / 1024
            );
            Ok(())
        }
        BackupCmd::Import { path, password } => {
            let pw = resolve_backup_password(password)?;
            // defer = false: no running GUI to coordinate with, apply now. (If the
            // GUI happens to hold faro.db open, the DB swap is staged and applies
            // on its next launch.)
            let s = faro_lib::backup::import(&dir, &pw, std::path::Path::new(&path), false)?;
            println!(
                "Restored {} profile(s) and {} credential(s). Restart Faro if it's running.",
                s.profiles, s.credentials
            );
            Ok(())
        }
    }
}

// ---- Profile store -----------------------------------------------------

/// Resolve the same on-disk path the Tauri GUI uses for its data dir, so a
/// CLI invocation sees the profiles the user set up in the app. `FARO_DATA_DIR`
/// overrides it — handy for scripted migrations and for pointing the CLI at a
/// non-default data dir.
fn default_data_dir() -> Result<PathBuf> {
    if let Ok(dir) = std::env::var("FARO_DATA_DIR") {
        if !dir.is_empty() {
            return Ok(PathBuf::from(dir));
        }
    }
    let base = dirs::data_dir().ok_or_else(|| anyhow!("could not resolve a data dir"))?;
    Ok(base.join("com.juandenis.faro"))
}

async fn cmd_tools(store: &ProfileStore, only: Option<&str>, json: bool) -> Result<()> {
    use faro_lib::cli_integrations::CliState;
    let profiles = store.list().await?;
    let reports = faro_lib::cli_integrations::report(&default_data_dir()?, &profiles, only).await?;
    if json {
        println!("{}", serde_json::to_string_pretty(&reports)?);
        return Ok(());
    }
    for r in &reports {
        let s = &r.status;
        let state = match s.state {
            CliState::Missing => "not installed",
            CliState::SignedOut => "signed out",
            CliState::Ready => "ready",
            CliState::Expired => "login expired",
            CliState::Error => "error",
            CliState::Unknown => "installed",
        };
        let who = s.accounts.iter().find(|a| a.active).or(s.accounts.first()).map(|a| format!(" as {}", a.label)).unwrap_or_default();
        let ver = s.version.as_deref().map(|v| format!(" {v}")).unwrap_or_default();
        let used = if r.used_by > 0 { format!(" · used by {} connection{}", r.used_by, if r.used_by == 1 { "" } else { "s" }) } else { String::new() };
        println!("{:<12} {state}{who}{ver}{used}", s.id);
        if let Some(d) = &s.detail {
            if s.state != CliState::Missing || only.is_some() {
                println!("{:<12} {d}", "");
            }
        }
    }
    Ok(())
}

fn open_store() -> Result<ProfileStore> {
    let dir = default_data_dir()?;
    let db = faro_lib::db::Db::open(&dir.join("faro.db"))?;
    let keychain = faro_lib::profiles::resolve_keychain_setting(&db, &dir);
    ProfileStore::from_dir(&dir, keychain)
}


// ---- Agent Bridge governance for direct subcommands (issue #81) ----------
//
// The `agent` subcommands run inside a Bridge session. The others (`exec`,
// `ls`, `cp`, `mv`, `rm`, `mkdir`, `sync`, `diff`, `dedupe`, `search`,
// `fetch`, `wp`) open their own connection, so they ask the running app
// first. With the app or bridge off, nothing can approve or log the call,
// so it is refused. A person at an interactive terminal can still confirm a
// refused call by hand; that is logged as forced through.

/// Which access-matrix column a direct call counts against.
#[derive(Clone, Copy)]
enum Access {
    Read,
    Write,
    Exec,
}

impl Access {
    fn as_str(self) -> &'static str {
        match self {
            Access::Read => "read",
            Access::Write => "write",
            Access::Exec => "exec",
        }
    }
}

/// Direct calls this process was allowed to make: `(profile id, kind, summary)`.
/// A failure is reported against them so the Bridge log shows it.
static AUTHORIZED: std::sync::Mutex<Vec<(String, String, String)>> = std::sync::Mutex::new(Vec::new());

/// A person at a terminal (stdin and stderr both a TTY). An agent's shell tool
/// has no TTY, so it can't answer the confirmation silently.
fn interactive() -> bool {
    use std::io::IsTerminal;
    io::stdin().is_terminal() && io::stderr().is_terminal()
}

fn confirm(question: &str) -> bool {
    eprint!("{question} [y/N] ");
    io::stderr().flush().ok();
    let mut line = String::new();
    if io::stdin().read_line(&mut line).is_err() {
        return false;
    }
    matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes")
}

/// Test harnesses (the S3 regression audit in CI) drive debug builds of the
/// CLI against local emulators with no Faro app running. They set
/// `FARO_CLI_UNGOVERNED=1`, which only exists in debug builds: shipped
/// binaries are built with `--release`, where this is always false.
fn ungoverned_test_build() -> bool {
    cfg!(debug_assertions) && std::env::var("FARO_CLI_UNGOVERNED").is_ok_and(|v| v == "1")
}

const BRIDGE_DOWN: &str = "Faro's Agent Bridge isn't running, so this direct faro-cli call can't be \
    approved or logged and is refused. Open Faro with the Agent Bridge on, or use `faro-cli agent …`.";

fn authorize_direct(profile: &ConnectionProfile, access: Access, kind: &str, summary: &str) -> Result<()> {
    if ungoverned_test_build() {
        return Ok(());
    }
    let body = serde_json::json!({
        "profileId": profile.id,
        "class": access.as_str(),
        "kind": kind,
        "summary": summary,
        "command": if matches!(access, Access::Exec) { summary } else { "" },
    });
    // The approval can wait on the user for up to two minutes; keep the
    // blocking HTTP call off the async workers.
    let verdict = match read_endpoint() {
        Ok(ep) => tokio::task::block_in_place(|| http_post(&ep, "/direct/authorize", body).map(|_| ())),
        Err(_) => Err(anyhow!(BRIDGE_DOWN)),
    };
    let allowed = match verdict {
        Ok(()) => true,
        Err(e) => {
            if !interactive() {
                return Err(e);
            }
            eprintln!("{}", warn(&format!("{e:#}")));
            if !confirm(&format!("Run `{summary}` on {} anyway?", profile.name)) {
                bail!("cancelled");
            }
            report_direct(&profile.id, kind, &format!("{summary} (confirmed at a terminal)"), true, "terminal");
            true
        }
    };
    if allowed {
        AUTHORIZED
            .lock()
            .unwrap()
            .push((profile.id.clone(), kind.to_string(), summary.to_string()));
    }
    Ok(())
}

/// Best-effort: log a direct call's outcome in the Bridge.
fn report_direct(profile_id: &str, kind: &str, summary: &str, ok: bool, via: &str) {
    let Ok(ep) = read_endpoint() else { return };
    let body = serde_json::json!({
        "profileId": profile_id,
        "kind": kind,
        "summary": summary,
        "ok": ok,
        "via": via,
    });
    let _ = tokio::task::block_in_place(|| http_post(&ep, "/direct/report", body));
}

/// Log a failure against every direct call this process made.
fn report_direct_failure(why: &str) {
    let calls = std::mem::take(&mut *AUTHORIZED.lock().unwrap());
    for (profile_id, kind, summary) in calls {
        report_direct(&profile_id, &kind, &format!("{summary} — {why}"), false, "cli");
    }
}

/// Profile ids a `profiles list/show` caller may see: all of them for a person
/// at a terminal, otherwise only those granted in the Bridge (and only while
/// direct CLI access is on), so a locked-down agent can't enumerate every host.
fn visible_profile_ids() -> Result<Option<Vec<String>>> {
    if interactive() || ungoverned_test_build() {
        return Ok(None);
    }
    let ep = read_endpoint().map_err(|_| anyhow!(BRIDGE_DOWN))?;
    let v = tokio::task::block_in_place(|| http_get(&ep, "/direct/profiles"))?;
    Ok(Some(
        v.get("profileIds")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|i| i.as_str().map(String::from)).collect())
            .unwrap_or_default(),
    ))
}

// ---- Path parsing ------------------------------------------------------

/// Targets passed on the CLI are either local paths or remote paths prefixed
/// with a saved profile name and a colon. We don't support inline URLs
/// (`sftp://user@host/...`) yet — those need secrets we'd have to prompt for,
/// and the saved-profile path covers the daily-use case.
enum Target {
    Local(String),
    Remote { profile_name: String, path: String },
}

fn parse_target(raw: &str) -> Target {
    // Windows drive letters (`C:\`, `D:\`) look like profiles syntactically.
    // Disambiguate by checking whether the char before the colon is a single
    // letter — drive letters are always `[A-Za-z]:`.
    if raw.len() >= 2 {
        let bytes = raw.as_bytes();
        if bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
            return Target::Local(raw.to_string());
        }
    }
    match raw.split_once(':') {
        Some((name, path)) if !name.is_empty() && !name.contains('/') && !name.contains('\\') => {
            Target::Remote {
                profile_name: name.to_string(),
                path: path.to_string(),
            }
        }
        _ => Target::Local(raw.to_string()),
    }
}

async fn find_profile(store: &ProfileStore, name: &str) -> Result<ConnectionProfile> {
    let profiles = store.list().await?;
    let lowered = name.to_ascii_lowercase();
    if let Some(p) = profiles
        .iter()
        .find(|p| p.name.to_ascii_lowercase() == lowered || p.id == name)
    {
        return Ok(p.clone());
    }
    bail!(
        "no profile named `{name}`. List available with `faro-cli profiles list`."
    );
}

// ---- Session opening ---------------------------------------------------

/// Build a session for a remote target. Each invocation opens a fresh
/// connection — short-lived CLI scripts don't need a long-lived manager.
///
/// Every direct subcommand reaches a saved profile's credentials through here,
/// so this is where the Agent Bridge governs them (issue #81): the call is
/// authorized by the running app first — "Allow direct CLI access", the
/// profile's grant and its access-matrix level (Off refuses, Ask prompts in
/// Faro, Auto runs) — and shows up in the Bridge log.
async fn open_session(
    profile: &ConnectionProfile,
    access: Access,
    kind: &str,
    summary: impl Into<String>,
) -> Result<Session> {
    authorize_direct(profile, access, kind, &summary.into())?;
    let verifier: Arc<dyn HostKeyVerifier> = Arc::new(CliHostKeyVerifier);
    faro_open_session(profile, verifier).await
}

fn fs_for(session: &Session) -> Box<dyn RemoteFs> {
    faro_lib::commands::fs_for_session(session)
}

// ---- Host-key verifier for the CLI -------------------------------------

struct CliHostKeyVerifier;

#[async_trait]
impl HostKeyVerifier for CliHostKeyVerifier {
    async fn decide(
        &self,
        host: &str,
        port: u16,
        key_type: &str,
        fingerprint: &str,
        stored_fingerprint: Option<&str>,
        kind: HostPromptKind,
    ) -> Result<HostDecision, russh::Error> {
        match kind {
            HostPromptKind::Unknown => {
                eprintln!("\n{}", warn("Unknown host key:"));
                eprintln!("  host        {host}:{port}");
                eprintln!("  fingerprint {fingerprint} ({key_type})");
            }
            HostPromptKind::Mismatch => {
                eprintln!("\n{}", warn("Host key changed (possible MITM):"));
                eprintln!("  host        {host}:{port}");
                eprintln!("  server      {fingerprint} ({key_type})");
                if let Some(saved) = stored_fingerprint {
                    eprintln!("  saved       {saved}");
                }
            }
        }
        eprint!("Accept this key? [t]rust+save / [a]ccept once / [r]eject> ");
        let _ = io::stderr().flush();
        let mut line = String::new();
        if io::stdin().read_line(&mut line).is_err() {
            return Ok(HostDecision::Reject);
        }
        match line.trim().to_ascii_lowercase().as_str() {
            "t" | "trust" | "y" | "yes" => Ok(HostDecision::Trust),
            "a" | "accept" | "o" | "once" => Ok(HostDecision::Accept),
            _ => Ok(HostDecision::Reject),
        }
    }
}

fn warn(s: &str) -> String {
    format!("\x1b[33m⚠ {s}\x1b[0m")
}

fn dim(s: &str) -> String {
    format!("\x1b[2m{s}\x1b[0m")
}

// ---- Subcommands -------------------------------------------------------

async fn cmd_ls(store: &ProfileStore, raw: &str, bytes: bool) -> Result<()> {
    let entries = match parse_target(raw) {
        Target::Local(p) => faro_lib::remotefs::local::LocalFs.list_dir(&p).await?,
        Target::Remote { profile_name, path } => {
            let profile = find_profile(store, &profile_name).await?;
            let session = open_session(&profile, Access::Read, "read", format!("ls {path}")).await?;
            let fs = fs_for(&session);
            fs.list_dir(&path).await?
        }
    };

    let mut entries = entries;
    entries.sort_by(|a, b| match (a.kind, b.kind) {
        (FileKind::Directory, FileKind::Directory) | (_, _) if a.kind == b.kind => {
            a.name.cmp(&b.name)
        }
        (FileKind::Directory, _) => std::cmp::Ordering::Less,
        (_, FileKind::Directory) => std::cmp::Ordering::Greater,
        _ => a.name.cmp(&b.name),
    });

    for e in entries {
        print_entry(&e, bytes);
    }
    Ok(())
}

fn print_entry(e: &DirEntry, bytes: bool) {
    let kind = match e.kind {
        FileKind::Directory => "d",
        FileKind::Symlink => "l",
        FileKind::File => "-",
        FileKind::Other => "?",
    };
    let size = if e.kind == FileKind::Directory {
        String::new()
    } else if bytes {
        format!("{}", e.size)
    } else {
        fmt_bytes(e.size)
    };
    let mode = e
        .mode
        .map(|m| format!("{:o}", m & 0o777))
        .unwrap_or_else(|| "---".into());
    println!(
        "{kind} {mode:>4}  {size:>10}  {name}",
        name = e.name
    );
    let _ = e.modified;
}

/// Run `fut` under an optional time limit. `None` means the limit passed
/// before it finished. A server can accept the connection and then stall on
/// the command itself, which nothing else here would ever end.
async fn within_limit<T>(timeout_ms: Option<u64>, fut: impl std::future::Future<Output = T>) -> Option<T> {
    match timeout_ms {
        Some(ms) => tokio::time::timeout(std::time::Duration::from_millis(ms), fut).await.ok(),
        None => Some(fut.await),
    }
}

async fn cmd_exec(
    store: &ProfileStore,
    profile_name: &str,
    timeout_ms: Option<u64>,
    command: &[String],
) -> Result<()> {
    let profile = find_profile(store, profile_name).await?;
    let session = open_session(&profile, Access::Exec, "exec", command.join(" ")).await?;
    let Session::Ssh(ssh) = session else {
        bail!(
            "`exec` needs an SSH/SFTP profile; `{}` is {}",
            profile.name,
            profile.protocol
        );
    };
    let cmd = command.join(" ");
    let Some(out) = within_limit(timeout_ms, ssh.exec(&cmd)).await else {
        // Same exit code as a timed-out `agent exec`.
        eprintln!("{}", warn("command timed out before finishing"));
        report_direct_failure("timed out");
        std::process::exit(124)
    };
    let out = out.with_context(|| format!("exec `{cmd}`"))?;

    let mut so = io::stdout();
    so.write_all(out.stdout.as_bytes()).ok();
    so.flush().ok();
    if !out.stderr.is_empty() {
        let mut se = io::stderr();
        se.write_all(out.stderr.as_bytes()).ok();
        se.flush().ok();
    }
    // Propagate the remote command's exit code as our own (and log a failure
    // in the Bridge first — process::exit skips `run`'s reporting).
    let code = out.exit_code.unwrap_or(0);
    if code != 0 {
        report_direct_failure(&format!("exit {code}"));
    }
    std::process::exit(code)
}

#[derive(Clone, Copy, Debug, clap::ValueEnum)]
enum CpOverwrite {
    Skip,
    Newer,
    Always,
}

struct CpFlags {
    recursive: bool,
    dry_run: bool,
    json: bool,
    overwrite: CpOverwrite,
    verify: bool,
    rules: Option<String>,
}

async fn cmd_cp(store: &ProfileStore, src: &str, dst: &str, flags: &CpFlags) -> Result<()> {
    let src_t = parse_target(src);
    let dst_t = parse_target(dst);

    // The planning flags only apply between two connections. Refuse them for
    // a local side instead of silently copying one file (or failing on a
    // folder): folders between this PC and a connection go through `sync`.
    let between = matches!((&src_t, &dst_t), (Target::Remote { .. }, Target::Remote { .. }));
    if !between && (flags.recursive || flags.dry_run || flags.json || flags.verify || flags.rules.is_some()) {
        bail!(
            "--recursive, --dry-run, --json, --verify and --rules work for copies between two connections \
             (a:/path b:/path). For a folder between this PC and a connection, use `faro-cli sync`."
        );
    }

    match (src_t, dst_t) {
        // local → local
        (Target::Local(s), Target::Local(d)) => {
            let bytes = tokio::fs::copy(&s, &d)
                .await
                .with_context(|| format!("copy {s} -> {d}"))?;
            println!("Copied {} ({})", d, fmt_bytes(bytes));
        }
        // upload: local → remote
        (Target::Local(local_path), Target::Remote { profile_name, path: dest }) => {
            let profile = find_profile(store, &profile_name).await?;
            let session = open_session(&profile, Access::Write, "upload", format!("cp {local_path} -> {dest}")).await?;
            let dest_parent = parent_of(&dest);
            let name = if dest.ends_with('/') { basename(&local_path) } else { basename(&dest) };
            let parent = if dest.ends_with('/') { dest.trim_end_matches('/').to_string() } else { dest_parent };
            upload_file(&session, &local_path, &parent, &name).await?;
        }
        // download: remote → local
        (Target::Remote { profile_name, path: src }, Target::Local(destination)) => {
            let profile = find_profile(store, &profile_name).await?;
            let session = open_session(&profile, Access::Write, "download", format!("cp {src} -> {destination}")).await?;
            let target = if std::path::Path::new(&destination).is_dir() || destination.ends_with(['/', '\\']) {
                PathBuf::from(&destination).join(basename(&src))
            } else { PathBuf::from(&destination) };
            download_file_to(&session, &src, &target).await?;
        }
        (
            Target::Remote { profile_name: src_name, path: src_path },
            Target::Remote { profile_name: dst_name, path: dst_path },
        ) => {
            cmd_cp_between(store, &src_name, &src_path, &dst_name, &dst_path, flags).await?;
        }
    }
    Ok(())
}

/// Connection → connection copy (Plan 34 Phase 1): scan, plan with the same
/// planner the app uses, then copy file by file through a private temp folder
/// (or server-side within one object-store connection).
async fn cmd_cp_between(
    store: &ProfileStore,
    src_name: &str,
    src_path: &str,
    dst_name: &str,
    dst_path: &str,
    flags: &CpFlags,
) -> Result<()> {
    use faro_lib::copyto::{self, CopyOptions, ItemAction, Overwrite, Source};

    let src_profile = find_profile(store, src_name).await?;
    let dst_profile = find_profile(store, dst_name).await?;
    let summary = format!("cp {src_name}:{src_path} -> {dst_name}:{dst_path}");
    let src_session = open_session(&src_profile, Access::Read, "download", summary.clone()).await?;
    let dst_session = open_session(&dst_profile, Access::Write, "upload", summary).await?;
    let src_fs = fs_for(&src_session);
    let dst_fs = fs_for(&dst_session);

    // What is the source?
    let trimmed = src_path.trim_end_matches('/');
    let src_base = basename(trimmed);
    let src_entry = src_fs
        .list_dir(&parent_of(trimmed))
        .await
        .with_context(|| format!("list {}", parent_of(trimmed)))?
        .into_iter()
        .find(|e| e.name == src_base)
        .ok_or_else(|| anyhow!("{src_name}:{src_path} not found"))?;
    let is_dir = matches!(src_entry.kind, FileKind::Directory);
    if is_dir && !flags.recursive {
        bail!("{src_name}:{src_path} is a folder; pass --recursive to copy it");
    }

    // Into an existing folder (or a path ending in `/`) keeps the source's
    // name; otherwise the destination path names the copy.
    let dst_trim = dst_path.trim_end_matches('/');
    let into_dir = dst_path.ends_with('/') || dst_trim.is_empty() || dst_fs.list_dir(dst_trim).await.is_ok();
    let (dest_dir, name) = if into_dir {
        (if dst_trim.is_empty() { "/".to_string() } else { dst_trim.to_string() }, src_base.clone())
    } else {
        (parent_of(dst_trim), basename(dst_trim))
    };

    let tree = if is_dir {
        faro_lib::scan::walk_tree(src_fs.as_ref(), trimmed).await?
    } else {
        copyto::single_file_tree(
            &name,
            &src_entry.path,
            src_entry.size,
            src_entry.modified.unwrap_or(0),
            src_entry.etag.clone(),
        )
    };
    let opts = CopyOptions {
        overwrite: match flags.overwrite {
            CpOverwrite::Skip => Overwrite::Skip,
            CpOverwrite::Newer => Overwrite::Newer,
            CpOverwrite::Always => Overwrite::Always,
        },
        verify: flags.verify,
        rule_set: flags.rules.clone(),
    };
    let dest_tree = faro_lib::scan::destination_tree(dst_fs.as_ref(), &dest_dir).await?;
    // Rules that use the date taken / camera / tags read the app's file index.
    let facts = match faro_lib::db::Db::open(&default_data_dir()?.join("faro.db")) {
        Ok(db) => faro_lib::rules::facts_from_index(std::sync::Arc::new(db), src_profile.id.clone()),
        Err(_) => faro_lib::rules::facts_none(),
    };
    let namer = faro_lib::rules::load_namer(&default_data_dir()?, opts.rule_set.as_deref(), facts)?;
    let plan = copyto::plan(&[Source { name, tree, is_dir }], &dest_dir, &dest_tree, &opts, namer.as_ref());

    if flags.dry_run {
        if flags.json {
            println!("{}", serde_json::to_string_pretty(&plan)?);
        } else {
            for it in &plan.items {
                let verb = match it.action {
                    ItemAction::Copy => "copy",
                    ItemAction::Overwrite => "replace",
                    ItemAction::Skip => "skip",
                };
                println!("{verb:<8} {} -> {}", it.source, it.dest);
            }
            println!(
                "{} to copy ({}), {} skipped, {} renamed, {} name clashes",
                plan.files_to_copy,
                fmt_bytes(plan.bytes_to_copy),
                plan.skipped,
                plan.renamed,
                plan.collisions
            );
        }
        return Ok(());
    }

    for dir in &plan.directories {
        let _ = dst_fs.create_dir(dir).await;
    }
    let same_object_store = src_profile.id == dst_profile.id && matches!(dst_session, Session::Object(_));
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let staging = std::env::temp_dir().join(format!("faro-cp-{}-{nonce}", std::process::id()));
    let mut results = std::collections::HashMap::new();
    let (mut ok, mut failed) = (0u64, 0u64);
    for it in plan.items.iter().filter(|i| i.action != ItemAction::Skip) {
        let res: Result<()> = async {
            if same_object_store {
                if let Session::Object(obj) = &dst_session {
                    faro_lib::remotefs::object::ObjectFs::new(obj.clone())
                        .server_copy(&it.source, &it.dest)
                        .await?;
                }
            } else {
                let local = staging.join(basename(&it.dest));
                download_file_to(&src_session, &it.source, &local).await?;
                let up = upload_file(&dst_session, &local.to_string_lossy(), &parent_of(&it.dest), &basename(&it.dest)).await;
                let _ = tokio::fs::remove_file(&local).await;
                up?;
            }
            if flags.verify {
                let landed = dst_fs
                    .list_dir(&parent_of(&it.dest))
                    .await?
                    .into_iter()
                    .find(|e| e.name == basename(&it.dest))
                    .ok_or_else(|| anyhow!("verify: {} not found after copy", it.dest))?;
                if landed.size != it.size {
                    bail!("verify: {} is {} bytes, source {}", it.dest, landed.size, it.size);
                }
            }
            Ok(())
        }
        .await;
        match res {
            Ok(()) => {
                ok += 1;
                results.insert(it.dest.clone(), "ok".to_string());
                if !flags.json {
                    println!("copied   {}", it.dest);
                }
            }
            Err(e) => {
                failed += 1;
                results.insert(it.dest.clone(), format!("error: {e:#}"));
                if !flags.json {
                    eprintln!("failed   {}: {e:#}", it.dest);
                }
            }
        }
    }
    let _ = tokio::fs::remove_dir_all(&staging).await;
    if flags.json {
        let items: Vec<_> = plan
            .items
            .iter()
            .map(|i| {
                serde_json::json!({
                    "source": i.source,
                    "dest": i.dest,
                    "size": i.size,
                    "result": results.get(&i.dest).cloned().unwrap_or_else(|| "skipped".into()),
                })
            })
            .collect();
        println!(
            "{}",
            serde_json::json!({ "copied": ok, "failed": failed, "skipped": plan.skipped, "items": items })
        );
    } else {
        println!("{ok} copied, {} skipped, {failed} failed", plan.skipped);
    }
    if failed > 0 {
        bail!("{failed} file(s) failed");
    }
    Ok(())
}

async fn cmd_mv(store: &ProfileStore, src: &str, dst: &str) -> Result<()> {
    let src_t = parse_target(src);
    let dst_t = parse_target(dst);
    match (src_t, dst_t) {
        (Target::Local(s), Target::Local(d)) => {
            tokio::fs::rename(&s, &d)
                .await
                .with_context(|| format!("rename {s} -> {d}"))?;
        }
        (
            Target::Remote { profile_name: s_p, path: s_path },
            Target::Remote { profile_name: d_p, path: d_path },
        ) if s_p == d_p => {
            let profile = find_profile(store, &s_p).await?;
            let session = open_session(&profile, Access::Write, "write", format!("mv {s_path} -> {d_path}")).await?;
            fs_for(&session).rename(&s_path, &d_path).await?;
        }
        _ => bail!("mv must stay within a single profile or be fully local"),
    }
    Ok(())
}

async fn cmd_rm(store: &ProfileStore, raw: &str, recursive: bool) -> Result<()> {
    match parse_target(raw) {
        Target::Local(p) => {
            faro_lib::remotefs::local::LocalFs.delete(&p, recursive).await?;
        }
        Target::Remote { profile_name, path } => {
            let profile = find_profile(store, &profile_name).await?;
            let session = open_session(&profile, Access::Write, "write", format!("rm{} {path}", if recursive { " -r" } else { "" })).await?;
            fs_for(&session).delete(&path, recursive).await?;
        }
    }
    Ok(())
}

async fn cmd_mkdir(store: &ProfileStore, raw: &str) -> Result<()> {
    match parse_target(raw) {
        Target::Local(p) => {
            faro_lib::remotefs::local::LocalFs.create_dir(&p).await?;
        }
        Target::Remote { profile_name, path } => {
            let profile = find_profile(store, &profile_name).await?;
            let session = open_session(&profile, Access::Write, "write", format!("mkdir {path}")).await?;
            fs_for(&session).create_dir(&path).await?;
        }
    }
    Ok(())
}

async fn cmd_sync(
    store: &ProfileStore,
    local: &str,
    remote: &str,
    direction: Dir,
    mirror: bool,
    dry_run: bool,
) -> Result<()> {
    let local_path = match parse_target(local) {
        Target::Local(p) => p,
        Target::Remote { .. } => bail!("sync's first argument must be a local path"),
    };
    let (profile_name, remote_path) = match parse_target(remote) {
        Target::Remote { profile_name, path } => (profile_name, path),
        Target::Local(_) => bail!("sync's second argument must be `profile:/path`"),
    };
    let profile = find_profile(store, &profile_name).await?;
    let session = open_session(&profile, if dry_run { Access::Read } else { Access::Write }, "sync", format!("sync {local_path} {remote_path}{}", if dry_run { " (dry run)" } else { "" })).await?;

    let local_fs: Box<dyn RemoteFs> = Box::new(faro_lib::remotefs::local::LocalFs);
    let remote_fs = fs_for(&session);
    let dir = match direction {
        Dir::Push => faro_lib::sync::SyncDirection::LocalToRemote,
        Dir::Pull => faro_lib::sync::SyncDirection::RemoteToLocal,
    };
    let strategy = if mirror {
        faro_lib::sync::SyncStrategy::Mirror
    } else {
        faro_lib::sync::SyncStrategy::Additive
    };

    if !dry_run {
        faro_lib::sync::journal::recover(local_fs.as_ref(), "local", &local_path).await?;
        faro_lib::sync::journal::recover(remote_fs.as_ref(), &faro_lib::sync::recovery::destination_key(&profile, false), &remote_path).await?;
    }
    let plan = faro_lib::sync::plan(
        local_fs.as_ref(),
        remote_fs.as_ref(),
        &local_path,
        &remote_path,
        dir,
        strategy,
    )
    .await?;

    eprintln!(
        "\n{}\n  copies   {}\n  deletes  {}\n  bytes    {}",
        dim(&format!(
            "Plan: {} → {} ({})",
            local_path,
            remote_path,
            if mirror { "mirror" } else { "additive" }
        )),
        plan.copies.len(),
        plan.deletes.len(),
        fmt_bytes(plan.total_bytes),
    );

    if dry_run {
        for c in plan.copies.iter().take(50) {
            eprintln!(
                "  {}  {}  {}",
                reason_label(&c.reason),
                fmt_bytes(c.size),
                c.relative
            );
        }
        if plan.copies.len() > 50 {
            eprintln!("  …and {} more", plan.copies.len() - 50);
        }
        for d in plan.deletes.iter().take(50) {
            eprintln!("  delete  {}  {}", fmt_bytes(d.size), d.relative);
        }
        if plan.deletes.len() > 50 {
            eprintln!("  …and {} more deletes", plan.deletes.len() - 50);
        }
        return Ok(());
    }

    if plan.copies.is_empty() && plan.deletes.is_empty() && plan.directories.is_empty() {
        eprintln!("Already in sync.");
        return Ok(());
    }

    let destination_fs: &dyn RemoteFs = match direction {
        Dir::Push => remote_fs.as_ref(),
        Dir::Pull => local_fs.as_ref(),
    };
    faro_lib::sync::recovery::validate_plan(destination_fs, &plan).await?;
    let recovery_root = faro_lib::sync::recovery::destination_root(&plan);
    let recovery_batch = faro_lib::sync::recovery::new_batch();
    for directory in &plan.directories {
        match direction {
            Dir::Push => remote_fs.create_dir(directory).await?,
            Dir::Pull => tokio::fs::create_dir_all(directory).await?,
        }
    }
    let bar = ProgressBar::new(plan.copies.len() as u64);
    bar.set_style(
        ProgressStyle::with_template("{bar:30.cyan/blue} {pos:>3}/{len:3} {msg}")
            .unwrap(),
    );
    for c in &plan.copies {
        bar.set_message(c.relative.clone());
        let stage = c.destination_state.as_ref().map(|previous| faro_lib::sync::recovery::StagedReplacement {
            destination_key: Some(faro_lib::sync::recovery::destination_key(&profile, matches!(direction, Dir::Pull))),
            root: recovery_root.to_string(), batch: faro_lib::sync::recovery::new_batch(),
            relative: c.relative.clone(), expected: previous.clone(), size: c.size,
        });
        let guard = if let Some(stage) = &stage { faro_lib::sync::journal::begin(stage)? } else { None };
        let destination = if let Some(stage) = &stage {
            stage.prepare(destination_fs).await?;
            stage.path()
        } else {
            faro_lib::sync::recovery::check_missing(destination_fs, recovery_root, &c.relative).await?;
            c.destination_path.clone()
        };
        match direction {
            Dir::Push => {
                let dest_parent = parent_of(&destination);
                upload_file(&session, &c.source_path, &dest_parent, &basename(&c.source_path))
                    .await?;
            }
            Dir::Pull => {
                let dest_parent = parent_of(&destination);
                tokio::fs::create_dir_all(&dest_parent).await.ok();
                download_file(&session, &c.source_path, &dest_parent).await?;
            }
        }
        if let Some(stage) = &stage {
            stage.publish_guarded(destination_fs, guard).await?;
        }
        bar.inc(1);
    }
    bar.finish_and_clear();

    for d in &plan.deletes {
        let fs: &dyn RemoteFs = match direction {
            Dir::Push => remote_fs.as_ref(),
            Dir::Pull => local_fs.as_ref(),
        };
        faro_lib::sync::recovery::preserve(fs, recovery_root, &recovery_batch, &d.relative,
            d.destination_state.as_ref().ok_or_else(|| anyhow!("Missing sync preview; re-plan"))?).await?;
    }
    eprintln!("Sync complete. Previous versions are kept under {recovery_root}/.faro-sync-recovery/; restore them through Faro’s Sync dialog or move them back manually.");
    Ok(())
}

// ---- Directory diff ----------------------------------------------------

/// One side of a diff: a local path, or an opened remote session + path. The
/// session is kept alive because `--hash` reads bytes through it after the walk.
enum DiffSide {
    Local(String),
    Remote { session: Session, path: String },
}

/// Parse a diff side. Same rules as `parse_target`, plus an explicit `local:`
/// prefix (the plan's documented syntax) that forces the local filesystem even
/// where a same-named profile exists.
fn parse_diff_target(raw: &str) -> Target {
    if let Some((name, path)) = raw.split_once(':') {
        if name.eq_ignore_ascii_case("local") {
            return Target::Local(path.to_string());
        }
    }
    parse_target(raw)
}

async fn resolve_diff_side(store: &ProfileStore, raw: &str) -> Result<DiffSide> {
    match parse_diff_target(raw) {
        Target::Local(p) => Ok(DiffSide::Local(p)),
        Target::Remote { profile_name, path } => {
            let profile = find_profile(store, &profile_name).await?;
            let session = open_session(&profile, Access::Read, "diff", format!("diff {path}")).await?;
            Ok(DiffSide::Remote { session, path })
        }
    }
}

async fn cmd_diff(
    store: &ProfileStore,
    a: &str,
    b: &str,
    hash: bool,
    json: bool,
    all: bool,
) -> Result<()> {
    let side_a = resolve_diff_side(store, a).await?;
    let side_b = resolve_diff_side(store, b).await?;

    let fs_a: Box<dyn RemoteFs> = match &side_a {
        DiffSide::Local(_) => Box::new(faro_lib::remotefs::local::LocalFs),
        DiffSide::Remote { session, .. } => fs_for(session),
    };
    let fs_b: Box<dyn RemoteFs> = match &side_b {
        DiffSide::Local(_) => Box::new(faro_lib::remotefs::local::LocalFs),
        DiffSide::Remote { session, .. } => fs_for(session),
    };

    let (root_a, sess_a) = match &side_a {
        DiffSide::Local(p) => (p.as_str(), None),
        DiffSide::Remote { session, path } => (path.as_str(), Some(session)),
    };
    let (root_b, sess_b) = match &side_b {
        DiffSide::Local(p) => (p.as_str(), None),
        DiffSide::Remote { session, path } => (path.as_str(), Some(session)),
    };

    if !json {
        eprintln!(
            "{}",
            dim(&format!(
                "Diffing {} ↔ {}{}",
                root_a,
                root_b,
                if hash { " (hashing content)" } else { "" }
            ))
        );
    }

    let result = faro_lib::diff::diff(
        fs_a.as_ref(),
        root_a,
        sess_a,
        fs_b.as_ref(),
        root_b,
        sess_b,
        hash,
    )
    .await?;

    if json {
        println!("{}", serde_json::to_string_pretty(&result)?);
    } else {
        print_diff_human(&result, all);
    }

    // Conventional diff exit code: 0 when identical, 1 when the trees differ.
    let s = &result.summary;
    let differ = s.only_in_a + s.only_in_b + s.different;
    if result.entries.iter().any(|e| e.hash_error.is_some()) {
        bail!("content comparison incomplete: one or more files could not be hashed");
    }
    std::process::exit(if differ == 0 { 0 } else { 1 })
}

fn print_diff_human(result: &faro_lib::diff::DiffResult, all: bool) {
    use faro_lib::diff::{DiffClass, DiffReason};

    let mut shown = 0usize;
    for e in &result.entries {
        if e.class == DiffClass::Same && !all {
            continue;
        }
        let (marker, detail) = match e.class {
            DiffClass::OnlyInA => (
                "\x1b[36mA only\x1b[0m",
                e.a_size.map(fmt_bytes).unwrap_or_default(),
            ),
            DiffClass::OnlyInB => (
                "\x1b[35mB only\x1b[0m",
                e.b_size.map(fmt_bytes).unwrap_or_default(),
            ),
            DiffClass::Different => {
                let why = match e.reason {
                    Some(DiffReason::Size) => format!(
                        "size {} → {}",
                        e.a_size.map(fmt_bytes).unwrap_or_default(),
                        e.b_size.map(fmt_bytes).unwrap_or_default()
                    ),
                    Some(DiffReason::Content) => "content".to_string(),
                    None => String::new(),
                };
                ("\x1b[33mdiffer\x1b[0m", why)
            }
            DiffClass::Same => ("\x1b[2msame\x1b[0m  ", String::new()),
        };
        let hash_note = if e.hash_error.is_some() {
            dim("  [hash unavailable]")
        } else {
            String::new()
        };
        if detail.is_empty() {
            println!("{marker}  {}{hash_note}", e.relative);
        } else {
            println!("{marker}  {}  {}{hash_note}", e.relative, dim(&detail));
        }
        shown += 1;
    }

    if shown == 0 {
        if result.entries.iter().any(|e| e.hash_error.is_some()) {
            eprintln!("Comparison incomplete: some files could not be hashed.");
        } else {
            eprintln!("Trees are identical.");
        }
    }

    let s = &result.summary;
    eprintln!(
        "\n{}",
        dim(&format!(
            "{} only in A · {} only in B · {} differ · {} same{}",
            s.only_in_a,
            s.only_in_b,
            s.different,
            s.same,
            if result.hashed { " (hashed)" } else { "" }
        ))
    );
}

// ---- Duplicate finder --------------------------------------------------

async fn cmd_dedupe(
    store: &ProfileStore,
    target: &str,
    hash: bool,
    json: bool,
    delete: bool,
    yes: bool,
) -> Result<()> {
    use faro_lib::dedupe::{self, DedupeMode};

    if delete && !yes {
        anyhow::bail!("--delete permanently removes files; pass --yes to confirm");
    }

    // Resolve the target to a RemoteFs + optional live session (local = None).
    // parse_diff_target also honors the explicit `local:` prefix.
    let (fs, session, root): (Box<dyn RemoteFs>, Option<Session>, String) = match parse_diff_target(target) {
        Target::Local(p) => (Box::new(faro_lib::remotefs::local::LocalFs), None, p),
        Target::Remote { profile_name, path } => {
            let profile = find_profile(store, &profile_name).await?;
            let session = open_session(&profile, if delete { Access::Write } else { Access::Read }, "search", format!("dedupe {path}{}", if delete { " --delete" } else { "" })).await?;
            let root = path.clone();
            (fs_for(&session), Some(session), root)
        }
    };

    let mode = if hash { DedupeMode::Hash } else { DedupeMode::Name };
    if !json {
        eprintln!(
            "{}",
            dim(&format!(
                "Scanning {} for duplicates{}…",
                root,
                if hash { " (hashing content)" } else { "" }
            ))
        );
    }

    let result = dedupe::find_duplicates(fs.as_ref(), &root, session.as_ref(), mode).await?;

    if json {
        println!("{}", serde_json::to_string_pretty(&result)?);
    } else {
        print_dedupe_human(&result);
    }

    if delete {
        let paths = dedupe::duplicate_paths(&result);
        if paths.is_empty() {
            eprintln!("Nothing to delete.");
            return Ok(());
        }
        let mut failed = 0usize;
        for p in &paths {
            match fs.delete(p, false).await {
                Ok(()) => {
                    if !json {
                        println!("{}", dim(&format!("deleted  {p}")));
                    }
                }
                Err(e) => {
                    failed += 1;
                    eprintln!("failed   {p}: {e}");
                }
            }
        }
        eprintln!(
            "{}",
            dim(&format!(
                "Deleted {} of {} duplicates{}.",
                paths.len() - failed,
                paths.len(),
                if failed > 0 { format!(" ({failed} failed)") } else { String::new() }
            ))
        );
        if failed > 0 {
            std::process::exit(1);
        }
    }

    Ok(())
}

fn print_dedupe_human(result: &faro_lib::dedupe::DedupeResult) {
    if result.groups.is_empty() {
        eprintln!("No duplicates found.");
    }
    for g in &result.groups {
        let wasted = g.size * (g.files.len() - 1) as u64;
        println!(
            "\x1b[33mgroup\x1b[0m  {}  {}",
            g.key,
            dim(&format!(
                "({} files · {} each · {} wasted)",
                g.files.len(),
                fmt_bytes(g.size),
                fmt_bytes(wasted)
            ))
        );
        for (i, f) in g.files.iter().enumerate() {
            if i == g.keep {
                println!("\x1b[32m  keep\x1b[0m  {}", f.path);
            } else {
                println!("  \x1b[31mdup\x1b[0m   {}", f.path);
            }
        }
    }
    let s = &result.summary;
    eprintln!(
        "\n{}",
        dim(&format!(
            "{} groups · {} duplicates · {} wasted · {} files scanned{}{}",
            s.groups,
            s.duplicate_files,
            fmt_bytes(s.wasted_bytes),
            s.files_scanned,
            if result.mode == faro_lib::dedupe::DedupeMode::Hash { " · hashed" } else { "" },
            if s.hash_errors > 0 { format!(" · {} hash errors", s.hash_errors) } else { String::new() }
        ))
    );
}

// ---- Fleet search ------------------------------------------------------

#[allow(clippy::too_many_arguments)]
async fn cmd_search(
    store: &ProfileStore,
    target: &str,
    pattern: &str,
    content: bool,
    regex: bool,
    case_sensitive: bool,
    include: Vec<String>,
    exclude: Vec<String>,
    content_remote: bool,
    max: Option<usize>,
    json: bool,
) -> Result<()> {
    use faro_lib::search::{SearchKind, SearchQuery, DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_RESULTS};

    // Resolve the target to a RemoteFs + optional live session (local = None).
    let (fs, session, root): (Box<dyn RemoteFs>, Option<Session>, String) = match parse_target(target) {
        Target::Local(p) => (Box::new(faro_lib::remotefs::local::LocalFs), None, p),
        Target::Remote { profile_name, path } => {
            let profile = find_profile(store, &profile_name).await?;
            let session = open_session(&profile, Access::Read, "search", format!("search {path} for {pattern}")).await?;
            let fs = fs_for(&session);
            (fs, Some(session), path)
        }
    };
    let root = if root.trim().is_empty() { ".".to_string() } else { root };

    // `--regex` implies content search (a regex over names is unusual; the plan
    // scopes regex to content grep).
    let content = content || regex;
    let query = SearchQuery {
        pattern: pattern.to_string(),
        kind: if content { SearchKind::Content } else { SearchKind::Name },
        regex,
        case_sensitive,
        include_globs: include,
        exclude_globs: exclude,
        content_remote,
        max_results: max.unwrap_or(DEFAULT_MAX_RESULTS),
        max_file_bytes: DEFAULT_MAX_FILE_BYTES,
    };

    if !json {
        eprintln!(
            "{}",
            dim(&format!(
                "Searching {root} for {pattern:?}{}",
                if content { " (content)" } else { "" }
            ))
        );
    }

    let result = faro_lib::search::search(fs.as_ref(), session.as_ref(), &root, &query).await?;

    if json {
        println!("{}", serde_json::to_string_pretty(&result)?);
    } else {
        print_search_human(&result);
    }

    // grep convention: 0 when something matched, 1 when nothing did.
    std::process::exit(if result.hits.is_empty() { 1 } else { 0 })
}

fn print_search_human(result: &faro_lib::search::SearchResult) {
    use faro_lib::search::{SearchKind, SearchStrategy};

    for h in &result.hits {
        match result.kind {
            SearchKind::Name => {
                if h.is_dir {
                    println!("\x1b[34m{}/\x1b[0m", h.relative);
                } else {
                    println!("{}  {}", h.relative, dim(&fmt_bytes(h.size)));
                }
            }
            SearchKind::Content => {
                let line = h.line.unwrap_or(0);
                let preview = h.preview.as_deref().unwrap_or("");
                println!(
                    "\x1b[36m{}\x1b[0m:\x1b[33m{}\x1b[0m: {}",
                    h.relative, line, preview
                );
            }
        }
    }

    if result.hits.is_empty() {
        eprintln!("No matches.");
    }

    let s = &result.stats;
    let strat = match s.strategy {
        SearchStrategy::Generic => "walk",
        SearchStrategy::Shell => "exec",
        SearchStrategy::ObjectFlat => "object",
    };
    let mut summary = format!("{} hits · {strat}", result.hits.len());
    if s.truncated {
        summary.push_str(" · capped (more matches exist)");
    }
    if let Some(note) = &s.note {
        summary.push_str(&format!(" · {note}"));
    }
    eprintln!("\n{}", dim(&summary));
}

// ---- Authenticated fetch (Plan 10 Phase 5) -----------------------------

/// GET `url_str` through a saved HTTP(S) profile's stored Basic-Auth creds and
/// write the body to stdout. The profile is chosen explicitly (`--profile`) or
/// matched to the URL's host. The Authorization header is applied by the session
/// and never printed.
async fn cmd_fetch(
    store: &ProfileStore,
    url_str: &str,
    profile_opt: Option<String>,
    method: &str,
    data: Option<&str>,
    headers: &[String],
) -> Result<()> {
    let url = reqwest::Url::parse(url_str).with_context(|| format!("parse URL {url_str}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        bail!("fetch needs an http/https URL (got {})", url.scheme());
    }
    let host = url.host_str().ok_or_else(|| anyhow!("URL has no host"))?;
    let method = parse_method(method)?;
    let body = data.map(read_body).transpose()?;
    let fetchable =
        |p: &ConnectionProfile| matches!(p.protocol.as_str(), "http" | "https" | "wordpress");

    let profile = match profile_opt {
        Some(name) => {
            let p = find_profile(store, &name).await?;
            if !fetchable(&p) {
                bail!("`{}` is not an HTTP/HTTPS or WordPress profile", p.name);
            }
            p
        }
        None => {
            let profiles = store.list().await?;
            let matches: Vec<ConnectionProfile> = profiles
                .into_iter()
                .filter(|p| {
                    fetchable(p)
                        && profile_host(p).as_deref().map(|h| h.eq_ignore_ascii_case(host))
                            .unwrap_or(false)
                })
                .collect();
            match matches.len() {
                1 => matches.into_iter().next().unwrap(),
                0 => bail!(
                    "no saved HTTP profile matches host `{host}`. Add one in Faro, or pass \
                     --profile <name>."
                ),
                _ => bail!(
                    "more than one saved HTTP profile matches host `{host}`; pass --profile <name>."
                ),
            }
        }
    };

    let fetch_access = if matches!(method, reqwest::Method::GET | reqwest::Method::HEAD) {
        Access::Read
    } else {
        Access::Write
    };
    let session = open_session(&profile, fetch_access, "read", format!("fetch {method} {url_str}")).await?;
    let mut rb = match &session {
        Session::Http(http) => http.request(method.clone(), url),
        Session::WordPress(wp) => wp.request_url(method.clone(), url),
        _ => bail!("`{}` is not an HTTP/HTTPS or WordPress profile", profile.name),
    };
    for h in headers {
        let (k, v) = h
            .split_once(':')
            .ok_or_else(|| anyhow!("header `{h}` should look like `Name: value`"))?;
        rb = rb.header(k.trim(), v.trim());
    }
    if let Some(b) = body {
        let has_ct = headers
            .iter()
            .any(|h| h.to_ascii_lowercase().starts_with("content-type"));
        if !has_ct && serde_json::from_slice::<serde_json::Value>(&b).is_ok() {
            rb = rb.header("Content-Type", "application/json");
        }
        rb = rb.body(b);
    }
    let resp = rb.send().await.with_context(|| format!("{method} failed"))?;
    let status = resp.status();
    let body = resp.bytes().await.context("read response body")?;
    let mut so = io::stdout();
    so.write_all(&body).ok();
    so.flush().ok();
    if !status.is_success() {
        eprintln!("\n{}", warn(&format!("HTTP {}", status.as_u16())));
        std::process::exit(1);
    }
    Ok(())
}

/// The host of an HTTP(S) profile's URL (stored in `endpoint`), for matching a
/// `fetch` URL to a saved profile.
fn profile_host(p: &ConnectionProfile) -> Option<String> {
    if p.protocol == "wordpress" {
        let site = faro_lib::session::wordpress::profile_site(p);
        let base = faro_lib::session::wordpress::site_base(site).ok()?;
        return reqwest::Url::parse(&base).ok()?.host_str().map(|h| h.to_string());
    }
    let raw = p.endpoint.as_deref()?.trim();
    let with_scheme = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("https://{raw}")
    };
    reqwest::Url::parse(&with_scheme).ok()?.host_str().map(|h| h.to_string())
}

fn parse_method(m: &str) -> Result<reqwest::Method> {
    match m.to_ascii_uppercase().as_str() {
        "GET" => Ok(reqwest::Method::GET),
        "HEAD" => Ok(reqwest::Method::HEAD),
        "POST" => Ok(reqwest::Method::POST),
        "PUT" => Ok(reqwest::Method::PUT),
        "PATCH" => Ok(reqwest::Method::PATCH),
        "DELETE" => Ok(reqwest::Method::DELETE),
        other => bail!("unsupported method `{other}` (GET, HEAD, POST, PUT, PATCH, DELETE)"),
    }
}

/// A request body from `@file`, `-` (stdin) or literal text.
fn read_body(spec: &str) -> Result<Vec<u8>> {
    if spec == "-" {
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut io::stdin(), &mut buf).context("read stdin")?;
        Ok(buf)
    } else if let Some(path) = spec.strip_prefix('@') {
        std::fs::read(path).with_context(|| format!("read {path}"))
    } else {
        Ok(spec.as_bytes().to_vec())
    }
}

// ---- WordPress (Plan 25) ---------------------------------------------------

#[derive(Subcommand)]
enum WpCmd {
    /// Call any REST route: `rest GET /gf/v2/forms/1`, `rest PUT /gf/v2/forms/1 -d @form.json`.
    Rest {
        /// GET, POST, PUT, PATCH or DELETE.
        method: String,
        /// Route under /wp-json, e.g. `wp/v2/posts?per_page=5`. The leading `/`
        /// is optional (leave it off in Git Bash, which rewrites `/…` arguments).
        route: String,
        /// Request body: `@file`, `-` for stdin, or literal JSON.
        #[arg(long, short = 'd')]
        data: Option<String>,
    },
    /// List the site's REST routes ("what can I reach?"), optionally filtered.
    Routes {
        /// Only routes containing this text (e.g. `gf/v2`).
        filter: Option<String>,
    },
    /// List plugins, or `plugins activate|deactivate <slug>`.
    Plugins {
        /// `activate` or `deactivate`.
        action: Option<String>,
        /// Plugin slug (`akismet`) or id (`akismet/akismet`).
        plugin: Option<String>,
    },
    /// Site settings (`/wp/v2/settings`); pass a name to print one value.
    Options { name: Option<String> },
    /// Gravity Forms: list forms, or print one form (`forms 1`).
    Forms { id: Option<String> },
}

/// A REST route as typed: the leading `/` is optional. A drive-prefixed route
/// can only be Git Bash's MSYS path conversion (`/wp/v2` → `C:/Program
/// Files/Git/wp/v2`), so say so instead of sending it.
fn wp_route(route: &str) -> Result<String> {
    if is_windows_drive_path(route) {
        bail!(
            "`{route}` looks like Git Bash rewrote the route (MSYS path conversion). Leave off \
             the leading slash (`wp/v2/posts`), or re-run with `MSYS_NO_PATHCONV=1`."
        );
    }
    Ok(format!("/{}", route.trim_start_matches('/')))
}

async fn cmd_wp(store: &ProfileStore, connection: &str, action: WpCmd) -> Result<()> {
    let profile = find_profile(store, connection).await?;
    if profile.protocol != "wordpress" {
        bail!("`{}` is not a WordPress connection", profile.name);
    }
    let (wp_access, wp_summary) = match &action {
        WpCmd::Rest { method, route, .. } => {
            let write = !method.eq_ignore_ascii_case("GET") && !method.eq_ignore_ascii_case("HEAD");
            (if write { Access::Write } else { Access::Read }, format!("rest {method} {route}"))
        }
        WpCmd::Routes { .. } => (Access::Read, "routes".to_string()),
        WpCmd::Plugins { action: Some(a), plugin } => {
            (Access::Write, format!("plugins {a} {}", plugin.as_deref().unwrap_or("")))
        }
        WpCmd::Plugins { .. } => (Access::Read, "plugins".to_string()),
        WpCmd::Options { .. } => (Access::Read, "options".to_string()),
        WpCmd::Forms { .. } => (Access::Read, "forms".to_string()),
    };
    let session = open_session(&profile, wp_access, "read", format!("wp {wp_summary}")).await?;
    let Session::WordPress(wp) = session else {
        bail!("`{}` is not a WordPress connection", profile.name);
    };
    let print_json = |v: &serde_json::Value| {
        println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
    };
    match action {
        WpCmd::Rest { method, route, data } => {
            let method = parse_method(&method)?;
            let route = wp_route(&route)?;
            let body = data.as_deref().map(read_body).transpose()?;
            let resp = wp.rest(method, &route, body).await?;
            match serde_json::from_str::<serde_json::Value>(&resp.body) {
                Ok(v) => print_json(&v),
                Err(_) => println!("{}", resp.body),
            }
            if !(200..300).contains(&resp.status) {
                eprintln!("{}", warn(&format!("HTTP {}", resp.status)));
                std::process::exit(1);
            }
        }
        WpCmd::Routes { filter } => {
            for r in wp.routes() {
                if filter.as_deref().is_some_and(|f| !r.route.contains(f)) {
                    continue;
                }
                println!("{:<24} {}", r.methods.join(","), r.route);
            }
        }
        WpCmd::Plugins { action, plugin } => match action.as_deref() {
            None => {
                for p in wp.core_plugins().await? {
                    let s = |k: &str| p.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
                    println!("{:<10} {:<40} {}", s("status"), s("plugin"), s("version"));
                }
            }
            Some(a @ ("activate" | "deactivate")) => {
                let which = plugin.ok_or_else(|| anyhow!("which plugin? `plugins {a} <slug>`"))?;
                let v = wp.core_plugin_set(&which, a == "activate").await?;
                println!(
                    "{} {}",
                    v.get("plugin").and_then(|x| x.as_str()).unwrap_or(&which),
                    v.get("status").and_then(|x| x.as_str()).unwrap_or("")
                );
            }
            Some(other) => bail!("unknown plugins action `{other}` (activate, deactivate)"),
        },
        WpCmd::Options { name } => {
            let v = wp.json(reqwest::Method::GET, "/wp/v2/settings", None).await?;
            match name {
                Some(n) => print_json(
                    v.get(&n).ok_or_else(|| anyhow!("no setting `{n}` in /wp/v2/settings"))?,
                ),
                None => print_json(&v),
            }
        }
        WpCmd::Forms { id } => {
            if !wp.has_namespace("gf/v2") {
                bail!("Gravity Forms' REST API (gf/v2) isn't available on this site");
            }
            let route = match id {
                Some(id) => format!("/gf/v2/forms/{id}"),
                None => "/gf/v2/forms".to_string(),
            };
            print_json(&wp.json(reqwest::Method::GET, &route, None).await?);
        }
    }
    Ok(())
}

async fn cmd_profiles_list(store: &ProfileStore) -> Result<()> {
    let mut profiles = store.list().await?;
    if let Some(ids) = visible_profile_ids()? {
        profiles.retain(|p| ids.contains(&p.id));
    }
    if profiles.is_empty() {
        eprintln!("No profiles saved. Open the GUI to add one.");
        return Ok(());
    }
    for p in profiles {
        let suffix = match p.protocol.as_str() {
            "s3" | "azure" => format!(
                "{}://{}",
                p.protocol,
                p.bucket.as_deref().unwrap_or("?")
            ),
            _ => format!("{}@{}:{}", p.username, p.host, p.port),
        };
        println!("{:<24} {:<6} {}", p.name, p.protocol, suffix);
    }
    Ok(())
}

async fn cmd_profiles_show(store: &ProfileStore, name: &str) -> Result<()> {
    let p = find_profile(store, name).await?;
    if let Some(ids) = visible_profile_ids()? {
        if !ids.contains(&p.id) {
            bail!(
                "no profile named `{name}` is available here. Non-interactive faro-cli calls only \
                 see servers granted in Faro's Agent Bridge."
            );
        }
    }
    let mut json = serde_json::to_value(&p)?;
    // Redact the password / passphrase before printing.
    if let Some(obj) = json.as_object_mut() {
        if let Some(auth) = obj.get_mut("auth") {
            if let Some(auth_obj) = auth.as_object_mut() {
                if auth_obj.contains_key("password") {
                    auth_obj.insert("password".into(), serde_json::json!("<redacted>"));
                }
                if auth_obj.contains_key("passphrase") {
                    auth_obj.insert("passphrase".into(), serde_json::json!("<redacted>"));
                }
            }
        }
    }
    println!("{}", serde_json::to_string_pretty(&json)?);
    Ok(())
}

// ---- self-update (Plan 10 Phase 0b) ------------------------------------

/// GitHub repo the release assets live under (same as scripts/install-agentd.sh).
const RELEASE_REPO: &str = "jhd3197/Faro";

/// The release asset name matching this OS/arch — mirrors the `faro-cli` matrix
/// in `.github/workflows/release.yml` and the daemon installer's naming.
fn target_asset_name() -> Result<&'static str> {
    faro_lib::cli_updater::target_asset_name()
        .map_err(|e| anyhow!("{e}; build from source (cargo build -p faro-cli)"))
}

/// Ask GitHub for the latest release tag, normalised to a bare version
/// (`v1.4.0` → `1.4.0`).
fn latest_release_tag() -> Result<String> {
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(30))
        .build();
    let url = format!("https://api.github.com/repos/{RELEASE_REPO}/releases/latest");
    let resp = agent
        .get(&url)
        .set("User-Agent", "faro-cli-self-update")
        .set("Accept", "application/vnd.github+json")
        .call()
        .with_context(|| format!("query {url}"))?;
    let v: serde_json::Value = resp.into_json().context("parse GitHub release JSON")?;
    let tag = v
        .get("tag_name")
        .and_then(|t| t.as_str())
        .ok_or_else(|| anyhow!("the GitHub release response had no tag_name"))?;
    Ok(tag.trim_start_matches('v').to_string())
}

/// Release download URL for `asset`, at a specific tag or `latest`.
fn asset_url(tag: Option<&str>, asset: &str) -> String {
    match tag {
        Some(t) => format!("https://github.com/{RELEASE_REPO}/releases/download/{t}/{asset}"),
        None => format!("https://github.com/{RELEASE_REPO}/releases/latest/download/{asset}"),
    }
}

fn download_bytes(url: &str) -> Result<Vec<u8>> {
    use std::io::Read as _;
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(300))
        .build();
    let resp = agent
        .get(url)
        .set("User-Agent", "faro-cli-self-update")
        .call()
        .with_context(|| format!("download {url}"))?;
    let mut buf = Vec::new();
    resp.into_reader()
        .read_to_end(&mut buf)
        .context("read download body")?;
    Ok(buf)
}

/// Replace the binary at `target` with `new_bytes`. A running exe can't be
/// overwritten in place on Windows (and to stay crash-safe on Unix), so write the
/// new bytes to a sibling temp file on the same volume, then rename: on Unix an
/// atomic rename over the target (the running process keeps the old inode); on
/// Windows, move the current exe aside first (allowed while running), move the
/// new one in, and leave the `.old` for the OS to reap. Split out from
/// `current_exe()` so the swap mechanism is unit-testable on a temp file.
fn swap_binary_at(target: &std::path::Path, new_bytes: &[u8]) -> Result<()> {
    let dir = target
        .parent()
        .ok_or_else(|| anyhow!("target has no parent directory"))?;
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("faro-cli");
    let new_path = dir.join(format!("{file_name}.new"));
    std::fs::write(&new_path, new_bytes)
        .with_context(|| format!("write {}", new_path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&new_path, std::fs::Permissions::from_mode(0o755))
            .context("chmod +x the new binary")?;
        std::fs::rename(&new_path, target)
            .with_context(|| format!("replace {}", target.display()))?;
    }
    #[cfg(windows)]
    {
        let old_path = dir.join(format!("{file_name}.old"));
        let _ = std::fs::remove_file(&old_path); // clear a stale one
        std::fs::rename(target, &old_path).context("rename current exe aside")?;
        if let Err(e) = std::fs::rename(&new_path, target) {
            // Roll back so the user isn't left without a binary.
            let _ = std::fs::rename(&old_path, target);
            let _ = std::fs::remove_file(&new_path);
            return Err(anyhow::Error::new(e).context("move the new exe into place"));
        }
        let _ = std::fs::remove_file(&old_path); // often locked while running; ignore
    }
    Ok(())
}

fn cmd_self_update(tag: Option<String>, check: bool) -> Result<()> {
    let current = cli_version();
    let asset = target_asset_name()?;

    // Target version for reporting: the explicit tag, else GitHub's latest.
    let target_ver = match &tag {
        Some(t) => t.trim_start_matches('v').to_string(),
        None => latest_release_tag()?,
    };

    if check {
        println!("current: v{current}");
        println!("latest:  v{target_ver}");
        match (parse_semver(current), parse_semver(&target_ver)) {
            (Some(c), Some(l)) if c < l => {
                println!("→ an update is available — run `faro-cli self-update`");
            }
            (Some(_), Some(_)) => println!("→ already up to date"),
            _ => println!("→ could not compare versions"),
        }
        return Ok(());
    }

    // Skip a no-op update to latest when we're already current.
    if tag.is_none() {
        if let (Some(c), Some(l)) = (parse_semver(current), parse_semver(&target_ver)) {
            if c >= l {
                println!("faro-cli v{current} is already up to date.");
                return Ok(());
            }
        }
    }

    let url = asset_url(tag.as_deref(), asset);
    eprintln!("Downloading {asset} (v{target_ver})…");
    let bytes = download_bytes(&url)?;
    // A real faro-cli is multi-MB; a tiny body is an HTML error page (bad tag) or
    // a redirect that wasn't followed — refuse to install it over the binary.
    if bytes.len() < 200_000 {
        bail!(
            "downloaded asset is only {} bytes — that doesn't look like faro-cli (wrong --tag?)",
            bytes.len()
        );
    }
    let exe = std::env::current_exe().context("resolve the running faro-cli path")?;
    swap_binary_at(&exe, &bytes)?;
    println!("Updated faro-cli: v{current} → v{target_ver}");
    #[cfg(windows)]
    println!(
        "(this process keeps running the old code; the next `faro-cli` call uses the new binary)"
    );
    Ok(())
}

// ---- Agent Bridge client -----------------------------------------------
//
// `faro-cli agent …` talks to Faro's RUNNING Agent Bridge over localhost HTTP
// rather than opening its own connection. It reads the bridge URL + bearer
// token from the discovery file Faro writes while the bridge is on, so neither
// the user nor an AI agent ever handles a URL or token — and every call still
// goes through Faro's per-command approval and live console.

struct Endpoint {
    url: String,
    token: String,
    /// The running Faro app's version, published in the discovery file. Used to
    /// warn when this CLI binary is older than the app (Plan 10 Phase 0a).
    app_version: Option<String>,
}

/// Read the bridge URL + token from Faro's discovery file (same data dir the
/// GUI uses). A missing file means the bridge isn't running.
fn read_endpoint() -> Result<Endpoint> {
    let path = default_data_dir()?.join("agent-endpoint.json");
    let bytes = std::fs::read(&path).map_err(|_| {
        anyhow!(
            "Faro's Agent Bridge isn't running. Open Faro and turn on the Agent \
             Bridge (the master switch at the top of the Bridge panel)."
        )
    })?;
    let v: serde_json::Value = serde_json::from_slice(&bytes)
        .context("agent-endpoint.json is corrupt; toggle the Agent Bridge off and on in Faro")?;
    let url = v
        .get("url")
        .and_then(|x| x.as_str())
        .ok_or_else(|| anyhow!("agent-endpoint.json is missing `url`"))?
        .to_string();
    let token = v
        .get("token")
        .and_then(|x| x.as_str())
        .ok_or_else(|| anyhow!("agent-endpoint.json is missing `token`"))?
        .to_string();
    let app_version = v
        .get("version")
        .and_then(|x| x.as_str())
        .map(String::from);
    Ok(Endpoint { url, token, app_version })
}

/// This CLI binary's build version.
fn cli_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

use faro_lib::cli_updater::parse_semver;

/// Print a one-line stderr warning when this CLI is OLDER than the running Faro
/// app (Plan 10 Phase 0a). The app and `faro-cli` ship as separate downloads, so
/// the CLI silently lags after an app update — this turns a cryptic
/// `unexpected argument '--flag'` into a clear "your CLI is stale." Best-effort:
/// if either version is absent or unparseable, or the CLI is same/newer, it says
/// nothing.
fn warn_if_stale(ep: &Endpoint) {
    let Some(app) = ep.app_version.as_deref().and_then(parse_semver) else {
        return;
    };
    let Some(cli) = parse_semver(cli_version()) else {
        return;
    };
    if cli < app {
        eprintln!(
            "{}",
            warn(&format!(
                "faro-cli v{} is older than the running Faro app v{}; some commands/flags \
                 may be missing — update with `faro-cli self-update` or from Faro → Settings.",
                cli_version(),
                ep.app_version.as_deref().unwrap_or("?"),
            ))
        );
    }
}

/// POST a JSON body to a bridge route. The 180s timeout comfortably exceeds the
/// bridge's 120s approval window, so a call that's blocked waiting for the user
/// to click Approve in Faro doesn't time out on our side first.
fn http_post(ep: &Endpoint, route: &str, body: serde_json::Value) -> Result<serde_json::Value> {
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(180))
        .build();
    match agent
        .post(&format!("{}{}", ep.url, route))
        .set("Authorization", &format!("Bearer {}", ep.token))
        .set("Content-Type", "application/json")
        .send_json(body)
    {
        Ok(r) => Ok(r.into_json::<serde_json::Value>()?),
        Err(ureq::Error::Status(code, r)) => bail!("Agent Bridge error ({code}): {}", err_text(r, code)),
        Err(e) => bail!(
            "couldn't reach Faro's Agent Bridge at {} ({e}). Is Faro still running with the bridge on?",
            ep.url
        ),
    }
}

fn http_get(ep: &Endpoint, route: &str) -> Result<serde_json::Value> {
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(15))
        .build();
    match agent
        .get(&format!("{}{}", ep.url, route))
        .set("Authorization", &format!("Bearer {}", ep.token))
        .call()
    {
        Ok(r) => Ok(r.into_json::<serde_json::Value>()?),
        Err(ureq::Error::Status(code, r)) => bail!("Agent Bridge error ({code}): {}", err_text(r, code)),
        Err(e) => bail!(
            "couldn't reach Faro's Agent Bridge at {} ({e}). Is Faro still running with the bridge on?",
            ep.url
        ),
    }
}

/// Pull the bridge's `{error}` text out of a non-2xx response (falls back to the
/// status code).
fn err_text(r: ureq::Response, code: u16) -> String {
    r.into_json::<serde_json::Value>()
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
        .unwrap_or_else(|| format!("HTTP {code}"))
}

/// Map a friendly server name to a bridge session id (the REST routes need the
/// exact id). Mirrors the bridge's own MCP name resolution: exact id wins, then
/// a unique case-insensitive name; an ambiguous name errors rather than guesses.
fn resolve_server(ep: &Endpoint, name: &str) -> Result<String> {
    let body = http_get(ep, "/sessions")?;
    let sessions = body
        .get("sessions")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if sessions.is_empty() {
        bail!("no server has granted agent access yet — enable one in Faro's Agent Bridge panel");
    }
    if sessions
        .iter()
        .any(|s| s.get("id").and_then(|v| v.as_str()) == Some(name))
    {
        return Ok(name.to_string());
    }
    let matches: Vec<&serde_json::Value> = sessions
        .iter()
        .filter(|s| {
            s.get("name")
                .and_then(|v| v.as_str())
                .map(|n| n.eq_ignore_ascii_case(name))
                .unwrap_or(false)
        })
        .collect();
    match matches.len() {
        1 => Ok(matches[0]
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()),
        0 => {
            let names: Vec<&str> = sessions
                .iter()
                .filter_map(|s| s.get("name").and_then(|v| v.as_str()))
                .collect();
            bail!("no enabled server matches \"{name}\". Available: {}", names.join(", "))
        }
        _ => bail!(
            "\"{name}\" matches more than one connected server; pass the exact session id (see `faro-cli agent sessions`)"
        ),
    }
}

/// True when `p` starts with a Windows drive prefix (`C:\` or `C:/`).
fn is_windows_drive_path(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

/// Best-effort: is the connected server a Windows machine? Reads `/info`'s
/// `remote.os` (cached at connect for Faro Agents; `uname -s` for SSH). Any
/// failure or unknown OS → false, so the mangling guard errs toward firing.
fn server_is_windows(ep: &Endpoint, session_id: &str) -> bool {
    let Ok(body) = http_post(ep, "/info", serde_json::json!({ "sessionId": session_id })) else {
        return false;
    };
    body.get("remote")
        .and_then(|r| r.get("os"))
        .and_then(|v| v.as_str())
        .map(|os| os.eq_ignore_ascii_case("windows"))
        .unwrap_or(false)
}

/// Reject a remote-path argument that Git Bash / MSYS almost certainly mangled.
/// When a remote path arrives Windows-drive-prefixed (`C:\…` / `C:/…`) but the
/// target isn't actually a Windows machine, MSYS rewrote a POSIX path like
/// `/var/www` into `C:/Program Files/Git/var/www` *before* faro-cli saw it —
/// uploading there would silently land in a nonsense directory. Turn that into a
/// clear, actionable error (Plan 10 Phase 3). The `/info` round-trip only happens
/// on the drive-prefixed error path, so the common good path pays nothing.
fn guard_mangled_remote_path(ep: &Endpoint, session_id: &str, remote_path: &str) -> Result<()> {
    // Only pay for the OS lookup when the path actually looks mangled.
    let is_windows_target = is_windows_drive_path(remote_path) && server_is_windows(ep, session_id);
    check_mangled_remote_path(remote_path, is_windows_target)
}

/// True when `p` is a drive letter whose separator went missing — `C:UsersJuan`.
/// That is what an unquoted `C:\Users\Juan` becomes in bash/zsh, where each
/// backslash escapes the character after it. Windows reads the result as a
/// *drive-relative* path, so it resolves against the daemon's working directory
/// instead of failing — the upload lands somewhere real but wrong, silently.
fn is_collapsed_windows_path(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] != b'/' && b[2] != b'\\'
}

/// Pure decision behind [`guard_mangled_remote_path`], split out so the
/// reject/allow rule and its message are unit-testable without a live bridge.
fn check_mangled_remote_path(remote_path: &str, is_windows_target: bool) -> Result<()> {
    if is_collapsed_windows_path(remote_path) {
        bail!(
            "`{remote_path}` is missing its path separators — your shell ate the backslashes \
             (in bash, `C:\\Users\\Juan` collapses to `C:UsersJuan`). Windows would resolve that \
             against the server's current directory and put the file somewhere you didn't mean. \
             Use forward slashes (`C:/Users/Juan`) or single-quote the path ('C:\\Users\\Juan')."
        );
    }
    if !is_windows_drive_path(remote_path) || is_windows_target {
        return Ok(());
    }
    bail!(
        "that remote path looks like Git Bash rewrote it (MSYS path conversion turned a \
         POSIX path such as /var/www into `{remote_path}`). Re-run with `MSYS_NO_PATHCONV=1`, \
         prefix the path with `//` (e.g. `//var/www`), or drop text straight in with \
         `faro-cli agent write`."
    )
}

/// Read a script's bytes from a local file or stdin, returning the bytes plus a
/// friendly label (the filename, or "stdin") for Faro's console/audit. Used by
/// `agent exec --file/--stdin` and `agent script` (Plan 10 Phase 1).
fn read_script_source(file: Option<&str>, stdin: bool) -> Result<(Vec<u8>, String)> {
    if let Some(path) = file {
        let bytes = std::fs::read(path).with_context(|| format!("read script {path}"))?;
        Ok((bytes, format!("script {}", basename(path))))
    } else if stdin {
        use std::io::Read as _;
        let mut buf = Vec::new();
        io::stdin()
            .read_to_end(&mut buf)
            .context("read script from stdin")?;
        Ok((buf, "script (stdin)".to_string()))
    } else {
        bail!("no script source (expected --file or --stdin)")
    }
}

/// Ship a script to the bridge's `/exec_script` route (base64 on the wire so any
/// bytes survive) and print its output. The user never sees the base64 — that's
/// the whole point (Plan 10 Phase 1).
fn run_agent_script(
    ep: &Endpoint,
    session_id: &str,
    script: &[u8],
    label: &str,
    dry_run: bool,
    timeout_ms: Option<u64>,
) -> Result<()> {
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(script);
    let mut req = serde_json::json!({
        "sessionId": session_id,
        "script": b64,
        "label": label,
        "dryRun": dry_run,
    });
    if let Some(t) = timeout_ms {
        req["timeoutMs"] = serde_json::json!(t);
    }
    let body = http_post(ep, "/exec_script", req)?;
    if dry_run {
        println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
        return Ok(());
    }
    print_exec_output_and_exit(&body)
}

/// Print an exec/script result (stdout, stderr, timeout note) and exit this
/// process with the remote command's exit code. Shared by `agent exec`,
/// `agent script` and `agent exec --file/--stdin`.
fn print_exec_output_and_exit(body: &serde_json::Value) -> Result<()> {
    if let Some(out) = body.get("stdout").and_then(|v| v.as_str()) {
        let mut so = io::stdout();
        so.write_all(out.as_bytes()).ok();
        so.flush().ok();
    }
    if let Some(e) = body.get("stderr").and_then(|v| v.as_str()) {
        if !e.is_empty() {
            let mut se = io::stderr();
            se.write_all(e.as_bytes()).ok();
            se.flush().ok();
        }
    }
    if body.get("timedOut").and_then(|v| v.as_bool()).unwrap_or(false) {
        eprintln!("{}", warn("command timed out before finishing"));
    }
    std::process::exit(exec_exit_code(body))
}

/// Exit code for an exec result. A timeout is always a failure, reported as
/// 124 like coreutils `timeout`: the wire carries a null exitCode for it, and
/// exiting 0 would tell scripts the command succeeded.
fn exec_exit_code(body: &serde_json::Value) -> i32 {
    if body.get("timedOut").and_then(|v| v.as_bool()).unwrap_or(false) {
        return 124;
    }
    // exitCode is a number or null on the wire; null => 0, like cmd_exec.
    body.get("exitCode").and_then(|v| v.as_i64()).unwrap_or(0) as i32
}

fn cmd_agent(action: AgentCmd) -> Result<()> {
    let ep = read_endpoint()?;
    warn_if_stale(&ep);
    match action {
        AgentCmd::Context => {
            let body = http_get(&ep, "/context")?;
            println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
            Ok(())
        }
        AgentCmd::Sessions => {
            let body = http_get(&ep, "/sessions")?;
            let sessions = body
                .get("sessions")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if sessions.is_empty() {
                eprintln!(
                    "No servers have granted agent access. Enable one in Faro's Agent Bridge panel."
                );
            }
            for s in &sessions {
                let name = s.get("name").and_then(|v| v.as_str()).unwrap_or("?");
                let proto = s.get("protocol").and_then(|v| v.as_str()).unwrap_or("?");
                let host = s.get("host").and_then(|v| v.as_str()).unwrap_or("");
                let can_exec = s.get("canExec").and_then(|v| v.as_bool()).unwrap_or(false);
                println!("{name:<24} {proto:<6} {host:<28} exec={can_exec}");
            }
            Ok(())
        }
        AgentCmd::Approvals => {
            let body = http_get(&ep, "/approvals")?;
            let approvals = body
                .get("approvals")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if approvals.is_empty() {
                eprintln!("No approval requests are waiting.");
            }
            for a in &approvals {
                let id = a.get("requestId").and_then(|v| v.as_str()).unwrap_or("?");
                let name = a.get("sessionName").and_then(|v| v.as_str()).unwrap_or("?");
                let kind = a.get("kind").and_then(|v| v.as_str()).unwrap_or("?");
                let command = a.get("command").and_then(|v| v.as_str()).unwrap_or("");
                let preview: String = command.lines().next().unwrap_or("").chars().take(60).collect();
                println!("{id}  {name:<24} {kind:<10} {preview}");
            }
            Ok(())
        }
        AgentCmd::Exec { server, dry_run, timeout_ms, file, stdin, detach, command } => {
            let id = resolve_server(&ep, &server)?;
            // --file / --stdin ship a script verbatim; otherwise run the joined
            // command line. Exactly one source must be given.
            if file.is_some() || stdin {
                if !command.is_empty() {
                    bail!("pass a command OR --file/--stdin, not both");
                }
                if detach {
                    bail!("--detach can't be combined with --file/--stdin yet");
                }
                let (bytes, label) = read_script_source(file.as_deref(), stdin)?;
                return run_agent_script(&ep, &id, &bytes, &label, dry_run, timeout_ms);
            }
            if command.is_empty() {
                bail!("nothing to run — give a command, or use --file <path> / --stdin");
            }
            let mut req = serde_json::json!({
                "sessionId": id,
                "command": command.join(" "),
                "dryRun": dry_run,
                "detach": detach,
            });
            if let Some(t) = timeout_ms {
                req["timeoutMs"] = serde_json::json!(t);
            }
            let body = http_post(&ep, "/exec", req)?;
            if detach && !dry_run {
                let job = body.get("jobId").and_then(|v| v.as_str()).unwrap_or("?");
                println!("started background job: {job}");
                println!("poll with: faro-cli agent job {server} {job}");
                return Ok(());
            }
            if dry_run {
                println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
                return Ok(());
            }
            print_exec_output_and_exit(&body)
        }
        AgentCmd::Job { server, job_id } => {
            let id = resolve_server(&ep, &server)?;
            let body = http_post(&ep, "/job", serde_json::json!({ "sessionId": id, "jobId": job_id }))?;
            print_job(&body);
            let running = body.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
            // Mirror the job's exit code once it's finished, like a foreground exec.
            if !running {
                if let Some(code) = body.get("exitCode").and_then(|v| v.as_i64()) {
                    std::process::exit(code as i32);
                }
            }
            Ok(())
        }
        AgentCmd::Jobs { server } => {
            let id = resolve_server(&ep, &server)?;
            let body = http_post(&ep, "/jobs", serde_json::json!({ "sessionId": id }))?;
            let jobs = body.get("jobs").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            if jobs.is_empty() {
                eprintln!("No background jobs on {server}.");
            }
            for j in &jobs {
                let jid = j.get("jobId").and_then(|v| v.as_str()).unwrap_or("?");
                let running = j.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
                let code = j.get("exitCode").and_then(|v| v.as_i64());
                let state = if running {
                    "running".to_string()
                } else {
                    format!("done (exit {})", code.map(|c| c.to_string()).unwrap_or_else(|| "?".into()))
                };
                println!("{jid}  {state}");
            }
            Ok(())
        }
        AgentCmd::Script { server, file, dry_run, timeout_ms } => {
            let id = resolve_server(&ep, &server)?;
            let (bytes, label) = read_script_source(Some(&file), false)?;
            run_agent_script(&ep, &id, &bytes, &label, dry_run, timeout_ms)
        }
        AgentCmd::Ls { server, path } => {
            let id = resolve_server(&ep, &server)?;
            let mut req = serde_json::json!({ "sessionId": id });
            if let Some(p) = path {
                req["path"] = serde_json::Value::String(p);
            }
            let body = http_post(&ep, "/list", req)?;
            print_agent_entries(&body);
            Ok(())
        }
        AgentCmd::Read { server, path } => {
            let id = resolve_server(&ep, &server)?;
            let body = http_post(&ep, "/read", serde_json::json!({ "sessionId": id, "path": path }))?;
            if let Some(content) = body.get("content").and_then(|v| v.as_str()) {
                let mut so = io::stdout();
                so.write_all(content.as_bytes()).ok();
                so.flush().ok();
            }
            if body.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false) {
                eprintln!("\n{}", warn("output truncated at 256 KiB"));
            }
            Ok(())
        }
        AgentCmd::ReadBatch { server, paths } => {
            let id = resolve_server(&ep, &server)?;
            let body = http_post(
                &ep,
                "/read_batch",
                serde_json::json!({ "sessionId": id, "paths": paths }),
            )?;
            println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
            Ok(())
        }
        AgentCmd::Glob { server, path, pattern } => {
            let id = resolve_server(&ep, &server)?;
            let mut req = serde_json::json!({ "sessionId": id, "pattern": pattern });
            if let Some(p) = path {
                req["path"] = serde_json::Value::String(p);
            }
            let body = http_post(&ep, "/glob", req)?;
            if let Some(matches) = body.get("matches").and_then(|v| v.as_array()) {
                for m in matches {
                    if let Some(p) = m.as_str() {
                        println!("{p}");
                    }
                }
            }
            Ok(())
        }
        AgentCmd::Search {
            server,
            query,
            path,
            content,
            regex,
            case_sensitive,
            include,
            exclude,
            content_remote,
        } => {
            let id = resolve_server(&ep, &server)?;
            let mut req = serde_json::json!({
                "sessionId": id,
                "query": query,
                "content": content || regex,
                "regex": regex,
                "caseSensitive": case_sensitive,
                "include": include,
                "exclude": exclude,
                "contentRemote": content_remote,
            });
            if let Some(p) = path {
                req["path"] = serde_json::Value::String(p);
            }
            let body = http_post(&ep, "/search", req)?;
            let is_content = body.get("kind").and_then(|v| v.as_str()) == Some("content");
            if let Some(matches) = body.get("matches").and_then(|v| v.as_array()) {
                for m in matches {
                    let path = m.get("path").and_then(|v| v.as_str()).unwrap_or("");
                    if is_content {
                        let line = m.get("line").and_then(|v| v.as_u64()).unwrap_or(0);
                        let preview = m.get("preview").and_then(|v| v.as_str()).unwrap_or("");
                        println!(
                            "\x1b[36m{path}\x1b[0m:\x1b[33m{line}\x1b[0m: {preview}"
                        );
                    } else if m.get("isDir").and_then(|v| v.as_bool()).unwrap_or(false) {
                        println!("{path}/");
                    } else {
                        println!("{path}");
                    }
                }
            }
            if let Some(note) = body.get("note").and_then(|v| v.as_str()) {
                eprintln!("{}", dim(note));
            }
            if body.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false) {
                eprintln!("{}", warn("results truncated (cap reached)"));
            }
            Ok(())
        }
        AgentCmd::Download { server, remote_path, local_dir } => {
            let id = resolve_server(&ep, &server)?;
            guard_mangled_remote_path(&ep, &id, &remote_path)?;
            let mut req = serde_json::json!({ "sessionId": id, "path": remote_path });
            if let Some(d) = local_dir {
                req["localDir"] = serde_json::Value::String(d);
            }
            let body = http_post(&ep, "/download", req)?;
            print_transfer_started(&body);
            Ok(())
        }
        AgentCmd::Write { server, remote_path, from_file, stdin, content, overwrite } => {
            let id = resolve_server(&ep, &server)?;
            guard_mangled_remote_path(&ep, &id, &remote_path)?;
            // Exactly one content source.
            let bytes: Vec<u8> = match (from_file, stdin, content) {
                (Some(path), false, None) => {
                    std::fs::read(&path).with_context(|| format!("read {path}"))?
                }
                (None, true, None) => {
                    use std::io::Read as _;
                    let mut buf = Vec::new();
                    io::stdin().read_to_end(&mut buf).context("read content from stdin")?;
                    buf
                }
                (None, false, Some(text)) => text.into_bytes(),
                (None, false, None) => {
                    bail!("no content — give one of --from-file <path>, --stdin, or --content <text>")
                }
                _ => bail!("give exactly one of --from-file / --stdin / --content"),
            };
            use base64::Engine as _;
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            let body = http_post(
                &ep,
                "/write",
                serde_json::json!({
                    "sessionId": id,
                    "path": &remote_path,
                    "content": b64,
                    "overwrite": overwrite,
                }),
            )?;
            let n = body.get("bytes").and_then(|v| v.as_u64()).unwrap_or(bytes.len() as u64);
            let p = body.get("path").and_then(|v| v.as_str()).unwrap_or(&remote_path);
            println!("wrote {} to {p}", fmt_bytes(n));
            Ok(())
        }
        AgentCmd::Upload { server, local_path, remote_dir, overwrite } => {
            let id = resolve_server(&ep, &server)?;
            guard_mangled_remote_path(&ep, &id, &remote_dir)?;
            let body = http_post(
                &ep,
                "/upload",
                serde_json::json!({
                    "sessionId": id,
                    "localPath": local_path,
                    "remoteDir": remote_dir,
                    "overwrite": overwrite,
                }),
            )?;
            print_transfer_started(&body);
            Ok(())
        }
        AgentCmd::Rm { server, path, recursive } => {
            let id = resolve_server(&ep, &server)?;
            guard_mangled_remote_path(&ep, &id, &path)?;
            http_post(
                &ep,
                "/delete",
                serde_json::json!({ "sessionId": id, "path": &path, "recursive": recursive }),
            )?;
            println!("deleted {path}");
            Ok(())
        }
        AgentCmd::Mv { server, from, to } => {
            let id = resolve_server(&ep, &server)?;
            guard_mangled_remote_path(&ep, &id, &from)?;
            guard_mangled_remote_path(&ep, &id, &to)?;
            http_post(
                &ep,
                "/rename",
                serde_json::json!({ "sessionId": id, "from": &from, "to": &to }),
            )?;
            println!("renamed {from} → {to}");
            Ok(())
        }
        AgentCmd::Mkdir { server, path } => {
            let id = resolve_server(&ep, &server)?;
            guard_mangled_remote_path(&ep, &id, &path)?;
            http_post(&ep, "/mkdir", serde_json::json!({ "sessionId": id, "path": &path }))?;
            println!("created {path}");
            Ok(())
        }
        AgentCmd::UploadDir { server, local_dir, remote_dir, overwrite } => {
            let id = resolve_server(&ep, &server)?;
            guard_mangled_remote_path(&ep, &id, &remote_dir)?;
            let body = http_post(
                &ep,
                "/upload_dir",
                serde_json::json!({
                    "sessionId": id,
                    "localDir": local_dir,
                    "remoteDir": remote_dir,
                    "overwrite": overwrite,
                }),
            )?;
            let ids = body
                .get("transferIds")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let total = body.get("totalBytes").and_then(|v| v.as_u64()).unwrap_or(0);
            let root = body.get("remoteRoot").and_then(|v| v.as_str()).unwrap_or("?");
            println!(
                "queued {} file uploads ({}) → {}",
                ids.len(),
                fmt_bytes(total),
                root
            );
            if let Some(first) = ids.first().and_then(|v| v.as_str()) {
                println!("poll with: faro-cli agent transfer {first}");
            }
            Ok(())
        }
        AgentCmd::Sync { server, local_dir, remote_dir, direction, mirror, dry_run } => {
            let id = resolve_server(&ep, &server)?;
            let dir_word = match direction {
                Dir::Push => "push",
                Dir::Pull => "pull",
            };
            let strategy = if mirror { "mirror" } else { "additive" };
            let body = http_post(
                &ep,
                "/sync",
                serde_json::json!({
                    "sessionId": id,
                    "localDir": local_dir,
                    "remoteDir": remote_dir,
                    "direction": dir_word,
                    "strategy": strategy,
                    "dryRun": dry_run,
                }),
            )?;
            let copies = body.get("copyCount").and_then(|v| v.as_u64()).unwrap_or(0);
            let deletes = body.get("deleteCount").and_then(|v| v.as_u64()).unwrap_or(0);
            let bytes = body.get("totalBytes").and_then(|v| v.as_u64()).unwrap_or(0);
            eprintln!(
                "\n{}\n  copies   {}\n  deletes  {}\n  bytes    {}",
                dim(&format!(
                    "Plan: {local_dir} {} {remote_dir} ({strategy}, {dir_word})",
                    if dry_run { "↔" } else { "→" }
                )),
                copies,
                deletes,
                fmt_bytes(bytes),
            );
            if dry_run {
                if let Some(arr) = body.get("copies").and_then(|v| v.as_array()) {
                    for c in arr.iter().take(50) {
                        let rel = c.get("relative").and_then(|v| v.as_str()).unwrap_or("");
                        let size = c.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
                        let reason = c.get("reason").and_then(|v| v.as_str()).unwrap_or("");
                        eprintln!("  {reason:<11}  {:>10}  {rel}", fmt_bytes(size));
                    }
                    if arr.len() > 50 {
                        eprintln!("  …and {} more copies", arr.len() - 50);
                    }
                }
                if let Some(arr) = body.get("deletes").and_then(|v| v.as_array()) {
                    for d in arr.iter().take(50) {
                        let rel = d.get("relative").and_then(|v| v.as_str()).unwrap_or("");
                        eprintln!("  {}       {rel}", warn("delete"));
                    }
                    if arr.len() > 50 {
                        eprintln!("  …and {} more deletes", arr.len() - 50);
                    }
                }
                return Ok(());
            }
            if body.get("status").and_then(|v| v.as_str()) == Some("in-sync") {
                eprintln!("Already in sync.");
                return Ok(());
            }
            let ids = body
                .get("transferIds")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            println!("queued {} transfers; deletes applied", ids.len());
            if let Some(first) = ids.first().and_then(|v| v.as_str()) {
                println!("poll with: faro-cli agent transfer {first}");
            }
            Ok(())
        }
        AgentCmd::Diff { a, b, hash, json } => {
            let (server_a, path_a) = split_agent_diff_side(&a);
            let (server_b, path_b) = split_agent_diff_side(&b);
            let mut req = serde_json::json!({ "pathA": path_a, "pathB": path_b, "hash": hash });
            if let Some(s) = server_a {
                req["sessionA"] = serde_json::Value::String(s);
            }
            if let Some(s) = server_b {
                req["sessionB"] = serde_json::Value::String(s);
            }
            let body = http_post(&ep, "/diff", req)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
            } else {
                print_agent_diff(&body);
            }
            Ok(())
        }
        AgentCmd::Transfer { transfer_id } => {
            let body = http_post(&ep, "/transfer", serde_json::json!({ "transferId": transfer_id }))?;
            println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
            Ok(())
        }
        AgentCmd::Tail { server, path, lines } => {
            let id = resolve_server(&ep, &server)?;
            let body = http_post(
                &ep,
                "/tail",
                serde_json::json!({ "sessionId": id, "path": path, "lines": lines }),
            )?;
            if let Some(out) = body.get("stdout").and_then(|v| v.as_str()) {
                let mut so = io::stdout();
                so.write_all(out.as_bytes()).ok();
                so.flush().ok();
            }
            if body.get("timedOut").and_then(|v| v.as_bool()).unwrap_or(false) {
                eprintln!("{}", warn("tail stream timed out after 30s"));
            }
            Ok(())
        }
        AgentCmd::Info { server } => {
            let id = resolve_server(&ep, &server)?;
            let body = http_post(&ep, "/info", serde_json::json!({ "sessionId": id }))?;
            println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
            Ok(())
        }
        AgentCmd::History { server, limit } => {
            let mut req = serde_json::json!({ "limit": limit });
            if let Some(s) = server {
                let id = resolve_server(&ep, &s)?;
                req["sessionId"] = serde_json::Value::String(id);
            }
            let body = http_post(&ep, "/history", req)?;
            if let Some(arr) = body.get("history").and_then(|v| v.as_array()) {
                for h in arr {
                    let kind = h.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                    let ok = h.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    let detail = h.get("detail").and_then(|v| v.as_str()).unwrap_or("");
                    let mark = if ok { "ok " } else { "ERR" };
                    println!("[{mark}] {kind:<8} {detail}");
                }
            }
            Ok(())
        }
        AgentCmd::Run { server, dry_run, name } => {
            let id = resolve_server(&ep, &server)?;
            let body = http_post(&ep, "/run", serde_json::json!({ "sessionId": id, "name": name, "dryRun": dry_run }))?;
            if let Some(out) = body.get("stdout").and_then(|v| v.as_str()) {
                let mut so = io::stdout();
                so.write_all(out.as_bytes()).ok();
                so.flush().ok();
            }
            if let Some(e) = body.get("stderr").and_then(|v| v.as_str()) {
                if !e.is_empty() {
                    let mut se = io::stderr();
                    se.write_all(e.as_bytes()).ok();
                    se.flush().ok();
                }
            }
            if body.get("timedOut").and_then(|v| v.as_bool()).unwrap_or(false) {
                eprintln!("{}", warn("command timed out before finishing"));
            }
            let code = body.get("exitCode").and_then(|v| v.as_i64()).unwrap_or(0);
            std::process::exit(code as i32)
        }
        AgentCmd::Commands => {
            let body = http_get(&ep, "/commands")?;
            let cmds = body
                .get("commands")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if cmds.is_empty() {
                eprintln!("No saved commands yet. Add some in Faro's Agent Bridge panel.");
            }
            for c in &cmds {
                let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("?");
                let command = c.get("command").and_then(|v| v.as_str()).unwrap_or("");
                let desc = c.get("description").and_then(|v| v.as_str()).unwrap_or("");
                if desc.is_empty() {
                    println!("{name:<20} {command}");
                } else {
                    println!("{name:<20} {command}");
                    println!("{:<20} — {desc}", "");
                }
            }
            Ok(())
        }
    }
}

fn cmd_skill(action: SkillCmd) -> Result<()> {
    let ep = read_endpoint()?;
    warn_if_stale(&ep);
    match action {
        SkillCmd::List { json } => {
            let body = http_get(&ep, "/skills")?;
            if json {
                println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
                return Ok(());
            }
            let skills = body
                .get("skills")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if skills.is_empty() {
                eprintln!(
                    "No skills yet. Create one in Faro's Skills panel, or have the AI propose one."
                );
                return Ok(());
            }
            for s in &skills {
                let name = s.get("name").and_then(|v| v.as_str()).unwrap_or("?");
                let desc = s.get("description").and_then(|v| v.as_str()).unwrap_or("");
                let steps = s.get("steps").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
                let params = s
                    .get("params")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|p| p.get("name").and_then(|n| n.as_str()))
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_default();
                let params_note = if params.is_empty() {
                    String::new()
                } else {
                    format!("  params: {params}")
                };
                println!(
                    "{name:<20} {steps} step{}  → {}{params_note}",
                    if steps == 1 { "" } else { "s" },
                    describe_skill_targets(s),
                );
                if !desc.is_empty() {
                    println!("{:<20} {}", "", dim(desc));
                }
                if skill_status(s) == "proposed" {
                    println!("{:<20} {}", "", warn("proposal — approve in Faro before running"));
                }
            }
            Ok(())
        }
        SkillCmd::Run { name, target, param, dry_run, json } => {
            let mut params = serde_json::Map::new();
            for p in &param {
                let Some((k, v)) = p.split_once('=') else {
                    bail!("--param must be key=value (got '{p}')");
                };
                params.insert(k.trim().to_string(), serde_json::Value::String(v.to_string()));
            }
            let mut req = serde_json::json!({
                "name": name,
                "params": serde_json::Value::Object(params),
                "dryRun": dry_run,
            });
            if !target.is_empty() {
                req["targets"] = serde_json::json!(target);
            }
            let body = http_post(&ep, "/skill_run", req)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
                return Ok(());
            }
            if dry_run {
                print_skill_dry_run(&body);
                return Ok(());
            }
            let failed = print_skill_run(&body);
            if failed > 0 {
                std::process::exit(1);
            }
            Ok(())
        }
    }
}

fn skill_status(s: &serde_json::Value) -> &str {
    s.get("status").and_then(|v| v.as_str()).unwrap_or("approved")
}

/// One-line summary of a skill's default target selector for `skill list`.
fn describe_skill_targets(s: &serde_json::Value) -> String {
    let t = s.get("targets");
    if t.and_then(|v| v.get("all")).and_then(|v| v.as_bool()).unwrap_or(false) {
        return "all servers".to_string();
    }
    let sessions = t
        .and_then(|v| v.get("sessions"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", "))
        .unwrap_or_default();
    if sessions.is_empty() {
        "no default targets".to_string()
    } else {
        sessions
    }
}

/// Print any targets the bridge couldn't run (never silently dropped).
fn print_skill_skipped(body: &serde_json::Value) {
    let skipped = body.get("skipped").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    for s in &skipped {
        let t = s.get("target").and_then(|v| v.as_str()).unwrap_or("?");
        let reason = s.get("reason").and_then(|v| v.as_str()).unwrap_or("");
        eprintln!("{}", warn(&format!("skipped {t}: {reason}")));
    }
}

fn print_skill_dry_run(body: &serde_json::Value) {
    let name = body.get("skill").and_then(|v| v.as_str()).unwrap_or("");
    println!("Dry run — skill \x1b[1m{name}\x1b[0m:");
    let targets = body.get("targets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if targets.is_empty() {
        println!("  {}", warn("no runnable targets"));
    }
    for t in &targets {
        let tn = t.get("sessionName").and_then(|v| v.as_str()).unwrap_or("?");
        println!("\n  ▸ \x1b[1m{tn}\x1b[0m");
        let cmds = t.get("commands").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        for (i, c) in cmds.iter().enumerate() {
            println!("    {}. {}", i + 1, c.as_str().unwrap_or(""));
        }
    }
    print_skill_skipped(body);
    if body.get("needsApproval").and_then(|v| v.as_bool()).unwrap_or(false) {
        println!("\n{}", dim("A real run will ask for approval in Faro."));
    }
}

/// Render a completed skill run; returns the number of failed targets.
fn print_skill_run(body: &serde_json::Value) -> u64 {
    let succeeded = body.get("succeeded").and_then(|v| v.as_u64()).unwrap_or(0);
    let failed = body.get("failed").and_then(|v| v.as_u64()).unwrap_or(0);
    let results = body.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    for r in &results {
        let tn = r.get("sessionName").and_then(|v| v.as_str()).unwrap_or("?");
        let ok = r.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        let marker = if ok { "\x1b[32m✓\x1b[0m" } else { "\x1b[31m✗\x1b[0m" };
        println!("{marker} \x1b[1m{tn}\x1b[0m");
        let steps = r.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        for st in &steps {
            let sok = st.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            let n = st.get("step").and_then(|v| v.as_u64()).unwrap_or(0);
            let label = st.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(e) = st.get("error").and_then(|v| v.as_str()) {
                println!("  {} step {n}: {}", if sok { "·" } else { "✗" }, warn(e));
                continue;
            }
            let code = st
                .get("exitCode")
                .and_then(|v| v.as_i64())
                .map(|c| c.to_string())
                .unwrap_or_else(|| "?".to_string());
            let dot = if sok { "\x1b[32m·\x1b[0m" } else { "\x1b[31m✗\x1b[0m" };
            println!("  {dot} step {n} (exit {code}) {}", dim(label));
            if !sok {
                if let Some(se) = st.get("stderr").and_then(|v| v.as_str()) {
                    for line in se.lines().take(10) {
                        println!("      {line}");
                    }
                }
            }
        }
    }
    print_skill_skipped(body);
    println!("\n{succeeded} ok, {failed} failed");
    failed
}

fn print_agent_entries(body: &serde_json::Value) {
    let Some(entries) = body.get("entries").and_then(|v| v.as_array()) else {
        return;
    };
    for e in entries {
        let name = e.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let kind = e
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        if kind.contains("dir") {
            println!("{name}/");
        } else {
            let size = e.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            println!("{name}\t{}", fmt_bytes(size));
        }
    }
}

/// Split a `agent diff` side into (server, path). `local:/x` and a plain path
/// (or a `C:\…` drive) mean the local filesystem (server = None); `name:/x`
/// targets a connected server. Mirrors the bridge, which treats an absent
/// sessionA/B as local.
fn split_agent_diff_side(raw: &str) -> (Option<String>, String) {
    if let Some((name, path)) = raw.split_once(':') {
        if name.eq_ignore_ascii_case("local") {
            return (None, path.to_string());
        }
        // A Windows drive letter (`C:\…`) is a local path, not a server.
        if name.len() == 1 && name.as_bytes()[0].is_ascii_alphabetic() {
            return (None, raw.to_string());
        }
        return (Some(name.to_string()), path.to_string());
    }
    (None, raw.to_string())
}

/// Render the Agent Bridge `/diff` response (only differing entries are sent;
/// the summary counts the rest).
fn print_agent_diff(body: &serde_json::Value) {
    let entries = body.get("entries").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    for e in &entries {
        let rel = e.get("relative").and_then(|v| v.as_str()).unwrap_or("");
        let class = e.get("class").and_then(|v| v.as_str()).unwrap_or("");
        let a_size = e.get("aSize").and_then(|v| v.as_u64());
        let b_size = e.get("bSize").and_then(|v| v.as_u64());
        let (marker, detail) = match class {
            "onlyInA" => ("\x1b[36mA only\x1b[0m", a_size.map(fmt_bytes).unwrap_or_default()),
            "onlyInB" => ("\x1b[35mB only\x1b[0m", b_size.map(fmt_bytes).unwrap_or_default()),
            "different" => {
                let why = match e.get("reason").and_then(|v| v.as_str()) {
                    Some("size") => format!(
                        "size {} → {}",
                        a_size.map(fmt_bytes).unwrap_or_default(),
                        b_size.map(fmt_bytes).unwrap_or_default()
                    ),
                    Some("content") => "content".to_string(),
                    _ => String::new(),
                };
                ("\x1b[33mdiffer\x1b[0m", why)
            }
            _ => ("?", String::new()),
        };
        let hash_note = if e.get("hashError").is_some() {
            dim("  [hash unavailable]")
        } else {
            String::new()
        };
        if detail.is_empty() {
            println!("{marker}  {rel}{hash_note}");
        } else {
            println!("{marker}  {rel}  {}{hash_note}", dim(&detail));
        }
    }
    if let Some(s) = body.get("summary") {
        let g = |k: &str| s.get(k).and_then(|v| v.as_u64()).unwrap_or(0);
        let hashed = body.get("hashed").and_then(|v| v.as_bool()).unwrap_or(false);
        eprintln!(
            "\n{}",
            dim(&format!(
                "{} only in A · {} only in B · {} differ · {} same{}",
                g("onlyInA"),
                g("onlyInB"),
                g("different"),
                g("same"),
                if hashed { " (hashed)" } else { "" }
            ))
        );
    }
    if body.get("listTruncated").and_then(|v| v.as_bool()).unwrap_or(false) {
        eprintln!("{}", warn("entry list truncated — use --json for the full result"));
    }
}

/// Render a `/job` poll: stream out/err, then a status line.
fn print_job(body: &serde_json::Value) {
    if let Some(err) = body.get("error").and_then(|v| v.as_str()) {
        eprintln!("{}", warn(err));
        return;
    }
    if let Some(out) = body.get("stdout").and_then(|v| v.as_str()) {
        let mut so = io::stdout();
        so.write_all(out.as_bytes()).ok();
        so.flush().ok();
    }
    if let Some(e) = body.get("stderr").and_then(|v| v.as_str()) {
        if !e.is_empty() {
            let mut se = io::stderr();
            se.write_all(e.as_bytes()).ok();
            se.flush().ok();
        }
    }
    let running = body.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
    if running {
        eprintln!("\n{}", dim("job still running — poll again"));
    } else {
        let code = body
            .get("exitCode")
            .and_then(|v| v.as_i64())
            .map(|c| c.to_string())
            .unwrap_or_else(|| "?".into());
        eprintln!("\n{}", dim(&format!("job finished (exit {code})")));
    }
}

fn print_transfer_started(body: &serde_json::Value) {
    let id = body.get("transferId").and_then(|v| v.as_str()).unwrap_or("?");
    println!("transfer started: {id}");
    if let Some(dir) = body.get("localDir").and_then(|v| v.as_str()) {
        println!("  → {dir}");
    }
    println!("poll with: faro-cli agent transfer {id}");
}

// ---- Transfer helpers --------------------------------------------------

/// Upload `local_path` into `remote_parent`, naming the result `name`. Uses
/// each backend's native streaming path so we don't pull the whole file into
/// memory.
async fn upload_file(
    session: &Session,
    local_path: &str,
    remote_parent: &str,
    name: &str,
) -> Result<()> {
    let local_size = tokio::fs::metadata(local_path)
        .await
        .with_context(|| format!("stat {local_path}"))?
        .len();
    let remote_path = join_remote(remote_parent, name);
    let bar = make_bar(local_size, name);

    match session {
        Session::Ssh(ssh) => {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let cell = ssh.ensure_sftp().await?;
            let sftp = cell.lock().await;
            let mut remote = sftp
                .create(&remote_path)
                .await
                .with_context(|| format!("create remote {remote_path}"))?;
            let mut local = tokio::fs::File::open(local_path).await?;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let n = local.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                remote.write_all(&buf[..n]).await?;
                bar.inc(n as u64);
            }
            remote.flush().await?;
        }
        Session::Ftp(ftp) => upload_ftp(ftp.clone(), local_path.to_string(), remote_path.clone()).await?,
        Session::Object(obj) => {
            upload_object(obj.clone(), local_path, &remote_path, &bar).await?
        }
        Session::GDrive(gd) => {
            gd.upload_file(std::path::Path::new(local_path), &remote_path, |offset| {
                bar.set_position(offset);
                std::future::ready(Ok(()))
            }).await?;
        }
        Session::Webdav(_)
        | Session::Http(_)
        | Session::Dropbox(_)
        | Session::OneDrive(_)
        | Session::Box(_)
        | Session::Shopify(_)
        | Session::HubSpot(_)
        | Session::Dynamics(_)
        | Session::WordPress(_) => {
            anyhow::bail!("uploads to this connection type are not yet supported in the CLI")
        }
        Session::Agent(_) => anyhow::bail!("faro-agent connections are not supported in the CLI"),
    }

    bar.finish_with_message(format!("uploaded {name}"));
    Ok(())
}

async fn upload_ftp(
    ftp: Arc<FtpSession>,
    local_path: String,
    remote_path: String,
) -> Result<()> {
    ftp.with_stream(move |stream| {
        let file = std::fs::File::open(&local_path)
            .with_context(|| format!("open {local_path}"))?;
        let mut reader = std::io::BufReader::new(file);
        stream.put_from_reader(&remote_path, &mut reader)?;
        Ok(())
    })
    .await
}

async fn upload_object(
    obj: Arc<ObjectSession>,
    local_path: &str,
    remote_path: &str,
    bar: &ProgressBar,
) -> Result<()> {
    use tokio::io::AsyncReadExt;
    let key = remote_path.trim_start_matches('/');
    let p = object_store::path::Path::parse(key)?;
    let mut file = tokio::fs::File::open(local_path).await?;
    let meta = file.metadata().await?;
    if meta.len() <= 16 * 1024 * 1024 {
        let mut buf = Vec::with_capacity(meta.len() as usize);
        file.read_to_end(&mut buf).await?;
        obj.store
            .put(&p, bytes::Bytes::from(buf).into())
            .await
            .with_context(|| format!("s3 put {key}"))?;
        bar.inc(meta.len());
    } else {
        let mut upload = obj.store.put_multipart(&p).await?;
        let result: Result<()> = tokio::select! {
            result = async {
                let mut buf = vec![0u8; 8 * 1024 * 1024];
                loop {
                    let mut filled = 0;
                    while filled < buf.len() {
                        let n = file.read(&mut buf[filled..]).await?;
                        if n == 0 {
                            break;
                        }
                        filled += n;
                    }
                    if filled == 0 {
                        break;
                    }
                    let chunk = bytes::Bytes::copy_from_slice(&buf[..filled]);
                    upload.put_part(chunk.into()).await?;
                    bar.inc(filled as u64);
                    if filled < buf.len() {
                        break;
                    }
                }
                upload.complete().await?;
                Ok(())
            } => result,
            _ = tokio::signal::ctrl_c() => Err(anyhow!("upload canceled")),
        };
        if let Err(error) = result {
            if let Err(abort) = upload.abort().await {
                return Err(error.context(format!("multipart cleanup also failed: {abort}")));
            }
            return Err(error);
        }
    }
    Ok(())
}

async fn download_file(session: &Session, remote_path: &str, local_dir: &str) -> Result<()> {
    let name = basename(remote_path);
    download_file_to(session, remote_path, &PathBuf::from(local_dir).join(name)).await
}

async fn download_file_to(session: &Session, remote_path: &str, final_path: &std::path::Path) -> Result<()> {
    let name = basename(remote_path);
    if let Some(parent) = final_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        tokio::fs::create_dir_all(parent).await?;
    }
    let target = final_path.to_path_buf();
    let parent = target.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(std::path::Path::new("."));
    // RAII removes the staged copy on errors. Persist replaces the destination
    // atomically only after the complete download is flushed and synced.
    let staged = tempfile::Builder::new().prefix(".faro-cli-").suffix(".faro-part").tempfile_in(parent)?;
    let final_path = staged.path().to_path_buf();

    let bar = make_bar(0, &name);

    match session {
        Session::Ssh(ssh) => {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let cell = ssh.ensure_sftp().await?;
            let sftp = cell.lock().await;
            let mut remote = sftp
                .open(remote_path)
                .await
                .with_context(|| format!("open {remote_path}"))?;
            let mut local = tokio::fs::File::create(&final_path).await?;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let n = remote.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                local.write_all(&buf[..n]).await?;
                bar.inc(n as u64);
            }
            local.flush().await?;
        }
        Session::Ftp(ftp) => {
            let ftp = ftp.clone();
            let remote = remote_path.to_string();
            let final_path_clone = final_path.clone();
            ftp.with_stream(move |stream| {
                let file = std::fs::File::create(&final_path_clone)
                    .with_context(|| format!("create {}", final_path_clone.display()))?;
                stream.retr_to_writer(&remote, std::io::BufWriter::new(file))?;
                Ok(())
            })
            .await?;
        }
        Session::Object(obj) => {
            use tokio::io::AsyncWriteExt;
            let key = remote_path.trim_start_matches('/');
            let p = object_store::path::Path::parse(key)?;
            let get = obj.store.get(&p).await?;
            let expected = get.meta.size as u64;
            let mut received = 0u64;
            let mut file = tokio::fs::File::create(&final_path).await?;
            let mut stream = get.into_stream();
            while let Some(chunk) = tokio::time::timeout(std::time::Duration::from_secs(60), stream.next()).await.context("download stalled")? {
                let chunk = chunk?;
                received += chunk.len() as u64;
                file.write_all(&chunk).await?;
                bar.inc(chunk.len() as u64);
            }
            file.flush().await?;
            if received != expected { bail!("incomplete download: received {received} of {expected} bytes"); }
        }
        Session::GDrive(gd) => {
            use tokio::io::AsyncWriteExt;
            let expected = gd.size(remote_path).await?;
            let (file_id, _) = gd.resolve_item(remote_path).await?.context("Drive file not found")?;
            let response = gd.get_stream(&format!("/files/{file_id}?alt=media&supportsAllDrives=true")).await?;
            let mut stream = response.bytes_stream();
            let mut file = tokio::fs::File::create(&final_path).await?;
            let mut received = 0;
            while let Some(chunk) = tokio::time::timeout(std::time::Duration::from_secs(60), stream.next()).await.context("Drive download stalled")? {
                let chunk = chunk?;
                received += chunk.len() as u64;
                if received > expected { bail!("Drive file changed during download"); }
                file.write_all(&chunk).await?;
                bar.inc(chunk.len() as u64);
            }
            file.flush().await?;
            if received != expected { bail!("incomplete Drive download: {received} of {expected} bytes"); }
        }
        Session::Webdav(_)
        | Session::Http(_)
        | Session::Dropbox(_)
        | Session::OneDrive(_)
        | Session::Box(_)
        | Session::Shopify(_)
        | Session::HubSpot(_)
        | Session::Dynamics(_)
        | Session::WordPress(_) => {
            anyhow::bail!("downloads from this connection type are not yet supported in the CLI")
        }
        Session::Agent(_) => anyhow::bail!("faro-agent connections are not supported in the CLI"),
    }

    staged.as_file().sync_all()?;
    staged.persist(&target).map_err(|e| e.error).with_context(|| format!("place download {}", target.display()))?;
    bar.finish_with_message(format!("downloaded {name}"));
    Ok(())
}

// ---- Misc helpers ------------------------------------------------------

fn make_bar(total: u64, name: &str) -> ProgressBar {
    let bar = if total > 0 {
        let b = ProgressBar::new(total);
        b.set_style(
            ProgressStyle::with_template(
                "{bar:30.cyan/blue} {bytes:>10} / {total_bytes:>10}  {msg}",
            )
            .unwrap(),
        );
        b
    } else {
        let b = ProgressBar::new_spinner();
        b.set_style(ProgressStyle::with_template("{spinner} {bytes:>10}  {msg}").unwrap());
        b
    };
    bar.set_message(name.to_string());
    bar
}

fn basename(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_string()
}

fn parent_of(path: &str) -> String {
    match path.rfind(['/', '\\']) {
        Some(0) => "/".to_string(),
        Some(i) => path[..i].to_string(),
        None => ".".to_string(),
    }
}

fn join_remote(parent: &str, name: &str) -> String {
    if parent.ends_with('/') || parent.ends_with('\\') {
        format!("{parent}{name}")
    } else if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

fn reason_label(r: &faro_lib::sync::SyncReason) -> &'static str {
    match r {
        faro_lib::sync::SyncReason::Missing => "new   ",
        faro_lib::sync::SyncReason::Newer => "newer ",
        faro_lib::sync::SyncReason::SizeChanged => "size  ",
        faro_lib::sync::SyncReason::Edited => "edited",
    }
}

fn fmt_bytes(n: u64) -> String {
    if n < 1024 {
        format!("{n} B")
    } else if n < 1024 * 1024 {
        format!("{:.1} KB", n as f64 / 1024.0)
    } else if n < 1024 * 1024 * 1024 {
        format!("{:.1} MB", n as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", n as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        asset_url, check_mangled_remote_path, exec_exit_code, is_windows_drive_path, parse_semver,
        swap_binary_at, within_limit, wp_route,
    };

    fn block_on<T>(fut: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap().block_on(fut)
    }

    #[test]
    fn exec_limit_ends_a_command_that_never_returns() {
        let stalled = std::future::pending::<()>();
        assert_eq!(block_on(within_limit(Some(20), stalled)), None);
    }

    #[test]
    fn exec_limit_leaves_a_finished_command_alone() {
        assert_eq!(block_on(within_limit(Some(60_000), async { 7 })), Some(7));
        assert_eq!(block_on(within_limit(None, async { 7 })), Some(7));
    }

    #[test]
    fn timed_out_exec_is_a_failure() {
        let timed_out = serde_json::json!({"timedOut": true, "exitCode": null});
        assert_eq!(exec_exit_code(&timed_out), 124);
        let finished = serde_json::json!({"timedOut": false, "exitCode": 3});
        assert_eq!(exec_exit_code(&finished), 3);
        assert_eq!(exec_exit_code(&serde_json::json!({"exitCode": null})), 0);
    }

    #[test]
    fn asset_url_points_at_the_release() {
        assert_eq!(
            asset_url(None, "faro-cli-windows-x86_64.exe"),
            "https://github.com/jhd3197/Faro/releases/latest/download/faro-cli-windows-x86_64.exe"
        );
        assert_eq!(
            asset_url(Some("v1.4.0"), "faro-cli-linux-x86_64"),
            "https://github.com/jhd3197/Faro/releases/download/v1.4.0/faro-cli-linux-x86_64"
        );
    }

    // Plan 10 Phase 0b: the swap must replace the target's bytes even though (on
    // Windows) a running exe can't be overwritten in place — exercised here on a
    // temp file to prove the rename-aside/move-in mechanism.
    #[test]
    fn swap_binary_replaces_target_bytes() {
        let dir = tempdir_unique();
        let target = dir.join("faro-cli.exe");
        std::fs::write(&target, b"OLD BINARY").unwrap();
        swap_binary_at(&target, b"NEW BINARY BYTES").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"NEW BINARY BYTES");
        // No stray temp file left behind.
        assert!(!dir.join("faro-cli.exe.new").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A unique temp dir without pulling in the tempfile crate (Date/rand are
    /// fine in a test binary, unlike the workflow sandbox).
    fn tempdir_unique() -> std::path::PathBuf {
        let mut p = std::env::temp_dir();
        let uniq = format!(
            "faro-cli-test-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        p.push(uniq);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn mangled_path_rejected_only_on_non_windows_target() {
        // Drive-prefixed path against a POSIX server → rejected with the hint.
        let err = check_mangled_remote_path("C:/Program Files/Git/var/www", false)
            .expect_err("should reject a mangled path on a POSIX target");
        let msg = format!("{err}");
        assert!(msg.contains("MSYS_NO_PATHCONV=1"));
        assert!(msg.contains("agent write"));
        // Same path against a genuine Windows machine → allowed (real drive path).
        assert!(check_mangled_remote_path("C:/Users/me/app", true).is_ok());
        // A normal POSIX remote path is always fine, target OS regardless.
        assert!(check_mangled_remote_path("/var/www/html", false).is_ok());
        assert!(check_mangled_remote_path("//var/www", false).is_ok());
    }

    #[test]
    fn collapsed_windows_path_is_rejected_on_any_target() {
        // `C:\Users\Juan` unquoted in bash arrives like this; Windows would
        // resolve it drive-relative and drop the file in the wrong directory.
        for target_is_windows in [true, false] {
            let err = check_mangled_remote_path("C:UsersJuan", target_is_windows)
                .expect_err("collapsed drive path should be rejected");
            assert!(format!("{err}").contains("missing its path separators"));
        }
        // Properly separated drive paths are still fine on a Windows target.
        assert!(check_mangled_remote_path(r"C:\Users\Juan", true).is_ok());
        assert!(check_mangled_remote_path("C:/Users/Juan", true).is_ok());
        // A bare relative path has no drive letter to collapse.
        assert!(check_mangled_remote_path("public_html/wp-content", false).is_ok());
    }

    #[test]
    fn detects_windows_drive_paths() {
        // WordPress routes: slash optional, MSYS rewrites refused.
        assert_eq!(wp_route("wp/v2/posts").unwrap(), "/wp/v2/posts");
        assert_eq!(wp_route("/gf/v2/forms/1").unwrap(), "/gf/v2/forms/1");
        assert!(wp_route("C:/Program Files/Git/wp/v2/posts").is_err());

        // MSYS-mangled remote paths (Plan 10 Phase 3) — these trip the guard.
        assert!(is_windows_drive_path("C:/Program Files/Git/var/www"));
        assert!(is_windows_drive_path(r"C:\Users\me"));
        assert!(is_windows_drive_path("D:/data"));
        // Real remote POSIX paths — never flagged.
        assert!(!is_windows_drive_path("/var/www/html"));
        assert!(!is_windows_drive_path("//var/www")); // the leading-// escape
        assert!(!is_windows_drive_path("./rel"));
        assert!(!is_windows_drive_path("home/user"));
        // A bare drive letter with no separator isn't a path prefix.
        assert!(!is_windows_drive_path("C:"));
    }

    #[test]
    fn semver_parses_and_orders() {
        assert_eq!(parse_semver("1.3.19"), Some((1, 3, 19)));
        assert_eq!(parse_semver("1.4.0"), Some((1, 4, 0)));
        // pre-release / build metadata is ignored down to the core triple.
        assert_eq!(parse_semver("2.0.0-rc1"), Some((2, 0, 0)));
        assert_eq!(parse_semver("2.0.0+build.7"), Some((2, 0, 0)));
        // short forms default missing components to 0.
        assert_eq!(parse_semver("3"), Some((3, 0, 0)));
        assert_eq!(parse_semver("3.2"), Some((3, 2, 0)));
        // garbage suppresses the check rather than firing a bogus warning.
        assert_eq!(parse_semver("nightly"), None);
    }

    #[test]
    fn stale_when_cli_older_than_app() {
        // The staleness warning fires iff cli < app (Plan 10 Phase 0a).
        assert!(parse_semver("1.3.10") < parse_semver("1.3.19"));
        assert!(parse_semver("1.2.99") < parse_semver("1.3.0"));
        // Same or newer is NOT stale.
        assert!(!(parse_semver("1.3.19") < parse_semver("1.3.19")));
        assert!(!(parse_semver("1.4.0") < parse_semver("1.3.19")));
    }
}
