//! "Update" overwrite policy: skip an upload whose content is already on the
//! server, so re-pushing a whole `dist/` only sends what really changed.
//!
//! The remote size must equal the local size. After that:
//! - SFTP and the Faro Agent hash the file on the server, which settles it.
//! - FTP, object stores, WebDAV and SFTP hosts without `sha256sum` can't. For
//!   those we remember what *we* last uploaded to that path: its SHA-256 and
//!   the version the server showed right afterwards (ETag or modified time).
//!   The file is unchanged when the server still shows that version and the
//!   local file still has that SHA-256.
//! - Cloud services (Dropbox, WordPress, …) may convert or rename what they
//!   store, so their files are always sent.
//!
//! Any doubt (a failed stat, an unreadable memory, no version to compare) means
//! "changed". One gap is left: a modified time in whole seconds can't show a
//! same-size edit made in the same second as our upload.

use super::verify;
use crate::session::Session;
use object_store::ObjectStoreExt as _;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

/// Most remembered uploads kept; the oldest go first when a project is huge.
const MAX_ENTRIES: usize = 50_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Entry {
    size: u64,
    sha256: String,
    /// The server's ETag or modified time right after our upload.
    version: String,
    /// Insertion order, for trimming.
    seq: u64,
}

#[derive(Default)]
struct Cache {
    entries: HashMap<String, Entry>,
    next_seq: u64,
    path: Option<PathBuf>,
    loaded: bool,
}

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(Cache::default()))
}

/// Where the memory is kept. Called once at startup; without it the memory
/// lives only for this run.
pub fn set_dir(dir: &Path) {
    let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
    c.path = Some(dir.join("upload-memory.json"));
    c.loaded = false;
}

fn load_if_needed(c: &mut Cache) {
    if c.loaded {
        return;
    }
    c.loaded = true;
    let Some(path) = &c.path else { return };
    let Ok(text) = std::fs::read_to_string(path) else { return };
    if let Ok(map) = serde_json::from_str::<HashMap<String, Entry>>(&text) {
        c.next_seq = map.values().map(|e| e.seq).max().unwrap_or(0) + 1;
        c.entries = map;
    }
}

fn save(c: &Cache) {
    let Some(path) = &c.path else { return };
    let Ok(text) = serde_json::to_string(&c.entries) else { return };
    // Write beside, then replace: a crash can't leave half a file.
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// The connection's ID, where it points and the path. A connection edited to use
/// another server or bucket must not inherit what the old one holds.
fn key(session: &Session, remote: &str) -> String {
    let p = session.profile();
    let place = serde_json::json!([
        p.protocol, p.host, p.port, p.username, p.bucket, p.endpoint, p.account,
        p.jump_host, p.jump_port, p.jump_profile,
    ]);
    let place = verify::hex(&verify::md5(place.to_string().as_bytes()));
    format!("{}\u{0}{place}\u{0}{remote}", p.id)
}

/// Size and version of a remote file, or `None` when it is missing or the
/// backend can't tell two versions of a file apart.
async fn remote_version(session: &Arc<Session>, remote: &str) -> Option<(u64, String)> {
    match &**session {
        Session::Ssh(ssh) => {
            let cell = ssh.ensure_sftp().await.ok()?;
            let meta = cell.lock().await.metadata(remote).await.ok()?;
            Some((meta.size?, format!("mtime:{}", meta.mtime?)))
        }
        Session::Ftp(ftp) => {
            let path = remote.to_string();
            ftp.with_stream(move |s| Ok((s.size(&path)? as u64, format!("mtime:{}", s.mdtm_secs(&path)?))))
                .await
                .ok()
        }
        Session::Object(obj) => {
            let key = object_store::path::Path::parse(remote.trim_start_matches('/')).ok()?;
            let meta = obj.store.head(&key).await.ok()?;
            let version = match meta.e_tag {
                Some(tag) => format!("etag:{tag}"),
                None => format!("mtime:{}", meta.last_modified.timestamp_micros()),
            };
            Some((meta.size as u64, version))
        }
        Session::Webdav(dav) => {
            use reqwest::header::{CONTENT_LENGTH, ETAG, LAST_MODIFIED};
            let url = dav.url_for(remote, false);
            let resp = dav.request(reqwest::Method::HEAD, url).send().await.ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let header = |name| resp.headers().get(name).and_then(|v| v.to_str().ok());
            let version = match (header(ETAG), header(LAST_MODIFIED)) {
                (Some(tag), _) => format!("etag:{tag}"),
                (None, Some(time)) => format!("mtime:{time}"),
                (None, None) => return None,
            };
            Some((header(CONTENT_LENGTH)?.parse().ok()?, version))
        }
        _ => None,
    }
}

/// True when `remote` already holds exactly the bytes of `local`.
pub async fn is_unchanged(session: &Arc<Session>, remote: &str, local: &Path) -> bool {
    let Ok(local_size) = tokio::fs::metadata(local).await.map(|m| m.len()) else {
        return false;
    };
    if let Session::Agent(agent) = &**session {
        return super::agent_stat(agent, remote).await == (local_size, true)
            && matches!(
                (verify::agent_hash(agent, remote).await, verify::local_agent_hash(local).await),
                (Ok(theirs), Ok(ours)) if theirs == ours
            );
    }
    // Ask about the size first: it rules out most files without reading them.
    let version = match remote_version(session, remote).await {
        Some((size, version)) if size == local_size => version,
        _ => return false,
    };
    if let Session::Ssh(ssh) = &**session {
        if let Some(theirs) = verify::remote_sha256(ssh, remote).await {
            return verify::local_sha256(local).await.is_ok_and(|ours| ours == theirs);
        }
    }
    let entry = {
        let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
        load_if_needed(&mut c);
        c.entries.get(&key(session, remote)).cloned()
    };
    match entry {
        Some(e) if e.size == local_size && e.version == version => {
            verify::local_sha256(local).await.is_ok_and(|ours| ours == e.sha256)
        }
        _ => false,
    }
}

/// A local file as it was before its upload, to notice a build rewriting it
/// while it is being sent.
#[derive(Debug, Clone, PartialEq)]
pub struct LocalState {
    size: u64,
    modified: std::time::SystemTime,
}

pub async fn local_state(path: &Path) -> Option<LocalState> {
    let meta = tokio::fs::metadata(path).await.ok()?;
    Some(LocalState { size: meta.len(), modified: meta.modified().ok()? })
}

/// Remember that `remote` now holds `local`, which looked like `before` when
/// its upload started. Best effort: not remembering only costs a re-upload.
pub async fn remember(
    session: &Arc<Session>,
    remote: &str,
    local: &Path,
    before: Option<LocalState>,
) {
    let Some(before) = before else { return };
    let Some((size, version)) = remote_version(session, remote).await else { return };
    let Ok(sha256) = verify::local_sha256(local).await else { return };
    // Hashed bytes are only the sent bytes if the file stayed the same.
    if size != before.size || local_state(local).await.as_ref() != Some(&before) {
        return;
    }
    let k = key(session, remote);
    let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
    load_if_needed(&mut c);
    let seq = c.next_seq;
    c.next_seq += 1;
    c.entries.insert(k, Entry { size, sha256, version, seq });
    if c.entries.len() > MAX_ENTRIES {
        let mut by_age: Vec<(u64, String)> =
            c.entries.iter().map(|(k, e)| (e.seq, k.clone())).collect();
        by_age.sort_unstable();
        let drop = c.entries.len() - MAX_ENTRIES * 9 / 10;
        for (_, k) in by_age.into_iter().take(drop) {
            c.entries.remove(&k);
        }
    }
    drop(c);
    schedule_save();
}

/// Drop what we remember about a deleted connection.
pub fn forget_connection(id: &str) {
    let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
    load_if_needed(&mut c);
    let before = c.entries.len();
    let prefix = format!("{id}\u{0}");
    c.entries.retain(|k, _| !k.starts_with(&prefix));
    if c.entries.len() != before {
        save(&c);
    }
}

/// Write the memory out shortly after the last change, not once per file:
/// a folder upload remembers hundreds of files in a burst.
fn schedule_save() {
    static SCHEDULED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if SCHEDULED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        SCHEDULED.store(false, std::sync::atomic::Ordering::SeqCst);
        let c = cache().lock().unwrap_or_else(|e| e.into_inner());
        save(&c);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_survives_a_restart_and_ignores_a_corrupt_file() {
        let dir = std::env::temp_dir().join(format!("faro-unchanged-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Cache { path: Some(dir.join("upload-memory.json")), ..Cache::default() };
        c.entries.insert(
            "p\u{0}/a.js".into(),
            Entry { size: 3, sha256: "ab".into(), version: "mtime:7".into(), seq: 4 },
        );
        save(&c);

        let mut fresh = Cache { path: c.path.clone(), ..Cache::default() };
        load_if_needed(&mut fresh);
        assert_eq!(fresh.entries, c.entries);
        assert_eq!(fresh.next_seq, 5);

        std::fs::write(dir.join("upload-memory.json"), "not json").unwrap();
        let mut broken = Cache { path: c.path.clone(), ..Cache::default() };
        load_if_needed(&mut broken);
        assert!(broken.entries.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_is_a_policy_the_frontend_can_send() {
        let p: crate::transfer::OverwritePolicy = serde_json::from_str("\"update\"").unwrap();
        assert_eq!(p, crate::transfer::OverwritePolicy::Update);
    }
}
