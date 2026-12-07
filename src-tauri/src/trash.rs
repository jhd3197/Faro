//! Local deletes go to the OS Recycle Bin / Trash, and come back for undo
//! (Plan 38 Phase 1).
//!
//! `trash_paths` moves each path on its own, so one locked file doesn't stop
//! the rest. After the batch it looks each item up in the trash and keeps the
//! `TrashItem` here under a random token; only the token reaches the frontend,
//! never an OS trash path. `restore_trashed` puts tokens back and never
//! overwrites: a taken original path is reported and the item stays in the
//! trash.
//!
//! macOS has no trash listing in the `trash` crate, so items trashed there get
//! no token (no Undo; Finder's "Put Back" still works).

use serde::Serialize;

use crate::error::{ErrorKind, FaroError};

/// One path's result from [`trash_paths`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashOutcome {
    pub path: String,
    pub ok: bool,
    /// Token for [`restore_trashed`]; `None` when the item can't be found in
    /// the trash again (macOS, or an ambiguous match).
    pub restore: Option<String>,
    pub error: Option<FaroError>,
}

/// One token's result from [`restore_trashed`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreOutcome {
    pub token: String,
    /// Where the item is back (its original path) when `ok`.
    pub path: Option<String>,
    pub ok: bool,
    pub error: Option<FaroError>,
}

fn unavailable(path: &str, e: impl std::fmt::Display) -> FaroError {
    FaroError::new(
        ErrorKind::Unsupported,
        format!("Couldn't move {path} to the trash: {e}"),
    )
}

/// Move `paths` to the trash, one at a time.
pub fn trash_paths_blocking(paths: &[String]) -> Vec<TrashOutcome> {
    let started = now_secs();
    let mut out: Vec<TrashOutcome> = paths
        .iter()
        .map(|p| {
            let path = std::path::Path::new(p);
            // A broken link has no metadata through the target; still trash it.
            if std::fs::symlink_metadata(path).is_err() {
                return TrashOutcome {
                    path: p.clone(),
                    ok: false,
                    restore: None,
                    error: Some(FaroError::new(ErrorKind::NotFound, format!("{p} does not exist"))),
                };
            }
            match trash::delete(path) {
                Ok(()) => TrashOutcome { path: p.clone(), ok: true, restore: None, error: None },
                Err(e) => TrashOutcome { path: p.clone(), ok: false, restore: None, error: Some(unavailable(p, e)) },
            }
        })
        .collect();
    platform::attach_tokens(&mut out, started);
    out
}

/// Put trashed items back where they came from.
pub fn restore_blocking(tokens: &[String]) -> Vec<RestoreOutcome> {
    platform::restore(tokens)
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(any(windows, all(unix, not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android"))))]
mod platform {
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::{Mutex, OnceLock};

    use trash::TrashItem;

    use super::{RestoreOutcome, TrashOutcome};
    use crate::error::{ErrorKind, FaroError};

    fn refs() -> &'static Mutex<HashMap<String, TrashItem>> {
        static REFS: OnceLock<Mutex<HashMap<String, TrashItem>>> = OnceLock::new();
        REFS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    /// Compare paths the way the OS does: Windows ignores case and accepts
    /// either separator.
    pub(super) fn path_key(p: &Path) -> String {
        let s = p.to_string_lossy();
        if cfg!(windows) {
            s.replace('/', "\\").trim_end_matches('\\').to_lowercase()
        } else {
            s.trim_end_matches('/').to_string()
        }
    }

    /// The item trashed by this call: same original path, deleted no earlier
    /// than the call started (a second of slack for clock rounding), newest
    /// first. Two candidates with the same newest time are ambiguous: no token
    /// rather than a possibly wrong restore.
    pub(super) fn pick<'a>(candidates: impl Iterator<Item = &'a TrashItem>, started: i64) -> Option<&'a TrashItem> {
        let mut best: Option<&TrashItem> = None;
        let mut tie = false;
        for it in candidates.filter(|it| it.time_deleted >= started - 1) {
            match best {
                None => best = Some(it),
                Some(b) if it.time_deleted > b.time_deleted => {
                    best = Some(it);
                    tie = false;
                }
                Some(b) if it.time_deleted == b.time_deleted => tie = true,
                _ => {}
            }
        }
        if tie { None } else { best }
    }

    pub(super) fn attach_tokens(out: &mut [TrashOutcome], started: i64) {
        if !out.iter().any(|o| o.ok) {
            return;
        }
        let Ok(items) = trash::os_limited::list() else { return };
        let mut by_path: HashMap<String, Vec<&TrashItem>> = HashMap::new();
        for it in &items {
            by_path.entry(path_key(&it.original_path())).or_default().push(it);
        }
        let mut map = refs().lock().unwrap_or_else(|e| e.into_inner());
        for o in out.iter_mut().filter(|o| o.ok) {
            let Some(cands) = by_path.get(&path_key(Path::new(&o.path))) else { continue };
            if let Some(item) = pick(cands.iter().copied(), started) {
                let token = uuid::Uuid::new_v4().to_string();
                map.insert(token.clone(), item.clone());
                o.restore = Some(token);
            }
        }
    }

    pub(super) fn restore(tokens: &[String]) -> Vec<RestoreOutcome> {
        tokens
            .iter()
            .map(|t| {
                let item = refs().lock().unwrap_or_else(|e| e.into_inner()).get(t).cloned();
                let Some(item) = item else {
                    return RestoreOutcome {
                        token: t.clone(),
                        path: None,
                        ok: false,
                        error: Some(FaroError::new(ErrorKind::NotFound, "That item is no longer tracked in the trash")),
                    };
                };
                let path = item.original_path().to_string_lossy().into_owned();
                // The crate refuses on a taken path (RestoreCollision); check
                // first anyway so the message names the file.
                if std::fs::symlink_metadata(item.original_path()).is_ok() {
                    return RestoreOutcome {
                        token: t.clone(),
                        path: Some(path.clone()),
                        ok: false,
                        error: Some(FaroError::new(
                            ErrorKind::Conflict,
                            format!("{path} already exists, so it stays in the trash"),
                        )),
                    };
                }
                match trash::os_limited::restore_all([item]) {
                    Ok(()) => {
                        refs().lock().unwrap_or_else(|e| e.into_inner()).remove(t);
                        RestoreOutcome { token: t.clone(), path: Some(path), ok: true, error: None }
                    }
                    Err(trash::Error::RestoreCollision { path: p, .. }) => RestoreOutcome {
                        token: t.clone(),
                        path: Some(path),
                        ok: false,
                        error: Some(FaroError::new(
                            ErrorKind::Conflict,
                            format!("{} already exists, so it stays in the trash", p.display()),
                        )),
                    },
                    Err(e) => RestoreOutcome {
                        token: t.clone(),
                        path: Some(path.clone()),
                        ok: false,
                        error: Some(FaroError::other(format!("Couldn't restore {path}: {e}"))),
                    },
                }
            })
            .collect()
    }
}

#[cfg(not(any(windows, all(unix, not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))))]
mod platform {
    use super::{RestoreOutcome, TrashOutcome};
    use crate::error::{ErrorKind, FaroError};

    pub(super) fn attach_tokens(_out: &mut [TrashOutcome], _started: i64) {}

    pub(super) fn restore(tokens: &[String]) -> Vec<RestoreOutcome> {
        tokens
            .iter()
            .map(|t| RestoreOutcome {
                token: t.clone(),
                path: None,
                ok: false,
                error: Some(FaroError::new(ErrorKind::Unsupported, "Restore from the trash isn't available here. Use Put Back in Finder.")),
            })
            .collect()
    }
}

#[cfg(all(test, any(windows, all(unix, not(target_os = "macos")))))]
mod tests {
    use super::*;

    fn item(name: &str, t: i64) -> trash::TrashItem {
        trash::TrashItem {
            id: format!("id-{name}-{t}").into(),
            name: name.into(),
            original_parent: std::env::temp_dir(),
            time_deleted: t,
        }
    }

    #[test]
    fn pick_takes_newest_since_start() {
        let a = item("a", 90);
        let b = item("a", 100);
        let c = item("a", 101);
        let got = platform::pick([&a, &b, &c].into_iter(), 100).unwrap();
        assert_eq!(got.time_deleted, 101);
        // Everything older than the call: nothing.
        assert!(platform::pick([&a].into_iter(), 100).is_none());
    }

    #[test]
    fn pick_refuses_a_tie() {
        let a = item("a", 100);
        let b = item("a", 100);
        assert!(platform::pick([&a, &b].into_iter(), 100).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn path_key_ignores_case_and_separators() {
        use std::path::Path;
        assert_eq!(
            platform::path_key(Path::new("C:/Users/A/File.TXT")),
            platform::path_key(Path::new("c:\\users\\a\\file.txt"))
        );
    }

    /// Trashing a link takes only the link: the folder it points to and its
    /// files stay. Touches the user's trash, so on request only.
    #[test]
    fn trashing_a_link_keeps_the_target() {
        if std::env::var("FARO_TRASH_TEST").is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("faro-trash-link-{}", uuid::Uuid::new_v4()));
        let target = dir.join("target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("keep.txt"), b"keep").unwrap();
        let link = dir.join("link");
        #[cfg(windows)]
        {
            let ok = std::process::Command::new("cmd")
                .args(["/c", "mklink", "/J"])
                .arg(&link)
                .arg(&target)
                .output()
                .unwrap()
                .status
                .success();
            assert!(ok, "mklink /J failed");
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let out = trash_paths_blocking(&[link.to_string_lossy().into_owned()]);
        assert!(out[0].ok, "{out:?}");
        assert!(std::fs::symlink_metadata(&link).is_err(), "the link is gone");
        assert_eq!(std::fs::read(target.join("keep.txt")).unwrap(), b"keep", "the target is untouched");
        if let Some(t) = &out[0].restore {
            let r = restore_blocking(std::slice::from_ref(t));
            assert!(r[0].ok, "{r:?}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Real Recycle Bin / Trash round trip. Touches the user's trash, so it
    /// only runs on request: `FARO_TRASH_TEST=1 cargo test -p faro trash::`.
    #[test]
    fn trash_and_restore_round_trip() {
        if std::env::var("FARO_TRASH_TEST").is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("faro-trash-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("a.txt"), b"hello").unwrap();
        let file = dir.join("b.txt");
        std::fs::write(&file, b"world").unwrap();
        let paths = vec![dir.join("sub").to_string_lossy().into_owned(), file.to_string_lossy().into_owned()];

        let out = trash_paths_blocking(&paths);
        assert!(out.iter().all(|o| o.ok), "{out:?}");
        assert!(!file.exists() && !dir.join("sub").exists());
        let tokens: Vec<String> = out.iter().map(|o| o.restore.clone().expect("token")).collect();

        // A taken path is refused and the item stays in the trash.
        std::fs::write(&file, b"new").unwrap();
        let r = restore_blocking(&tokens[1..]);
        assert!(!r[0].ok);
        assert_eq!(std::fs::read(&file).unwrap(), b"new");
        std::fs::remove_file(&file).unwrap();

        let r = restore_blocking(&tokens);
        assert!(r.iter().all(|o| o.ok), "{r:?}");
        assert_eq!(std::fs::read(dir.join("sub").join("a.txt")).unwrap(), b"hello");
        assert_eq!(std::fs::read(&file).unwrap(), b"world");
        std::fs::remove_dir_all(&dir).ok();
    }
}
