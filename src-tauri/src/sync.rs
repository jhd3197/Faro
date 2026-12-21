pub mod recovery;
pub mod journal;
pub mod twoway;

use crate::remotefs::{FileKind, RemoteFs};
use anyhow::Result;
use serde::{Deserialize, Serialize};

/// Direction of one transfer plan. Two-way sync executes plans in both directions.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncDirection {
    LocalToRemote,
    RemoteToLocal,
}

/// How aggressive the sync is. Additive only copies missing/newer files;
/// Mirror also deletes files on the destination that don't exist on the
/// source. We default to Additive in the UI since Mirror is destructive.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncStrategy {
    Additive,
    Mirror,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncReason {
    Missing,     // not present on destination
    Newer,       // source mtime > destination mtime
    SizeChanged, // same name but bytes differ
    Edited,      // same size, but the sync_state index says the source changed
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFile {
    pub relative: String,
    pub source_path: String,
    pub destination_path: String,
    pub size: u64,
    pub reason: SyncReason,
    /// Destination observed at preview time. Missing means a new file.
    #[serde(default)]
    pub destination_state: Option<recovery::FileState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDelete {
    pub relative: String,
    pub path: String,
    pub kind: FileKind,
    pub size: u64,
    #[serde(default)]
    pub destination_state: Option<recovery::FileState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPlan {
    pub direction: SyncDirection,
    pub strategy: SyncStrategy,
    pub local_root: String,
    pub remote_root: String,
    pub copies: Vec<SyncFile>,
    #[serde(default)]
    pub directories: Vec<String>,
    pub deletes: Vec<SyncDelete>,
    pub total_bytes: u64,
}

/// Where a stopped replacement can be planned again. A saved pair's worker
/// owns its exact configuration, including excludes and two-way behavior.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SyncOrigin {
    Manual {
        local_path: String,
        remote_path: String,
        direction: SyncDirection,
        strategy: SyncStrategy,
    },
    Pair { pair_id: String, worker_id: uuid::Uuid },
}

impl SyncOrigin {
    pub fn manual(plan: &SyncPlan) -> Self {
        Self::Manual {
            local_path: plan.local_root.clone(),
            remote_path: plan.remote_root.clone(),
            direction: plan.direction,
            strategy: plan.strategy,
        }
    }
}

pub(crate) fn join(base: &str, rel: &str) -> String {
    let absolute = base.starts_with('/');
    let base = base.trim_end_matches('/').trim_end_matches('\\');
    if base.is_empty() {
        return if absolute { format!("/{rel}") } else { rel.to_string() };
    }
    // For local Windows paths, mirror the backslash separator. Everywhere
    // else POSIX `/` is fine.
    if base.len() >= 2 && base.as_bytes()[1] == b':' {
        format!("{base}\\{}", rel.replace('/', "\\"))
    } else {
        format!("{base}/{rel}")
    }
}

/// Stateless one-shot diff (size + mtime), used by the manual Sync dialog and
/// `faro-cli`. No persistent memory — a same-size in-place edit whose mtime the
/// destination doesn't reflect can be missed. Folder-sync uses [`plan_indexed`]
/// to close that gap.
pub async fn plan(
    local_fs: &dyn RemoteFs,
    remote_fs: &dyn RemoteFs,
    local_root: &str,
    remote_root: &str,
    direction: SyncDirection,
    strategy: SyncStrategy,
) -> Result<SyncPlan> {
    let (plan, _source_tree) = plan_indexed(
        local_fs,
        remote_fs,
        local_root,
        remote_root,
        direction,
        strategy,
        None,
        crate::remotefs::ChangeSignal::MtimeSize,
    )
    .await?;
    Ok(plan)
}

/// Diff with an optional `sync_state` index (the folder-sync path). When a file
/// looks up-to-date by the live size/mtime comparison, the index is consulted:
/// if the *current* source signal differs from what was recorded at last sync,
/// the file is re-copied as [`SyncReason::Edited`] — this catches same-size edits
/// the stateless diff misses. Returns the plan plus the walked **source** tree so
/// the caller can snapshot it back into the index without a second walk.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn plan_indexed(
    local_fs: &dyn RemoteFs,
    remote_fs: &dyn RemoteFs,
    local_root: &str,
    remote_root: &str,
    direction: SyncDirection,
    strategy: SyncStrategy,
    index: Option<&std::collections::HashMap<String, crate::db::SyncStateRow>>,
    source_signal: crate::remotefs::ChangeSignal,
) -> Result<(SyncPlan, crate::scan::ScanTree)> {
    recovery::validate_root(local_root)?;
    recovery::validate_root(remote_root)?;
    let (local_tree, remote_tree) = match direction {
        SyncDirection::LocalToRemote => (
            crate::scan::sync_tree(local_fs, local_root, false).await?,
            crate::scan::sync_tree(remote_fs, remote_root, true).await?,
        ),
        SyncDirection::RemoteToLocal => (
            crate::scan::sync_tree(local_fs, local_root, true).await?,
            crate::scan::sync_tree(remote_fs, remote_root, false).await?,
        ),
    };

    // Borrow both trees only for the diff, then move the source tree out to hand
    // back to the caller (moving while `source`/`dest` still borrow would fail).
    let (copies, deletes, directories, total_bytes) = {
        let (source, dest, dest_root) = match direction {
            SyncDirection::LocalToRemote => (&local_tree, &remote_tree, remote_root),
            SyncDirection::RemoteToLocal => (&remote_tree, &local_tree, local_root),
        };

        // An empty source under Mirror means "delete everything" — almost always a
        // failed build or a wrong path, never what anyone meant. Refuse for every
        // caller (CLI, sync dialog, agent, folder sync).
        if matches!(strategy, SyncStrategy::Mirror)
            && source.files.is_empty()
            && !dest.files.is_empty()
        {
            anyhow::bail!(
                "the source folder has no files, so mirroring would delete all {} files at the destination; refusing",
                dest.files.len()
            );
        }

        let mut copies: Vec<SyncFile> = Vec::new();
        let mut total_bytes: u64 = 0;
        for (rel, src) in &source.files {
            let synced_unchanged = || {
                index
                    .and_then(|ix| ix.get(rel))
                    .is_some_and(|row| !source_changed(source_signal, src, row))
            };
            let reason = match dest.files.get(rel) {
                None => Some(SyncReason::Missing),
                Some(d) if src.size != d.size => Some(SyncReason::SizeChanged),
                // Copied at this size and untouched since: a destination clock
                // behind ours must not make it look "newer" on every pass.
                Some(_) if synced_unchanged() => None,
                Some(d) if src.modified > d.modified && src.modified > 0 && d.modified > 0 => {
                    Some(SyncReason::Newer)
                }
                // Live diff says up-to-date. Ask the index whether the source has
                // changed since we last synced this file (same-size edit).
                Some(_) => index
                    .and_then(|ix| ix.get(rel))
                    .filter(|row| source_changed(source_signal, src, row))
                    .map(|_| SyncReason::Edited),
            };
            if let Some(reason) = reason {
                total_bytes = total_bytes.saturating_add(src.size);
                copies.push(SyncFile {
                    relative: rel.clone(),
                    source_path: src.absolute.clone(),
                    destination_path: join(dest_root, rel),
                    size: src.size,
                    reason,
                    destination_state: dest.files.get(rel).map(recovery::FileState::from),
                });
            }
        }

        let mut deletes: Vec<SyncDelete> = Vec::new();
        if matches!(strategy, SyncStrategy::Mirror) {
            // Skip deletes that differ from a source path only by case: on a
            // case-insensitive side (Windows, IIS FTP) that's the same file the
            // copy just wrote, so deleting it would remove the renamed file.
            let source_folded: std::collections::HashSet<String> =
                source.files.keys().map(|k| k.to_lowercase()).collect();
            for (rel, d) in &dest.files {
                if !source.files.contains_key(rel) && !source_folded.contains(&rel.to_lowercase()) {
                    deletes.push(SyncDelete {
                        relative: rel.clone(),
                        path: d.absolute.clone(),
                        kind: FileKind::File,
                        size: d.size,
                        destination_state: Some(recovery::FileState::from(d)),
                    });
                }
            }
        }
        // A real filesystem cannot hold both file "a" and directory "a/".
        // Refuse before copying or deleting when an object tree has a collision.
        if source.directories.iter().any(|d| source.files.contains_key(d)) {
            anyhow::bail!("source contains a file and directory with the same name");
        }
        let directories = source.directories.difference(&dest.directories)
            .map(|rel| if rel.is_empty() { dest_root.to_string() } else { join(dest_root, rel) }).collect();
        (copies, deletes, directories, total_bytes)
    };

    let source_tree = match direction {
        SyncDirection::LocalToRemote => local_tree,
        SyncDirection::RemoteToLocal => remote_tree,
    };

    Ok((
        SyncPlan {
            direction,
            strategy,
            local_root: local_root.to_string(),
            remote_root: remote_root.to_string(),
            copies,
            directories,
            deletes,
            total_bytes,
        },
        source_tree,
    ))
}

/// True when the current source entry differs from what the index recorded at
/// last sync. For ETag backends this compares the opaque token (falling back to
/// size+mtime when either side lacks one); otherwise it's size+mtime.
fn source_changed(
    signal: crate::remotefs::ChangeSignal,
    cur: &crate::scan::ScanEntry,
    row: &crate::db::SyncStateRow,
) -> bool {
    use crate::remotefs::ChangeSignal;
    match signal {
        ChangeSignal::Etag => match (&cur.etag, &row.remote_signal) {
            (Some(a), Some(b)) => a != b,
            // Missing a token on either side → fall back to size+mtime.
            _ => cur.size != row.size || cur.modified != row.mtime,
        },
        ChangeSignal::MtimeSize | ChangeSignal::Hash => {
            cur.size != row.size || cur.modified != row.mtime
        }
    }
}

#[cfg(test)]
mod index_tests {
    use super::*;
    use crate::db::Db;
    use crate::remotefs::{local::LocalFs, ChangeSignal};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{Duration, UNIX_EPOCH};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    fn scratch(tag: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut d = std::env::temp_dir();
        d.push(format!("faro_idx_test_{}_{tag}_{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// Pin a file's mtime so the diff is deterministic (no sleeps). Requires
    /// write access to the handle, which is why we reopen it writable.
    fn set_mtime(p: &Path, secs: u64) {
        let f = std::fs::OpenOptions::new().write(true).open(p).unwrap();
        f.set_modified(UNIX_EPOCH + Duration::from_secs(secs)).unwrap();
    }

    async fn plan_stateless(src: &Path, dst: &Path) -> SyncPlan {
        let fs = LocalFs;
        plan(
            &fs,
            &fs,
            src.to_str().unwrap(),
            dst.to_str().unwrap(),
            SyncDirection::LocalToRemote,
            SyncStrategy::Additive,
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn missing_source_never_becomes_a_mirror_delete_plan() {
        let dst = scratch("missing-source");
        std::fs::write(dst.join("keep.txt"), b"keep").unwrap();
        let absent = dst.join("not-present");
        let result = plan(&LocalFs, &LocalFs, absent.to_str().unwrap(), dst.to_str().unwrap(),
            SyncDirection::LocalToRemote, SyncStrategy::Mirror).await;
        assert!(result.is_err());
        assert_eq!(std::fs::read(dst.join("keep.txt")).unwrap(), b"keep");
        std::fs::remove_dir_all(dst).unwrap();
    }

    #[tokio::test]
    async fn missing_destination_and_empty_directories_are_planned() {
        let src = scratch("empty-directories");
        std::fs::create_dir_all(src.join("empty/nested")).unwrap();
        let dst = src.with_extension("destination");
        let planned = plan_stateless(&src, &dst).await;
        assert_eq!(planned.directories.len(), 3, "root plus both empty folders");
        assert!(planned.copies.is_empty());
        assert!(!dst.exists(), "planning must not create the destination");
        std::fs::remove_dir_all(src).unwrap();
    }

    async fn plan_with(
        src: &Path,
        dst: &Path,
        index: &std::collections::HashMap<String, crate::db::SyncStateRow>,
    ) -> (SyncPlan, crate::scan::ScanTree) {
        let fs = LocalFs;
        plan_indexed(
            &fs,
            &fs,
            src.to_str().unwrap(),
            dst.to_str().unwrap(),
            SyncDirection::LocalToRemote,
            SyncStrategy::Additive,
            Some(index),
            ChangeSignal::MtimeSize,
        )
        .await
        .unwrap()
    }

    // The payoff, exercised end-to-end against a real SQLite Db and real files:
    // a same-size in-place edit that the stateless size+mtime diff misses (because
    // the destination's mtime is newer than the source's — the object-store
    // upload-time quirk), that the sync_state index catches, and that a seeded
    // index then declines to re-upload on the next pass (resume).
    #[test]
    fn index_catches_same_size_edit_and_resume_is_a_noop() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(async {
            let src = scratch("src");
            let dst = scratch("dst");
            let base = 1_000_000u64;

            // Both sides hold the same 5-byte file; the destination's mtime is
            // *newer* than the source's, so "src newer than dst" never fires.
            std::fs::write(src.join("a.txt"), "hello").unwrap();
            std::fs::write(dst.join("a.txt"), "hello").unwrap();
            set_mtime(&dst.join("a.txt"), base + 100);
            set_mtime(&src.join("a.txt"), base); // original source state

            let db = Db::open_in_memory().unwrap();
            db.upsert_sync_state("pair1", "a.txt", 5, base as i64, None, 0)
                .unwrap();

            // Edit in place: same byte count, mtime bumped but still < dest's.
            std::fs::write(src.join("a.txt"), "world").unwrap();
            set_mtime(&src.join("a.txt"), base + 1);

            // 1) Stateless diff misses it — proves the gap the index closes.
            let stateless = plan_stateless(&src, &dst).await;
            assert!(
                stateless.copies.is_empty(),
                "stateless size+mtime diff should miss a same-size edit under a newer dest mtime"
            );

            // 2) Index-aware diff catches it as an Edited copy.
            let index = db.load_sync_state("pair1").unwrap();
            let (indexed, source_tree) = plan_with(&src, &dst, &index).await;
            assert_eq!(indexed.copies.len(), 1, "index should flag the edit");
            assert_eq!(indexed.copies[0].relative, "a.txt");
            assert!(matches!(indexed.copies[0].reason, SyncReason::Edited));

            // 3) Snapshot the source back into the DB (what a real reconcile does)
            //    and re-plan: the index now matches reality → no re-upload (resume).
            for (rel, e) in &source_tree.files {
                db.upsert_sync_state("pair1", rel, e.size, e.modified, e.etag.as_deref(), 1)
                    .unwrap();
            }
            let index2 = db.load_sync_state("pair1").unwrap();
            let (resumed, _) = plan_with(&src, &dst, &index2).await;
            assert!(
                resumed.copies.is_empty(),
                "a seeded, up-to-date index must not re-upload unchanged files"
            );

            let _ = std::fs::remove_dir_all(&src);
            let _ = std::fs::remove_dir_all(&dst);
        });
    }

    // ETag backends compare the opaque token, not mtime: same size, same mtime,
    // different ETag ⇒ changed.
    #[test]
    fn etag_signal_detects_token_change() {
        let cur = crate::scan::ScanEntry {
            absolute: "/x".into(),
            size: 10,
            modified: 42,
            etag: Some("etag-B".into()),
        };
        let row = crate::db::SyncStateRow {
            size: 10,
            mtime: 42,
            remote_signal: Some("etag-A".into()),
            last_synced_ms: 0,
        };
        assert!(source_changed(ChangeSignal::Etag, &cur, &row));

        // Same token ⇒ unchanged, even if mtime drifted.
        let row_same = crate::db::SyncStateRow {
            remote_signal: Some("etag-B".into()),
            mtime: 999,
            ..row
        };
        assert!(!source_changed(ChangeSignal::Etag, &cur, &row_same));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remotefs::{local::LocalFs, ChangeSignal};

    #[test]
    fn manual_replan_keeps_the_requested_roots_direction_and_strategy() {
        let plan = SyncPlan {
            direction: SyncDirection::RemoteToLocal, strategy: SyncStrategy::Additive,
            local_root: "C:/site/blog".into(), remote_root: "/www/blog".into(),
            copies: vec![], directories: vec![], deletes: vec![], total_bytes: 0,
        };
        assert_eq!(serde_json::to_value(SyncOrigin::manual(&plan)).unwrap(),
            serde_json::json!({
                "kind": "manual", "localPath": "C:/site/blog", "remotePath": "/www/blog",
                "direction": "remoteToLocal", "strategy": "additive"
            }));
    }

    #[test]
    fn synced_file_is_not_newer_just_because_the_far_clock_is_behind() {
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        rt.block_on(async {
            let base = std::env::temp_dir().join(format!("faro-sync-skew-{}", uuid::Uuid::new_v4()));
            let (src, dst) = (base.join("src"), base.join("dst"));
            std::fs::create_dir_all(&src).unwrap();
            std::fs::create_dir_all(&dst).unwrap();
            std::fs::write(src.join("a.txt"), b"same").unwrap();
            std::fs::write(dst.join("a.txt"), b"same").unwrap();
            let behind = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
            std::fs::File::options().write(true).open(dst.join("a.txt")).unwrap().set_modified(behind).unwrap();

            let fs = LocalFs;
            let (s, d) = (src.to_str().unwrap(), dst.to_str().unwrap());
            let run = |index| {
                let fs = &fs;
                async move {
                    plan_indexed(fs, fs, s, d, SyncDirection::LocalToRemote, SyncStrategy::Additive, index, ChangeSignal::MtimeSize)
                        .await
                        .unwrap()
                }
            };
            let (plan, tree) = run(None).await;
            assert_eq!(plan.copies.len(), 1, "no index: newer mtime copies");

            let e = &tree.files["a.txt"];
            let mut ix = std::collections::HashMap::new();
            ix.insert(
                "a.txt".to_string(),
                crate::db::SyncStateRow { size: e.size, mtime: e.modified, remote_signal: None, last_synced_ms: 0 },
            );
            let (plan, _) = run(Some(&ix)).await;
            assert!(plan.copies.is_empty(), "synced and unchanged: no re-copy");
            let _ = std::fs::remove_dir_all(&base);
        });
    }
}
