use super::{Capabilities, ChangeSignal, DirEntry, FileKind, RemoteFs};
use crate::session::SshSession;
use anyhow::{Context, Result};
use async_trait::async_trait;
use russh_sftp::protocol::FileAttributes;
use std::sync::Arc;

pub struct SftpFs {
    session: Arc<SshSession>,
}

impl SftpFs {
    pub fn new(session: Arc<SshSession>) -> Self {
        Self { session }
    }
}

#[async_trait]
impl RemoteFs for SftpFs {
    async fn list_dir(&self, path: &str) -> Result<Vec<DirEntry>> {
        // Routed through with_sftp so a directory listing transparently
        // reconnects + reopens the subsystem after a long idle (read-only, so
        // re-running it on a reconnect is always safe).
        self.session
            .with_sftp(|sftp_cell| async move {
                let sftp = sftp_cell.lock().await;

                let entries = sftp
                    .read_dir(path)
                    .await
                    .with_context(|| format!("sftp read_dir {path}"))?;

                let base = if path == "/" {
                    String::new()
                } else {
                    path.trim_end_matches('/').to_string()
                };

                let mut out = Vec::new();
                for entry in entries {
                    let name = entry.file_name();
                    if name == "." || name == ".." {
                        continue;
                    }
                    let attrs = entry.metadata();
                    let kind = if attrs.is_dir() {
                        FileKind::Directory
                    } else if attrs.is_symlink() {
                        FileKind::Symlink
                    } else if attrs.is_regular() {
                        FileKind::File
                    } else {
                        FileKind::Other
                    };
                    let full_path = format!("{base}/{name}");
                    // A link to a folder opens like one (stat follows it). A
                    // broken link stays a plain link.
                    let link_dir = kind == FileKind::Symlink
                        && sftp.metadata(&full_path).await.is_ok_and(|m| m.is_dir());
                    out.push(DirEntry {
                        link_dir,
                        name,
                        path: full_path,
                        kind,
                        size: attrs.size.unwrap_or(0),
                        modified: attrs.mtime.map(|t| t as i64),
                        mode: attrs.permissions,
                        etag: None,
                    });
                }
                Ok(out)
            })
            .await
    }

    async fn rename(&self, from: &str, to: &str) -> Result<()> {
        let sftp_cell = self.session.ensure_sftp().await?;
        let sftp = sftp_cell.lock().await;
        sftp.rename(from, to)
            .await
            .with_context(|| format!("sftp rename {from} -> {to}"))?;
        Ok(())
    }

    async fn delete(&self, path: &str, recursive: bool) -> Result<()> {
        let sftp_cell = self.session.ensure_sftp().await?;
        let sftp = sftp_cell.lock().await;

        // Delete the selected link itself, never its target directory.
        let meta = sftp
            .symlink_metadata(path)
            .await
            .with_context(|| format!("stat {path}"))?;

        if meta.is_dir() {
            if recursive {
                // Bottom-up walk so we delete leaves first.
                let mut stack: Vec<String> = vec![path.to_string()];
                let mut to_delete: Vec<(String, bool)> = Vec::new(); // (path, is_dir)
                while let Some(d) = stack.pop() {
                    let entries = sftp.read_dir(&d).await?;
                    for e in entries {
                        let n = e.file_name();
                        if n == "." || n == ".." {
                            continue;
                        }
                        let child = format!("{}/{}", d.trim_end_matches('/'), n);
                        let attrs = e.metadata();
                        if attrs.is_dir() {
                            stack.push(child.clone());
                            to_delete.push((child, true));
                        } else {
                            to_delete.push((child, false));
                        }
                    }
                }
                // Files first, then directories (in reverse for deepest-first).
                for (p, is_dir) in to_delete.iter().rev() {
                    if *is_dir {
                        sftp.remove_dir(p).await?;
                    } else {
                        sftp.remove_file(p).await?;
                    }
                }
                sftp.remove_dir(path).await?;
            } else {
                sftp.remove_dir(path).await?;
            }
        } else {
            sftp.remove_file(path).await?;
        }
        Ok(())
    }

    async fn create_dir(&self, path: &str) -> Result<()> {
        let sftp_cell = self.session.ensure_sftp().await?;
        let sftp = sftp_cell.lock().await;
        sftp.create_dir(path)
            .await
            .with_context(|| format!("sftp mkdir {path}"))?;
        Ok(())
    }

    async fn chmod(&self, path: &str, mode: u32) -> Result<()> {
        let sftp_cell = self.session.ensure_sftp().await?;
        let sftp = sftp_cell.lock().await;
        // `empty()`, not `default()`: the library's default carries size 0,
        // owner 0 and epoch times, which a server applies along with the mode
        // (emptying the file) before failing on the owner change.
        let attrs = FileAttributes { permissions: Some(mode), ..FileAttributes::empty() };
        sftp.set_metadata(path, attrs)
            .await
            .with_context(|| format!("sftp chmod {path}"))?;
        Ok(())
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            can_chmod: true,
            can_symlink: true,
            can_rename: true,
            has_directories: true,
            has_shell: true,
            has_commands: false,
            read_only: false,
            change_signal: ChangeSignal::MtimeSize,
        }
    }

    async fn canonicalize(&self, path: &str) -> Result<String> {
        self.session
            .with_sftp(|sftp_cell| async move {
                let sftp = sftp_cell.lock().await;
                sftp.canonicalize(path)
                    .await
                    .with_context(|| format!("sftp realpath {path}"))
            })
            .await
    }
}

#[cfg(all(test, unix))]
#[path = "sftp_links.rs"]
mod sftp_links;

/// Against a real SSH host: `FARO_LIVE_SFTP=host:port:user:pass cargo test -p
/// faro --lib remotefs::sftp::live_tests -- --ignored --nocapture`.
#[cfg(test)]
mod live_tests {
    use super::*;
    use crate::session::Session;

    /// Changing permissions must change the mode and nothing else. A
    /// "set attributes" request that also carries a size, owner or times
    /// empties the file and resets its date.
    #[tokio::test]
    #[ignore]
    async fn chmod_changes_the_mode_and_nothing_else() {
        let session = crate::transfer::live_tests::sftp_session()
            .await
            .expect("FARO_LIVE_SFTP");
        let Session::Ssh(ssh) = &*session else {
            unreachable!()
        };
        let path = format!("/tmp/faro-chmod-test-{:08x}", rand::random::<u32>());
        let made = ssh
            .exec(&format!(
                "printf 'keep these bytes' > {path} && chmod 644 {path} && touch -d '2024-05-06 07:08:09' {path}"
            ))
            .await
            .unwrap();
        assert_eq!(made.exit_code, Some(0), "{}", made.stderr);

        let result = SftpFs::new(ssh.clone()).chmod(&path, 0o600).await;

        let after = ssh
            .exec(&format!("stat -c '%a %s %Y' {path}; cat {path}; rm -f {path}"))
            .await
            .unwrap();
        let mut lines = after.stdout.lines();
        let stat = lines.next().unwrap_or_default().to_string();
        let body = lines.next().unwrap_or_default().to_string();
        assert!(result.is_ok(), "chmod failed: {result:?} (file is now: {stat:?})");
        assert!(stat.starts_with("600 16 "), "mode changed, size kept: {stat:?}");
        assert!(!stat.ends_with(" 0"), "the date was not reset: {stat:?}");
        assert_eq!(body, "keep these bytes");
    }

    /// The relative start folder "." resolves to the login's home, and its
    /// ".." to the folder above, so the pane can climb to "/" (#111).
    #[tokio::test]
    #[ignore]
    async fn relative_start_folder_resolves_to_an_absolute_path() {
        let session = crate::transfer::live_tests::sftp_session()
            .await
            .expect("FARO_LIVE_SFTP");
        let Session::Ssh(ssh) = &*session else {
            unreachable!()
        };
        let fs = SftpFs::new(ssh.clone());
        let home = ssh.exec("cd && pwd").await.unwrap().stdout.trim().to_string();
        assert!(home.starts_with('/'), "home: {home:?}");
        assert_eq!(fs.canonicalize(".").await.unwrap(), home);
        let parent = fs.canonicalize("./..").await.unwrap();
        let expected = match home.rsplit_once('/') {
            Some(("", _)) | None => "/".to_string(),
            Some((up, _)) => up.to_string(),
        };
        assert_eq!(parent, expected);
        assert!(!fs.list_dir(&parent).await.unwrap().is_empty(), "the parent lists");
    }
}
