//! Edit-in-place: download a remote file to a temp dir, open it in the
//! user's default editor, watch for saves, and upload back. Modelled on the
//! FileZilla "View/Edit" flow.
//!
//! Lifecycle:
//!   1. Frontend calls `start_edit(session_id, remote_path)`.
//!   2. Backend downloads the file to `tempdir/faro-edits/{uuid}/{basename}`.
//!   3. Backend opens the tempfile with the OS default editor.
//!   4. A `notify` watcher monitors the tempfile's parent dir. On every Modify
//!      event we debounce 500 ms, then upload the tempfile back to
//!      `remote_path` and emit `editor://saved`.
//!   5. Stopping rechecks the editable file, including saves still in debounce.
//!      An unsent revision pauses uploads until retry or explicit discard.

#[cfg(windows)]
use crate::proc::NoConsoleWindow;
use object_store::ObjectStoreExt as _;
use crate::session::Session;
use anyhow::{Context, Result};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use uuid::Uuid;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditSavedEvent {
    pub edit_id: String,
    pub remote_path: String,
    pub bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditStartedEvent {
    pub edit_id: String,
    pub session_id: String,
    pub remote_path: String,
    pub local_temp_path: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditErrorEvent {
    pub edit_id: String,
    pub remote_path: String,
    pub message: String,
}

struct EditState {
    /// Held only to keep the watcher alive. Dropping it stops the watcher.
    _watcher: RecommendedWatcher,
    edit: Arc<LiveEdit>,
}

struct LiveEdit {
    id: String,
    session: Arc<Session>,
    remote: String,
    local: PathBuf,
    progress: Mutex<EditProgress>,
}

struct EditProgress {
    stamp: Option<(u64, Option<i64>, Option<String>)>,
    /// Digest of the download, then of the exact snapshot last uploaded.
    synced: String,
    failed: bool,
    paused: bool,
    stopped: bool,
}

impl EditProgress {
    /// A save may be in the OS event queue, or the editor may have replaced
    /// the file without advancing its timestamp. Always inspect the bytes.
    async fn stop(&mut self, local: &Path, discard: Option<&str>) -> Result<Option<String>> {
        let before = match tokio::fs::metadata(local).await {
            Ok(metadata) => metadata,
            // If the editor moved the copy elsewhere, detach the watcher
            // without deleting anything at the old path.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                self.stopped = true;
                return Ok(None);
            }
            Err(e) => return Err(e).context("Checking the local edit copy"),
        };
        let revision = crate::transfer::local_sha256(local).await
            .with_context(|| format!("Checking local edit {}", local.display()))?;
        // The external editor does not share our lock. An atomic save while
        // hashing can leave the reader looking at the previous file.
        let after = tokio::fs::metadata(local).await.context("Rechecking the local edit copy")?;
        anyhow::ensure!(
            before.len() == after.len() && before.modified()? == after.modified()?,
            "The local edit changed while checking it. Try stopping again."
        );
        if (self.failed || revision != self.synced)
            && !(self.paused && discard == Some(revision.as_str()))
        {
            self.paused = true;
            return Ok(Some(revision));
        }
        // A user may have saved a sibling file here. Only remove our own copy.
        tokio::fs::remove_file(local).await.context("Removing the local edit copy")?;
        self.stopped = true;
        Ok(None)
    }
}

impl LiveEdit {
    async fn upload(&self, app: &AppHandle, retry: bool) {
        let mut progress = self.progress.lock().await;
        if progress.stopped || (progress.paused && !retry) {
            return;
        }
        // Editors can save again while the network is slow. Send an immutable
        // snapshot and only acknowledge those bytes. Further saves stay queued.
        let snapshot = self.local.with_file_name(format!(".faro-upload-{}", Uuid::new_v4()));
        let result = self.upload_snapshot(app, &mut progress, &snapshot).await;
        let _ = tokio::fs::remove_file(&snapshot).await;
        match result {
            Ok(Some(bytes)) => {
                progress.failed = false;
                progress.paused = false;
                let _ = app.emit("editor://saved", EditSavedEvent {
                    edit_id: self.id.clone(), remote_path: self.remote.clone(), bytes,
                });
            }
            Ok(None) => {}
            Err(e) => {
                progress.failed = true;
                let _ = app.emit("editor://error", EditErrorEvent {
                    edit_id: self.id.clone(), remote_path: self.remote.clone(), message: format!("{e:#}"),
                });
            }
        }
    }

    async fn upload_snapshot(
        &self, app: &AppHandle, progress: &mut EditProgress, snapshot: &Path,
    ) -> Result<Option<u64>> {
        tokio::fs::copy(&self.local, snapshot).await.context("Reading the local edit")?;
        let revision = crate::transfer::local_sha256(snapshot).await?;
        if revision == progress.synced && !progress.failed && !progress.paused {
            return Ok(None);
        }
        let _ = app.emit("editor://saving", &self.id);
        let now = remote_stamp(&self.session, &self.remote).await;
        if progress.stamp.is_some() && now != progress.stamp {
            anyhow::bail!(if now.is_none() {
                "Could not check the server version. Reconnect and retry, or save a local copy."
            } else {
                "The server file changed. Save a local copy and reopen the server version to compare."
            });
        }
        let bytes = upload_from(&self.session, &snapshot.to_string_lossy(), &self.remote).await?;
        progress.synced = revision;
        progress.stamp = remote_stamp(&self.session, &self.remote).await;
        Ok(Some(bytes))
    }
}

pub struct EditManager {
    sessions: Mutex<HashMap<String, EditState>>,
}

/// Where edit-in-place keeps its local copies, one folder per edit.
pub fn edits_root() -> PathBuf {
    std::env::temp_dir().join("faro-edits")
}

impl EditManager {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub async fn start(
        &self,
        session: Arc<Session>,
        session_id: String,
        remote_path: String,
        editor: Option<String>,
        app: AppHandle,
    ) -> Result<EditStartedEvent> {
        let edit_id = Uuid::new_v4().to_string();
        let base = edits_root().join(&edit_id);
        std::fs::create_dir_all(&base).context("create temp dir for edit")?;

        let name = remote_path
            .rsplit(['/', '\\'])
            .next()
            .filter(|s| crate::transfer::is_plain_local_name(s))
            .unwrap_or("file");
        let local_path = base.join(local_edit_name(name));

        // Download the file into the tempfile.
        download_to(&session, &remote_path, &local_path)
            .await
            .with_context(|| format!("downloading {remote_path}"))?;

        let edit = Arc::new(LiveEdit {
            id: edit_id.clone(),
            session: session.clone(),
            remote: remote_path.clone(),
            local: local_path.clone(),
            progress: Mutex::new(EditProgress {
                stamp: remote_stamp(&session, &remote_path).await,
                synced: crate::transfer::local_sha256(&local_path).await?,
                failed: false,
                paused: false,
                stopped: false,
            }),
        });

        // Channel from the sync notify thread → our async debounce task.
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
        let mut watcher: RecommendedWatcher = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                if let Ok(event) = res {
                    let _ = tx.send(event);
                }
            },
            notify::Config::default(),
        )
        .context("creating notify watcher")?;
        // Watch the parent dir so atomic-rename saves (write to .swp, rename
        // over) still trigger us.
        watcher
            .watch(&base, RecursiveMode::NonRecursive)
            .context("watching tempdir")?;

        // Spawn the debounce + upload task. Lives as long as the watcher
        // sends events; exits cleanly when the watcher is dropped.
        let worker = edit.clone();
        let target_file = local_path
            .file_name()
            .map(|s| s.to_owned())
            .unwrap_or_default();

        tokio::spawn(async move {
            let debounce = Duration::from_millis(500);

            loop {
                let event = match rx.recv().await {
                    Some(e) => e,
                    None => return, // watcher dropped
                };

                if !is_write_event(&event) {
                    continue;
                }
                // Only react to events touching our specific file, in case
                // the editor wrote sibling .swp / lockfiles.
                if !event.paths.iter().any(|p| p.file_name() == Some(&target_file)) {
                    continue;
                }

                // Debounce: collect further events for `debounce` ms before
                // acting. Editor saves can fan out into 3+ events in a row.
                loop {
                    match tokio::time::timeout(debounce, rx.recv()).await {
                        Ok(Some(_)) => continue, // another event arrived — keep waiting
                        Ok(None) => return,
                        Err(_) => break, // debounce window expired
                    }
                }

                worker.upload(&app, false).await;
            }
        });

        // Spawn the editor — non-blocking; we keep watching regardless of
        // whether the editor process exits. Uses the configured editor command
        // when set, else the OS default app.
        spawn_editor(&local_path, editor.as_deref())?;

        let started = EditStartedEvent {
            edit_id: edit_id.clone(),
            session_id,
            remote_path,
            local_temp_path: local_path.to_string_lossy().into_owned(),
        };

        self.sessions.lock().await.insert(
            edit_id,
            EditState {
                _watcher: watcher,
                edit,
            },
        );
        Ok(started)
    }

    /// Temp folders of edits that are open right now; everything else under
    /// `faro-edits` is a leftover a crash or quit didn't clean up.
    pub async fn open_dirs(&self) -> std::collections::HashSet<PathBuf> {
        self.sessions
            .lock()
            .await
            .values()
            .filter_map(|s| s.edit.local.parent().map(Path::to_owned))
            .collect()
    }

    async fn find(&self, edit_id: &str) -> Result<Arc<LiveEdit>> {
        self.sessions.lock().await.get(edit_id)
            .map(|state| state.edit.clone()).context("This edit is no longer open")
    }

    pub async fn retry(&self, edit_id: &str, app: &AppHandle) -> Result<()> {
        self.find(edit_id).await?.upload(app, true).await;
        Ok(())
    }

    pub async fn stop(&self, edit_id: &str, discard: Option<&str>) -> Result<Option<String>> {
        let edit = self.find(edit_id).await?;
        let mut progress = edit.progress.try_lock()
            .context("An upload is in progress. Save a copy or wait for it to finish.")?;
        if let Some(revision) = progress.stop(&edit.local, discard).await? {
            return Ok(Some(revision));
        }
        self.sessions.lock().await.remove(edit_id);
        if let Some(dir) = edit.local.parent() {
            let _ = tokio::fs::remove_dir(dir).await;
        }
        Ok(None)
    }
}

impl Default for EditManager {
    fn default() -> Self {
        Self::new()
    }
}

fn is_write_event(event: &Event) -> bool {
    matches!(
        event.kind,
        EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_)
    )
}

/// The temp copy's name is only cosmetic (the upload goes to the remote path),
/// and a custom editor is launched through `cmd /c`, so strip what `cmd` would
/// read as syntax: a remote `notes&calc.exe` must not run `calc.exe`.
/// `(size, modified, etag)` of `remote_path` from a listing of its parent —
/// the one lookup every backend supports. `None` when it can't be listed, in
/// which case saves aren't conflict-checked.
pub(crate) async fn remote_stamp(
    session: &Arc<Session>,
    remote_path: &str,
) -> Option<(u64, Option<i64>, Option<String>)> {
    let trimmed = remote_path.trim_end_matches('/');
    let (dir, name) = match trimmed.rfind('/') {
        Some(0) => ("/", &trimmed[1..]),
        Some(i) => (&trimmed[..i], &trimmed[i + 1..]),
        None => (".", trimmed),
    };
    let entries = crate::commands::fs_for_session(session).list_dir(dir).await.ok()?;
    entries
        .into_iter()
        .find(|e| e.name == name)
        .map(|e| (e.size, e.modified, e.etag))
}

fn local_edit_name(name: &str) -> String {
    name.chars()
        .map(|c| if "&^%!()<>|\"".contains(c) { '_' } else { c })
        .collect()
}

#[cfg(target_os = "windows")]
fn spawn_editor(path: &std::path::Path, editor: Option<&str>) -> Result<()> {
    if let Some(cmd) = editor.map(str::trim).filter(|c| !c.is_empty()) {
        // Route through `cmd /c` so PATH shims like `code` (code.cmd) resolve;
        // a bare CreateProcess won't find a .cmd by name.
        std::process::Command::new("cmd")
            .args(["/c", cmd])
            .arg(path)
            .no_console_window()
            .spawn()
            .with_context(|| format!("spawn editor `{cmd}` for {}", path.display()))?;
        return Ok(());
    }
    // Open with the associated app via the shell's file handler, not
    // `cmd /c start`, so the path is never parsed as a command line.
    std::process::Command::new("rundll32")
        .arg("url.dll,FileProtocolHandler")
        .arg(path)
        .no_console_window()
        .spawn()
        .with_context(|| format!("spawn editor for {}", path.display()))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn spawn_editor(path: &std::path::Path, editor: Option<&str>) -> Result<()> {
    if let Some(cmd) = editor.map(str::trim).filter(|c| !c.is_empty()) {
        std::process::Command::new(cmd)
            .arg(path)
            .spawn()
            .with_context(|| format!("spawn editor `{cmd}` for {}", path.display()))?;
        return Ok(());
    }
    std::process::Command::new("open")
        .arg(path)
        .spawn()
        .with_context(|| format!("spawn editor for {}", path.display()))?;
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn spawn_editor(path: &std::path::Path, editor: Option<&str>) -> Result<()> {
    // Explicit setting wins, then $EDITOR, else xdg-open for the desktop.
    let chosen = editor
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(str::to_owned)
        .or_else(|| std::env::var("EDITOR").ok().filter(|e| !e.is_empty()));
    if let Some(cmd) = chosen {
        std::process::Command::new(&cmd)
            .arg(path)
            .spawn()
            .with_context(|| format!("spawn editor `{cmd}` for {}", path.display()))?;
        return Ok(());
    }
    std::process::Command::new("xdg-open")
        .arg(path)
        .spawn()
        .with_context(|| format!("xdg-open {}", path.display()))?;
    Ok(())
}

/// Download from any backend to a local path. Mirrors the streaming logic in
/// transfer.rs but writes to a known destination instead of emitting progress.
pub(crate) async fn download_to(
    session: &Session,
    remote_path: &str,
    local_path: &std::path::Path,
) -> Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    if let Some(parent) = local_path.parent() {
        std::fs::create_dir_all(parent).ok();
    }

    match session {
        Session::Ssh(ssh) => {
            let cell = ssh.ensure_sftp().await?;
            let sftp = cell.lock().await;
            let mut remote = sftp
                .open(remote_path)
                .await
                .with_context(|| format!("open sftp {remote_path}"))?;
            let mut local = tokio::fs::File::create(local_path).await?;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let n = remote.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                local.write_all(&buf[..n]).await?;
            }
            local.flush().await?;
        }
        Session::Ftp(ftp) => {
            let ftp = ftp.clone();
            let remote = remote_path.to_string();
            let dest = local_path.to_path_buf();
            ftp.with_stream(move |stream| {
                let file = std::fs::File::create(&dest)
                    .with_context(|| format!("create {}", dest.display()))?;
                stream.retr_to_writer(&remote, std::io::BufWriter::new(file))?;
                Ok(())
            })
            .await?;
        }
        Session::Object(obj) => {
            use futures::StreamExt;
            let key = remote_path.trim_start_matches('/');
            let p = object_store::path::Path::parse(key)?;
            let get = obj
                .store
                .get(&p)
                .await
                .with_context(|| format!("object get {key}"))?;
            let mut file = tokio::fs::File::create(local_path).await?;
            let mut stream = get.into_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
        }
        Session::Webdav(dav) => {
            use futures::StreamExt;
            let url = dav.url_for(remote_path, false);
            let resp = dav
                .request(reqwest::Method::GET, url)
                .send()
                .await
                .with_context(|| format!("webdav get {remote_path}"))?;
            if !resp.status().is_success() {
                return Err(anyhow::anyhow!(
                    "webdav get {remote_path}: HTTP {}",
                    resp.status().as_u16()
                ));
            }
            let mut file = tokio::fs::File::create(local_path).await?;
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
        }
        Session::Http(http) => {
            use futures::StreamExt;
            let url = http.url_for(remote_path, false);
            let resp = http
                .request(reqwest::Method::GET, url)
                .send()
                .await
                .with_context(|| format!("http get {remote_path}"))?;
            if !resp.status().is_success() {
                return Err(anyhow::anyhow!(
                    "http get {remote_path}: HTTP {}",
                    resp.status().as_u16()
                ));
            }
            let mut file = tokio::fs::File::create(local_path).await?;
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
        }
        Session::Dropbox(dbx) => {
            use futures::StreamExt;
            let arg = serde_json::json!({
                "path": crate::remotefs::dropbox::dropbox_api_path(remote_path)
            })
            .to_string();
            let resp = dbx.content_get("/2/files/download", &arg).await?;
            let mut file = tokio::fs::File::create(local_path).await?;
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
        }
        Session::OneDrive(od) => {
            use futures::StreamExt;
            let resp = od
                .get_stream(&crate::remotefs::onedrive::content_ref(remote_path))
                .await?;
            let mut file = tokio::fs::File::create(local_path).await?;
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
        }
        Session::GDrive(gd) => {
            use futures::StreamExt;
            let (file_id, _) = gd
                .resolve_item(remote_path)
                .await?
                .ok_or_else(|| anyhow::anyhow!("{remote_path}: not found"))?;
            let resp = gd.get_stream(&format!("/files/{file_id}?alt=media")).await?;
            let mut file = tokio::fs::File::create(local_path).await?;
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
        }
        Session::Box(bx) => {
            use futures::StreamExt;
            let (file_id, _) = bx
                .resolve_item(remote_path)
                .await?
                .ok_or_else(|| anyhow::anyhow!("{remote_path}: not found"))?;
            let resp = bx.get_stream(&format!("/files/{file_id}/content")).await?;
            let mut file = tokio::fs::File::create(local_path).await?;
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
        }
        Session::Shopify(sh) => {
            let data = crate::remotefs::shopify::read_asset(sh, remote_path).await?;
            let mut file = tokio::fs::File::create(local_path).await?;
            file.write_all(&data).await?;
            file.flush().await?;
        }
        Session::HubSpot(hs) => {
            let data = crate::remotefs::hubspot::read_file(hs, remote_path).await?;
            let mut file = tokio::fs::File::create(local_path).await?;
            file.write_all(&data).await?;
            file.flush().await?;
        }
        Session::Dynamics(dynm) => {
            let data = crate::remotefs::dynamics::read_file(dynm, remote_path).await?;
            let mut file = tokio::fs::File::create(local_path).await?;
            file.write_all(&data).await?;
            file.flush().await?;
        }
        Session::WordPress(wp) => {
            let data = crate::remotefs::wordpress::read_file(wp, remote_path).await?;
            let mut file = tokio::fs::File::create(local_path).await?;
            file.write_all(&data).await?;
            file.flush().await?;
        }
        Session::Agent(agent) => {
            use base64::Engine as _;
            use faro_agent_proto::msg::{Request, Response};
            let mut file = tokio::fs::File::create(local_path).await?;
            let mut offset: u64 = 0;
            loop {
                let resp = agent
                    .request(Request::ReadChunk { path: remote_path.to_string(), offset, len: 0 })
                    .await?;
                let (data, eof) = match resp {
                    Response::Chunk { data, eof } => (data, eof),
                    Response::Error { message, .. } => {
                        return Err(anyhow::anyhow!("read {remote_path}: {message}"))
                    }
                    other => return Err(anyhow::anyhow!("read {remote_path}: unexpected {other:?}")),
                };
                let bytes = base64::engine::general_purpose::STANDARD.decode(&data)?;
                if !bytes.is_empty() {
                    file.write_all(&bytes).await?;
                    offset += bytes.len() as u64;
                }
                if eof {
                    break;
                }
            }
            file.flush().await?;
        }
    }
    Ok(())
}

/// Upload a local file back to `remote_path`, returning the byte count. Writes
/// in place (replacing whatever is at `remote_path`) on every backend — also the
/// engine behind the Agent Bridge's `write` on protocols with no direct write op.
pub(crate) async fn upload_from(
    session: &Session,
    local_path: &str,
    remote_path: &str,
) -> Result<u64> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let local = std::path::PathBuf::from(local_path);
    let size = tokio::fs::metadata(&local)
        .await
        .with_context(|| format!("stat {}", local.display()))?
        .len();

    match session {
        Session::Ssh(ssh) => {
            let cell = ssh.ensure_sftp().await?;
            let sftp = cell.lock().await;
            let mut remote = sftp
                .create(remote_path)
                .await
                .with_context(|| format!("create sftp {remote_path}"))?;
            let mut local_f = tokio::fs::File::open(&local).await?;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let n = local_f.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                remote.write_all(&buf[..n]).await?;
            }
            remote.flush().await?;
        }
        Session::Ftp(ftp) => {
            let ftp = ftp.clone();
            let remote = remote_path.to_string();
            let src = local.clone();
            ftp.with_stream(move |stream| {
                let file = std::fs::File::open(&src)
                    .with_context(|| format!("open {}", src.display()))?;
                let mut reader = std::io::BufReader::new(file);
                stream.put_from_reader(&remote, &mut reader)?;
                Ok(())
            })
            .await?;
        }
        Session::Object(obj) => {
            let key = remote_path.trim_start_matches('/');
            let p = object_store::path::Path::parse(key)?;
            let mut file = tokio::fs::File::open(&local).await?;
            let mut buf = Vec::with_capacity(size as usize);
            file.read_to_end(&mut buf).await?;
            obj.store
                .put(&p, bytes::Bytes::from(buf).into())
                .await
                .with_context(|| format!("object put {key}"))?;
        }
        Session::Webdav(dav) => {
            use tokio_util::io::ReaderStream;
            let file = tokio::fs::File::open(&local).await?;
            let body = reqwest::Body::wrap_stream(ReaderStream::new(file));
            let url = dav.url_for(remote_path, false);
            let resp = dav
                .request(reqwest::Method::PUT, url)
                .header(reqwest::header::CONTENT_LENGTH, size)
                .body(body)
                .send()
                .await
                .with_context(|| format!("webdav put {remote_path}"))?;
            if !resp.status().is_success() {
                return Err(anyhow::anyhow!(
                    "webdav put {remote_path}: HTTP {}",
                    resp.status().as_u16()
                ));
            }
        }
        Session::Http(_) => {
            return Err(anyhow::anyhow!(
                "HTTP source is read-only — saving edits is not supported"
            ));
        }
        Session::Dropbox(dbx) => {
            use tokio_util::io::ReaderStream;
            let arg = serde_json::json!({
                "path": crate::remotefs::dropbox::dropbox_api_path(remote_path),
                "mode": "overwrite", "autorename": false, "mute": true
            })
            .to_string();
            let token = dbx.access_token().await?;
            let f = tokio::fs::File::open(&local).await?;
            let body = reqwest::Body::wrap_stream(ReaderStream::new(f));
            let resp = dbx
                .client
                .post(format!("{}/2/files/upload", dbx.content_base))
                .bearer_auth(&token)
                .header("Dropbox-API-Arg", &arg)
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .body(body)
                .send()
                .await
                .with_context(|| format!("dropbox upload {remote_path}"))?;
            if !resp.status().is_success() {
                let code = resp.status().as_u16();
                let text = resp.text().await.unwrap_or_default();
                return Err(anyhow::anyhow!("dropbox upload {remote_path} ({code}): {text}"));
            }
        }
        Session::OneDrive(od) => {
            use tokio_util::io::ReaderStream;
            let token = od.access_token().await?;
            let f = tokio::fs::File::open(&local).await?;
            let body = reqwest::Body::wrap_stream(ReaderStream::new(f));
            let resp = od
                .client
                .put(format!(
                    "{}{}",
                    od.graph_base,
                    crate::remotefs::onedrive::content_ref(remote_path)
                ))
                .bearer_auth(&token)
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .body(body)
                .send()
                .await
                .with_context(|| format!("onedrive upload {remote_path}"))?;
            if !resp.status().is_success() {
                let code = resp.status().as_u16();
                let text = resp.text().await.unwrap_or_default();
                return Err(anyhow::anyhow!("onedrive upload {remote_path} ({code}): {text}"));
            }
        }
        Session::GDrive(gd) => {
            gd.upload_existing_file(&local, remote_path, |_| std::future::ready(Ok(()))).await?;
        }
        Session::Box(bx) => {
            // Edit-in-place uploads a new version of the existing file.
            let (file_id, _) = bx
                .resolve_item(remote_path)
                .await?
                .ok_or_else(|| anyhow::anyhow!("{remote_path}: not found"))?;
            let token = bx.access_token().await?;
            let bytes = tokio::fs::read(&local).await?;
            let part = reqwest::multipart::Part::bytes(bytes)
                .file_name(crate::session::boxdrive::basename(remote_path).to_string());
            let form = reqwest::multipart::Form::new().part("file", part);
            let resp = bx
                .client
                .post(format!("{}/files/{file_id}/content", bx.upload_base))
                .bearer_auth(&token)
                .multipart(form)
                .send()
                .await
                .with_context(|| format!("box update {remote_path}"))?;
            if !resp.status().is_success() {
                let code = resp.status().as_u16();
                let text = resp.text().await.unwrap_or_default();
                return Err(anyhow::anyhow!("box upload {remote_path} ({code}): {text}"));
            }
        }
        Session::Shopify(sh) => {
            // Create and update are the same PUT in the Assets API.
            let data = tokio::fs::read(&local).await?;
            crate::remotefs::shopify::write_asset(sh, remote_path, &data).await?;
        }
        Session::HubSpot(hs) => {
            // Create and update are the same multipart PUT in the Source Code
            // API.
            let data = tokio::fs::read(&local).await?;
            crate::remotefs::hubspot::write_file(hs, remote_path, &data).await?;
        }
        Session::Dynamics(dynm) => {
            // Create or update by name lookup, then publish — save = deployed.
            let data = tokio::fs::read(&local).await?;
            crate::remotefs::dynamics::write_file(dynm, remote_path, &data).await?;
        }
        Session::WordPress(wp) => {
            // A REST resource is PUT back (refused if it changed since it was
            // opened); a media file can only be added, not replaced.
            let data = tokio::fs::read(&local).await?;
            crate::remotefs::wordpress::write_file(wp, remote_path, &data).await?;
        }
        Session::Agent(agent) => {
            use base64::Engine as _;
            use faro_agent_proto::msg::{Request, Response};
            let mut file = tokio::fs::File::open(&local).await?;
            let mut buf = vec![0u8; 128 * 1024];
            let mut offset: u64 = 0;
            let mut first = true;
            loop {
                let n = file.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                match agent
                    .request(Request::WriteChunk {
                        path: remote_path.to_string(),
                        offset,
                        data,
                        truncate: first,
                        done: false,
                    })
                    .await?
                {
                    Response::Written { .. } => {}
                    Response::Error { message, .. } => {
                        return Err(anyhow::anyhow!("write {remote_path}: {message}"))
                    }
                    other => return Err(anyhow::anyhow!("write {remote_path}: unexpected {other:?}")),
                }
                offset += n as u64;
                first = false;
            }
        }
    }
    Ok(size)
}


#[cfg(test)]
mod tests {
    use super::*;

    async fn open_copy() -> (PathBuf, EditProgress) {
        let dir = std::env::temp_dir().join(format!("faro-edit-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("notes.md");
        std::fs::write(&path, b"sent").unwrap();
        let progress = EditProgress {
            synced: crate::transfer::local_sha256(&path).await.unwrap(),
            stamp: None,
            failed: false,
            paused: false,
            stopped: false,
        };
        (path, progress)
    }

    #[tokio::test]
    async fn stopping_after_a_move_leaves_the_renamed_copy_alone() {
        let (file, mut progress) = open_copy().await;
        let moved = file.with_file_name("moved.md");
        std::fs::write(&file, b"unsent").unwrap();
        std::fs::rename(&file, &moved).unwrap();
        assert!(progress.stop(&file, None).await.unwrap().is_none());
        assert!(progress.stopped);
        assert_eq!(std::fs::read(&moved).unwrap(), b"unsent");
        std::fs::remove_file(moved).unwrap();
        std::fs::remove_dir(file.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn stop_during_debounce_keeps_same_size_edits_until_explicit_discard() {
        let (file, mut progress) = open_copy().await;
        std::fs::write(&file, b"edit").unwrap();
        let first = progress.stop(&file, None).await.unwrap().unwrap();
        assert!(progress.paused && !progress.stopped);
        assert_eq!(std::fs::read(&file).unwrap(), b"edit");

        // A confirmation for an older revision cannot discard a newer save.
        std::fs::write(&file, b"next").unwrap();
        let next = progress.stop(&file, Some(&first)).await.unwrap().unwrap();
        assert_ne!(first, next);
        assert_eq!(std::fs::read(&file).unwrap(), b"next");
        assert!(progress.stop(&file, Some(&next)).await.unwrap().is_none());
        assert!(!file.exists() && progress.stopped);
        std::fs::remove_dir(file.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn failed_upload_retains_local_copy_even_if_bytes_match_previous_download() {
        let (file, mut progress) = open_copy().await;
        progress.failed = true;
        assert!(progress.stop(&file, None).await.unwrap().is_some());
        assert_eq!(std::fs::read(&file).unwrap(), b"sent");
        // A successful retry of these exact bytes allows ordinary cleanup.
        progress.failed = false;
        progress.paused = false;
        let copy = file.with_file_name("kept.md");
        std::fs::copy(&file, &copy).unwrap();
        assert!(progress.stop(&file, None).await.unwrap().is_none());
        assert_eq!(std::fs::read(&copy).unwrap(), b"sent");
        std::fs::remove_file(copy).unwrap();
        std::fs::remove_dir(file.parent().unwrap()).unwrap();
    }

    #[test]
    fn edit_name_drops_cmd_syntax() {
        assert_eq!(local_edit_name("notes&calc.exe"), "notes_calc.exe");
        assert_eq!(local_edit_name("%PATH%|x"), "_PATH__x");
        assert_eq!(local_edit_name("site config.php"), "site config.php");
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;

    /// A remote write made after the file was opened changes its stamp, so the
    /// next save is held back instead of overwriting it. Needs the servers from
    /// `transfer::live_tests` (FARO_LIVE_SFTP / FARO_LIVE_FTP).
    #[tokio::test]
    #[ignore = "needs FARO_LIVE_SFTP / FARO_LIVE_FTP"]
    async fn live_remote_change_is_detected() {
        let sftp = crate::transfer::live_tests::sftp_session().await;
        let ftp = crate::transfer::live_tests::ftp_session().await;
        for session in [sftp, ftp].into_iter().flatten() {
            let local = std::env::temp_dir().join(format!("faro-stamp-{}", Uuid::new_v4()));
            let remote = format!("/home/faro/stamp-{}.txt", Uuid::new_v4().simple());
            std::fs::write(&local, b"opened").unwrap();
            upload_from(&session, local.to_str().unwrap(), &remote).await.unwrap();
            let opened = remote_stamp(&session, &remote).await;
            assert!(opened.is_some(), "stamp readable");
            assert_eq!(remote_stamp(&session, &remote).await, opened, "unchanged file, same stamp");

            std::fs::write(&local, b"a teammate changed this").unwrap();
            upload_from(&session, local.to_str().unwrap(), &remote).await.unwrap();
            assert_ne!(remote_stamp(&session, &remote).await, opened, "remote edit detected");
            let _ = crate::commands::fs_for_session(&session).delete(&remote, false).await;
            let _ = std::fs::remove_file(&local);
        }
    }
}
