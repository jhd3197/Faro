//! "Update" overwrite policy: skip an upload whose content is already on the
//! server, so re-pushing a whole `dist/` only sends what really changed.
//!
//! How "already there" is decided, strongest evidence first:
//! - The remote size must equal the local size, or the file changed.
//! - SFTP: the server's own `sha256sum` against the local SHA-256.
//! - Everything else (FTP, object stores, WebDAV, …) has no server-side hash.
//!   For those we remember what *we* last uploaded to that path (size, SHA-256
//!   and, on FTP, the modified time the server reported afterwards). The file
//!   is unchanged when the server still shows that size and time and the local
//!   file still has that SHA-256. A path we never uploaded is always sent.
//!
//! Any doubt (a failed stat, an unreadable cache, a changed remote time) means
//! "changed": the cost of a wrong answer is one redundant upload, never a
//! stale file left on the server.

use super::verify;
use crate::session::Session;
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
    /// The server's modified time (unix seconds) right after our upload, when
    /// the backend can tell us one.
    remote_mtime: Option<i64>,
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

fn key(session: &Session, remote: &str) -> String {
    format!("{}\u{0}{}", session.profile().id, remote)
}

async fn remote_mtime(session: &Arc<Session>, remote: &str) -> Option<i64> {
    match &**session {
        Session::Ftp(ftp) => {
            let path = remote.to_string();
            ftp.with_stream(move |s| s.mdtm_secs(&path)).await.ok()
        }
        _ => None,
    }
}

/// True when `remote` already holds exactly the bytes of `local`.
pub async fn is_unchanged(
    session: &Arc<Session>,
    remote: &str,
    local: &Path,
    local_size: u64,
) -> bool {
    // Missing, unreadable or different size: send it.
    match super::remote_size(session, remote).await {
        Ok(size) if size == local_size => {}
        _ => return false,
    }
    let Ok(local_hash) = verify::local_sha256(local).await else {
        return false;
    };
    if let Session::Ssh(ssh) = &**session {
        if let Some(remote_hash) = verify::remote_sha256(ssh, remote).await {
            return remote_hash == local_hash;
        }
    }
    let entry = {
        let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
        load_if_needed(&mut c);
        c.entries.get(&key(session, remote)).cloned()
    };
    let Some(entry) = entry else { return false };
    if entry.size != local_size || entry.sha256 != local_hash {
        return false;
    }
    // If the server reported a time after our upload and now says another, someone
    // else wrote the file since.
    match (entry.remote_mtime, remote_mtime(session, remote).await) {
        (Some(then), Some(now)) => then == now,
        (Some(_), None) => false,
        (None, _) => true,
    }
}

/// Remember that `remote` now holds `local`. Best effort: failing to
/// remember only costs a re-upload next time.
pub async fn remember(session: &Arc<Session>, remote: &str, local: &Path, size: u64) {
    let Ok(sha256) = verify::local_sha256(local).await else { return };
    let remote_mtime = remote_mtime(session, remote).await;
    let k = key(session, remote);
    let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
    load_if_needed(&mut c);
    let seq = c.next_seq;
    c.next_seq += 1;
    c.entries.insert(k, Entry { size, sha256, remote_mtime, seq });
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
        let mut c = Cache::default();
        c.path = Some(dir.join("upload-memory.json"));
        c.entries.insert(
            "p\u{0}/a.js".into(),
            Entry { size: 3, sha256: "ab".into(), remote_mtime: Some(7), seq: 4 },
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
