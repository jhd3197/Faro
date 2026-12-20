use async_trait::async_trait;
use serde::{Deserialize, Serialize};

pub mod agent;
pub mod boxdrive;
pub mod dropbox;
pub mod dynamics;
pub mod ftp;
pub mod gdrive;
pub mod http;
pub mod hubspot;
pub mod local;
pub mod object;
pub mod onedrive;
pub mod sftp;
pub mod shopify;
pub mod webdav;
pub mod wordpress;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    File,
    Directory,
    Symlink,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub kind: FileKind,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
    /// Backend-supplied opaque change token when it has one (object stores
    /// expose an ETag). Treat it as a change *token*, not a content hash —
    /// multipart-S3 ETags aren't MD5s. `None` for backends that rely on
    /// mtime+size instead. See [`ChangeSignal`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    /// A symlink whose target is a directory (a Windows directory link or
    /// junction, or a link to a folder over SFTP): the browser opens it like
    /// a folder, while deleting it removes only the link.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub link_dir: bool,
}

/// Browser-only listing. Skipped entries must stay visible as a warning;
/// callers that infer absence (sync, transfers, deletion) use `list_dir`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub entries: Vec<DirEntry>,
    pub skipped_entries: usize,
}

impl DirectoryListing {
    pub fn into_complete(self) -> anyhow::Result<Vec<DirEntry>> {
        anyhow::ensure!(self.skipped_entries == 0,
            "Incomplete directory listing: {} entries have unsupported names containing '/' or '\\'. Rename them with another client before scanning or processing this folder.",
            self.skipped_entries);
        Ok(self.entries)
    }
}

/// The cheapest reliable "did this file change" a backend can offer. Consumed by
/// folder-sync's `sync_state` index (Plan 3), diff's `--hash` mode (Plan 6), and
/// declared per-backend so callers stop guessing from mtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeSignal {
    /// POSIX-ish: compare size + mtime (SFTP, FTP, local, agent).
    MtimeSize,
    /// Object stores: compare the opaque ETag on `DirEntry.etag`.
    Etag,
    /// Neither is reliable; a content hash is required (no backend declares this
    /// today — reserved so a future backend can opt in without a schema change).
    Hash,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub can_chmod: bool,
    pub can_symlink: bool,
    pub can_rename: bool,
    pub has_directories: bool,
    /// Backend runs shell commands (gates server-side archive + "open terminal
    /// here"). True for SSH; false for local/FTP/object stores.
    pub has_shell: bool,
    /// Backend runs typed, non-shell commands (gates the WordPress command
    /// palette/console and the Agent Bridge `wp` tool). True only for
    /// WordPress; SSH keeps `has_shell`.
    #[serde(default)]
    pub has_commands: bool,
    /// Nothing here can be written, renamed or deleted (a plain web server).
    /// The UI then offers downloads only.
    #[serde(default)]
    pub read_only: bool,
    /// How this backend reports change — drives the sync index's staleness check.
    pub change_signal: ChangeSignal,
}

/// Unified filesystem abstraction. Each backend (Local, SFTP, S3, FTP, ...)
/// implements this trait. The UI queries `capabilities()` to know what actions
/// to expose per-backend.
#[async_trait]
pub trait RemoteFs: Send + Sync {
    /// Complete listing or an error; never silently omit unrepresentable names.
    async fn list_dir(&self, path: &str) -> anyhow::Result<Vec<DirEntry>>;
    /// Display-only listing. Other backends remain strict by default.
    async fn browse_dir(&self, path: &str) -> anyhow::Result<DirectoryListing> {
        Ok(DirectoryListing { entries: self.list_dir(path).await?, skipped_entries: 0 })
    }
    async fn rename(&self, from: &str, to: &str) -> anyhow::Result<()>;
    /// Guarded publication; protocols without conditional moves retain a race.
    /// Backends with atomic no-replace primitives override this method.
    async fn rename_no_replace(&self, from: &str, to: &str) -> anyhow::Result<()> {
        let (parent, name) = match to.rfind(['/', '\\']) {
            Some(0) => ("/", &to[1..]),
            Some(2) if to.as_bytes().get(1) == Some(&b':') => (&to[..3], &to[3..]),
            Some(i) => (&to[..i], &to[i + 1..]),
            None => (".", to),
        };
        anyhow::ensure!(!self.list_dir(parent).await?.iter().any(|e| e.name.eq_ignore_ascii_case(name)),
            "Destination already exists: {to}");
        self.rename(from, to).await
    }
    /// Delete a file. For a directory, `recursive=true` walks children first.
    async fn delete(&self, path: &str, recursive: bool) -> anyhow::Result<()>;
    async fn create_dir(&self, path: &str) -> anyhow::Result<()>;
    async fn chmod(&self, path: &str, mode: u32) -> anyhow::Result<()>;
    fn capabilities(&self) -> Capabilities;
    /// Turn a relative path ("." / "./x" / "..") into the absolute path the
    /// server uses. Only backends with a server-side realpath override this.
    async fn canonicalize(&self, path: &str) -> anyhow::Result<String> {
        anyhow::bail!("This connection cannot resolve relative paths ({path})")
    }
}
