//! CLI updater (Plan 10 Phase 0c/0d) — keeps the standalone `faro-cli` in step
//! with this app.
//!
//! `faro-cli` and the desktop app ship as **separate downloads**, so after an
//! app update the on-PATH CLI can silently lag — advertising flags/commands it
//! doesn't have (the drift that produced the session's `unexpected argument
//! '--timeout-ms'`). This subsystem locates the installed CLI, compares its
//! version to the app's, and — per the user's `cliUpdate` preference — either
//! prompts (`ask`), updates silently (`auto`), or stays quiet (`off`). Shaped
//! like `agent_host.rs`: load / persist / auto_start_if_enabled / status, JSON
//! config under the app data dir, `"cli-updater://status"` events via `Emitter`.

use crate::proc::{output_without_error_popups, NoConsoleWindow};
use anyhow::{Context, Result};
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Mutex;

use crate::AppState;

/// GitHub repo the release assets live under (matches `faro-cli self-update`).
const RELEASE_REPO: &str = "jhd3197/Faro";

/// What to do when the installed `faro-cli` is older than the app.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CliUpdateMode {
    /// Surface a non-blocking prompt and let the user decide (default).
    #[default]
    Ask,
    /// Download + swap silently on launch, no prompt.
    Auto,
    /// Never check.
    Off,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Settings {
    mode: CliUpdateMode,
}

pub struct CliUpdater {
    settings_path: PathBuf,
    settings: Mutex<Settings>,
    /// Last computed status. Held locked during a check, so the app and the UI
    /// starting at the same time share one check instead of each running the CLI.
    last: Mutex<Option<CliStatus>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub mode: CliUpdateMode,
    /// Whether a `faro-cli` binary was located at all.
    pub installed: bool,
    pub cli_path: Option<String>,
    pub cli_version: Option<String>,
    pub app_version: String,
    /// Installed, and older than the app or unable to start (no `cli_version`).
    pub stale: bool,
    /// A one-line result of the last action (update/install), for the UI.
    pub message: Option<String>,
}

impl CliUpdater {
    pub fn load(app: &AppHandle) -> Result<Self> {
        let dir = app.path().app_data_dir().context("resolving app_data_dir")?;
        std::fs::create_dir_all(&dir).ok();
        let settings_path = dir.join("cli-updater.json");
        let settings: Settings = std::fs::read(&settings_path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Ok(Self {
            settings_path,
            settings: Mutex::new(settings),
            last: Mutex::new(None),
        })
    }

    async fn persist(&self) -> Result<()> {
        let s = self.settings.lock().await.clone();
        std::fs::write(&self.settings_path, serde_json::to_vec_pretty(&s)?)
            .with_context(|| format!("write {}", self.settings_path.display()))?;
        Ok(())
    }

    /// On launch: unless disabled, check the CLI and — when `auto` and stale —
    /// update it silently. Either way the resulting status is emitted so the
    /// frontend can raise the prompt (`ask`) or just reflect state.
    pub async fn auto_start_if_enabled(&self, app: AppHandle) {
        if self.settings.lock().await.mode == CliUpdateMode::Off {
            return;
        }
        let status = self.status().await;
        tracing::info!(
            installed = status.installed,
            cli_version = ?status.cli_version,
            app_version = %status.app_version,
            stale = status.stale,
            mode = ?status.mode,
            "cli-updater startup check"
        );
        let _ = app.emit("cli-updater://status", &status);
        if status.stale && status.mode == CliUpdateMode::Auto {
            let after = self.update(&app).await;
            let _ = app.emit("cli-updater://status", &after);
        }
    }

    /// The last status, checking only if there is none yet.
    pub async fn status(&self) -> CliStatus {
        let mut last = self.last.lock().await;
        if let Some(status) = &*last {
            return status.clone();
        }
        let status = self.run_check().await;
        *last = Some(status.clone());
        status
    }

    /// Check again; store and return the status.
    pub async fn check(&self) -> CliStatus {
        let mut last = self.last.lock().await;
        let status = self.run_check().await;
        *last = Some(status.clone());
        status
    }

    /// Locate + version-check the installed CLI. Purely local (no network) so
    /// it's cheap to run on every launch.
    async fn run_check(&self) -> CliStatus {
        let mode = self.settings.lock().await.mode;
        let app_version = env!("CARGO_PKG_VERSION").to_string();
        let cli_path = locate_cli();
        let cli_version = cli_path.as_ref().and_then(|p| read_cli_version(p));
        let stale = cli_path.is_some() && needs_update(cli_version.as_deref(), &app_version);
        CliStatus {
            mode,
            installed: cli_path.is_some(),
            cli_path: cli_path.map(|p| p.to_string_lossy().to_string()),
            cli_version,
            app_version,
            stale,
            message: None,
        }
    }

    /// Bring the CLI up to date: replace the installed binary, or put one in an
    /// app-owned `bin/` dir when there is none. Either way the download must
    /// carry a valid release signature. Re-checks and returns status.
    pub async fn update(&self, app: &AppHandle) -> Result<CliStatus, String> {
        let located = locate_cli();
        let message = match &located {
            Some(path) => update_installed(path).await,
            None => install_missing(app).await,
        };
        let mut status = self.check().await;
        status.message = Some(match &message {
            Ok(m) => m.clone(),
            Err(e) => format!("update failed: {e}"),
        });
        *self.last.lock().await = Some(status.clone());
        match message {
            Ok(_) => Ok(status),
            Err(e) => Err(e),
        }
    }

    async fn set_mode(&self, mode: CliUpdateMode) -> Result<()> {
        self.settings.lock().await.mode = mode;
        self.persist().await
    }
}

/// Whether an installed CLI should be replaced. One that can't report a version
/// doesn't start (the Windows CLI in 1.4.26 to 1.4.33), so it needs a new copy.
fn needs_update(cli_version: Option<&str>, app_version: &str) -> bool {
    match (cli_version, parse_semver(app_version)) {
        (None, _) => true,
        (Some(cli), Some(app)) => parse_semver(cli).is_some_and(|c| c < app),
        _ => false,
    }
}

/// Run `faro-cli --version` and pull the `X.Y.Z` out of `faro-cli X.Y.Z`. A CLI
/// that can't start gives `None`, and Faro's own prompt covers it.
fn read_cli_version(path: &std::path::Path) -> Option<String> {
    let mut cmd = std::process::Command::new(path);
    cmd.arg("--version").no_console_window();
    let out = output_without_error_popups(&mut cmd).ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.split_whitespace().last().map(|s| s.trim().to_string())
}

/// Find an installed `faro-cli`: a sidecar next to the app executable first
/// (the bundled copy, if any), then the first hit on PATH (`where`/`which`).
fn locate_cli() -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "faro-cli.exe" } else { "faro-cli" };
    // 1) Sidecar next to the running app.
    if let Ok(app_exe) = std::env::current_exe() {
        if let Some(dir) = app_exe.parent() {
            let sidecar = dir.join(exe_name);
            if sidecar.is_file() {
                return Some(sidecar);
            }
        }
    }
    // 2) On PATH.
    crate::path_integration::which_faro_cli()
}

/// The release asset name matching this OS/arch (mirrors the release workflow).
/// Shared with `faro-cli self-update`.
pub fn target_asset_name() -> Result<&'static str, String> {
    Ok(match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => "faro-cli-windows-x86_64.exe",
        ("linux", "x86_64") => "faro-cli-linux-x86_64",
        ("macos", "x86_64") => "faro-cli-macos-x86_64",
        ("macos", "aarch64") => "faro-cli-macos-arm64",
        (os, arch) => return Err(format!("no prebuilt faro-cli for {os}/{arch}")),
    })
}

/// Check that `bytes` is the release asset `asset`, signed with Faro's release
/// key. `signature` is the content of the `.sig` file published beside it.
/// Nothing downloaded may be written to disk as a program before this passes.
pub fn verify_release_asset(bytes: &[u8], signature: &str, asset: &str) -> Result<(), String> {
    verify_with_key(&release_public_key()?, bytes, signature, asset)
}

/// The updater's public key, read from `tauri.conf.json` so that rotating the
/// key changes it in one place.
fn release_public_key() -> Result<String, String> {
    let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
        .map_err(|e| format!("read the built-in release key: {e}"))?;
    conf.pointer("/plugins/updater/pubkey")
        .and_then(|k| k.as_str())
        .map(String::from)
        .ok_or_else(|| "this build has no release key".to_string())
}

fn verify_with_key(key: &str, bytes: &[u8], signature: &str, asset: &str) -> Result<(), String> {
    let refuse = |why: String| format!("{asset} was not installed: {why}");
    let key = decode_base64_text(key)
        .and_then(|k| PublicKey::decode(&k).map_err(err))
        .map_err(|e| refuse(format!("the built-in release key is unreadable ({e})")))?;
    let signature = decode_base64_text(signature)
        .and_then(|s| Signature::decode(&s).map_err(err))
        .map_err(|e| refuse(format!("its signature is unreadable ({e})")))?;
    key.verify(bytes, &signature, false)
        .map_err(|_| refuse("it does not match its release signature".into()))?;
    // The signed comment names the file, so a genuine binary for another
    // platform, or another program, can't stand in for this one.
    let signed_name = signature
        .trusted_comment()
        .split('\t')
        .find_map(|field| field.strip_prefix("file:"));
    if signed_name != Some(asset) {
        return Err(refuse(format!(
            "its signature is for {}",
            signed_name.unwrap_or("an unnamed file")
        )));
    }
    Ok(())
}

/// Tauri stores minisign keys and signatures base64-encoded as a whole.
fn decode_base64_text(text: &str) -> Result<String, String> {
    use base64::Engine as _;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .map_err(err)?;
    String::from_utf8(raw).map_err(err)
}

/// Shown when there is no `.sig` for the CLI: every release up to 1.4.33.
pub fn unsigned_release_message(asset: &str) -> String {
    format!(
        "{asset} was not installed: there is no such release, or it has no signature for this file. \
         You can download it yourself from https://github.com/{RELEASE_REPO}/releases"
    )
}

/// Download the latest release's CLI and return it only if its signature is good.
async fn download_verified(asset: &str) -> Result<Vec<u8>, String> {
    let url = format!("https://github.com/{RELEASE_REPO}/releases/latest/download/{asset}");
    let sig_url = format!("{url}.sig");
    let response = reqwest::get(&sig_url)
        .await
        .map_err(|e| format!("download {sig_url}: {e}"))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(unsigned_release_message(asset));
    }
    let signature = response
        .error_for_status()
        .map_err(|e| format!("download {sig_url}: {e}"))?
        .text()
        .await
        .map_err(|e| format!("read signature: {e}"))?;
    let bytes = reqwest::get(&url)
        .await
        .map_err(|e| format!("download {url}: {e}"))?
        .error_for_status()
        .map_err(|e| format!("download {url}: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("read download: {e}"))?;
    verify_release_asset(&bytes, &signature, asset)?;
    Ok(bytes.to_vec())
}

/// Replace an installed CLI. The app downloads and checks the file itself: the
/// copy being replaced may predate signature checks, so its own `self-update`
/// can't be trusted to make them.
async fn update_installed(path: &std::path::Path) -> Result<String, String> {
    // On macOS and Linux the PATH entry is a symlink; replace what it points to.
    let target = std::fs::canonicalize(path)
        .map_err(|e| format!("resolve {}: {e}", path.display()))?;
    let bytes = download_verified(target_asset_name()?).await?;
    swap_binary_at(&target, &bytes).map_err(|e| format!("{e:#}"))?;
    Ok(match read_cli_version(&target) {
        Some(v) => format!("Updated faro-cli to v{v}"),
        None => "faro-cli updated".into(),
    })
}

/// Install the CLI into an app-owned `bin/` directory when none is on PATH. Not
/// added to PATH (that's OS-specific and intrusive) — the UI reports the path so
/// the user can wire it up.
async fn install_missing(app: &AppHandle) -> Result<String, String> {
    let bytes = download_verified(target_asset_name()?).await?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("resolve app_data_dir: {e}"))?
        .join("bin");
    std::fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let dest = dir.join(if cfg!(windows) { "faro-cli.exe" } else { "faro-cli" });
    swap_binary_at(&dest, &bytes).map_err(|e| format!("{e:#}"))?;
    Ok(format!("installed faro-cli to {} (add it to your PATH)", dest.display()))
}

/// Replace the binary at `target` with `new_bytes`. A running exe can't be
/// overwritten in place on Windows (and to stay crash-safe on Unix), so write the
/// new bytes to a sibling temp file on the same volume, then rename: on Unix an
/// atomic rename over the target (the running process keeps the old inode); on
/// Windows, move the current exe aside first (allowed while running), move the
/// new one in, and leave the `.old` for the OS to reap. `target` may not exist yet.
/// Callers must have checked `new_bytes` with [`verify_release_asset`].
pub fn swap_binary_at(target: &std::path::Path, new_bytes: &[u8]) -> Result<()> {
    let dir = target
        .parent()
        .context("target has no parent directory")?;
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
    if !target.exists() {
        std::fs::rename(&new_path, target).context("move the new exe into place")?;
    } else {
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
/// Parse `MAJOR.MINOR.PATCH` (ignoring pre-release/build metadata) into a
/// comparable tuple; None if it isn't semver-shaped. Shared with faro-cli.
pub fn parse_semver(s: &str) -> Option<(u64, u64, u64)> {
    let core = s.trim().split(['-', '+']).next().unwrap_or(s);
    let mut it = core.split('.');
    let major = it.next()?.parse().ok()?;
    let minor = it.next().unwrap_or("0").parse().ok()?;
    let patch = it.next().unwrap_or("0").parse().ok()?;
    Some((major, minor, patch))
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

// ---------- Tauri commands (Settings → faro-cli) ----------

#[tauri::command]
pub async fn cli_updater_status(state: State<'_, AppState>) -> Result<CliStatus, String> {
    // The UI asks as it starts, alongside the launch check. Settings runs
    // `cli_updater_check` when it opens, so that one is always fresh.
    Ok(state.cli_updater.status().await)
}

#[tauri::command]
pub async fn cli_updater_check(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<CliStatus, String> {
    let status = state.cli_updater.check().await;
    let _ = app.emit("cli-updater://status", &status);
    Ok(status)
}

#[tauri::command]
pub async fn cli_updater_update(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<CliStatus, String> {
    let status = state.cli_updater.update(&app).await?;
    let _ = app.emit("cli-updater://status", &status);
    Ok(status)
}

#[tauri::command]
pub async fn cli_updater_set_mode(
    mode: CliUpdateMode,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<CliStatus, String> {
    state.cli_updater.set_mode(mode).await.map_err(err)?;
    // Flipping to Auto while stale should update right away.
    let mut status = state.cli_updater.check().await;
    if status.stale && mode == CliUpdateMode::Auto {
        status = state.cli_updater.update(&app).await?;
    }
    let _ = app.emit("cli-updater://status", &status);
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::{
        locate_cli, needs_update, parse_semver, read_cli_version, release_public_key,
        swap_binary_at, verify_release_asset, verify_with_key, CliStatus, CliUpdateMode, CliUpdater,
        PublicKey,
    };

    // Made with `tauri signer sign`, as the release workflow does, using a
    // throwaway key that signs nothing else.
    const TEST_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEJCMTFFQjlEODU0MzhFMzIKUldReWprT0ZuZXNSdS9hbkhTQlF5R3ZSTjZ4VFJZNXZDQi9pWnl5VFduTlJOd3RDZVVXeEdxeDgK";
    const TEST_SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVReWprT0ZuZXNSdTkxSnhnLyszanZKdjMxajBmZ2M2TVdDUEYrdm4vcmExOVJxN2RkR0pjR3QzSWtvNC9QMDNuelNSMC9JRUdxS0dFeTdxQTQyQ2JuNkNTeFBoaDRrUFFNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MDc0NTEwCWZpbGU6ZmFyby1jbGktbGludXgteDg2XzY0ClBQMi83YVQrRmhwZXA1b2lCUWhpNHhTNWkvOGVvcWFCWC9MRWd5TVlvMDFGaDlDTUFNQVlYL08vaWxobDdEVjJ5V0xYRWI0NFZzbm5YYVZqWHphckRRPT0K";
    const SIGNED_FILE: &[u8] = b"pretend faro-cli binary\n";
    const SIGNED_NAME: &str = "faro-cli-linux-x86_64";

    #[test]
    fn an_old_or_broken_cli_needs_an_update() {
        assert!(needs_update(Some("1.4.20"), "1.4.33"));
        assert!(needs_update(None, "1.4.33"));
        assert!(!needs_update(Some("1.4.33"), "1.4.33"));
        assert!(!needs_update(Some("1.5.0"), "1.4.33"));
    }

    #[tokio::test]
    async fn status_reuses_the_last_check() {
        let updater = CliUpdater {
            settings_path: Default::default(),
            settings: Default::default(),
            // A version no real check would report.
            last: tokio::sync::Mutex::new(Some(CliStatus {
                mode: CliUpdateMode::Ask,
                installed: true,
                cli_path: None,
                cli_version: Some("0.0.1".into()),
                app_version: "0.0.2".into(),
                stale: true,
                message: None,
            })),
        };
        assert_eq!(updater.status().await.cli_version.as_deref(), Some("0.0.1"));
    }

    #[test]
    fn accepts_a_file_that_matches_its_signature() {
        verify_with_key(TEST_KEY, SIGNED_FILE, TEST_SIGNATURE, SIGNED_NAME).unwrap();
        // The .sig file may end in a newline.
        let with_newline = format!("{TEST_SIGNATURE}\n");
        verify_with_key(TEST_KEY, SIGNED_FILE, &with_newline, SIGNED_NAME).unwrap();
    }

    #[test]
    fn refuses_a_changed_file() {
        for changed in [&b"pretend faro-cli binarY\n"[..], &b"pretend faro-cli binary\nX"[..], b""] {
            let e = verify_with_key(TEST_KEY, changed, TEST_SIGNATURE, SIGNED_NAME).unwrap_err();
            assert!(e.contains("does not match"), "{e}");
        }
    }

    #[test]
    fn refuses_a_genuine_file_under_another_name() {
        let e = verify_with_key(TEST_KEY, SIGNED_FILE, TEST_SIGNATURE, "faro-cli-macos-arm64")
            .unwrap_err();
        assert!(e.contains("signature is for faro-cli-linux-x86_64"), "{e}");
    }

    #[test]
    fn refuses_a_signature_from_another_key() {
        // Same file and signature, checked against the key this build ships with.
        assert!(verify_release_asset(SIGNED_FILE, TEST_SIGNATURE, SIGNED_NAME).is_err());
    }

    #[test]
    fn refuses_a_missing_or_garbled_signature() {
        for bad in ["", "Not Found", "<!doctype html>", "aGVsbG8="] {
            assert!(verify_with_key(TEST_KEY, SIGNED_FILE, bad, SIGNED_NAME).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_built_in_release_key_is_readable() {
        let key = super::decode_base64_text(&release_public_key().unwrap()).unwrap();
        PublicKey::decode(&key).unwrap();
    }

    #[test]
    fn swap_installs_or_replaces_the_binary() {
        let dir = std::env::temp_dir().join(format!("faro-swap-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("faro-cli.exe");
        for bytes in [&b"FIRST"[..], &b"SECOND"[..]] {
            swap_binary_at(&target, bytes).unwrap();
            assert_eq!(std::fs::read(&target).unwrap(), bytes);
            assert!(!dir.join("faro-cli.exe.new").exists());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn stale_compare() {
        assert!(parse_semver("1.3.19") < parse_semver("1.3.21"));
        assert!(!(parse_semver("1.3.21") < parse_semver("1.3.21")));
        assert_eq!(parse_semver("1.4.0-rc1"), Some((1, 4, 0)));
    }

    /// Exercises the REAL locate + version path against whatever `faro-cli` is on
    /// this machine's PATH. Ignored by default (CI has no CLI installed); run with
    /// `cargo test -p faro locate_installed_cli -- --ignored --nocapture` on a box
    /// where faro-cli is installed to observe the drift the app surfaces.
    #[test]
    #[ignore]
    fn locate_installed_cli() {
        let path = locate_cli().expect("faro-cli not found on PATH");
        eprintln!("located faro-cli at {}", path.display());
        let ver = read_cli_version(&path).expect("could not read --version");
        eprintln!("faro-cli version = {ver}");
        assert!(parse_semver(&ver).is_some(), "version wasn't semver-shaped");
    }
}
