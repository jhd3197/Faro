use crate::proc::NoConsoleWindow;
use crate::error::{ErrorKind, FaroError};
use crate::profiles::{AuthMethod, ConnectionProfile};
use crate::remotefs::{Capabilities, DirEntry, DirectoryListing, RemoteFs};
use crate::session::{HostDecision, JobHandle, Session, SshSession};
use crate::transfer::{OverwritePolicy, Transfer, TransferStatus};
use crate::AppState;
use base64::Engine as _;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

pub const LOCAL_SESSION: &str = "local";

#[tauri::command]
pub async fn reveal_local_path(path: String) -> Result<(), String> {
    let path = std::fs::canonicalize(&path).map_err(err)?;
    #[cfg(windows)]
    let mut command = {
        let mut c = std::process::Command::new("explorer.exe");
        // Explorer does not understand the extended-length prefix from canonicalize.
        let raw = path.to_string_lossy();
        let normal = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{}", unc)
        } else { raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_owned() };
        c.arg(format!("/select,{}", normal));
        c
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut c = std::process::Command::new("open");
        c.arg("-R").arg(&path);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(path.parent().unwrap_or(&path));
        c
    };
    command.no_console_window().spawn().map_err(err)?;
    Ok(())
}

/// Convert any error to a string for crossing the IPC boundary. The frontend
/// surfaces these directly to the user, so the Display message must be useful.
/// The alternate form keeps an `anyhow` error's whole cause chain ("Couldn't
/// read X: access is denied"); plain `to_string()` would print only "Couldn't
/// read X".
fn err<E: std::fmt::Display>(e: E) -> String {
    format!("{e:#}")
}

// ---------- Profiles ----------

#[tauri::command]
pub async fn list_profiles(
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionProfile>, String> {
    state.profiles.list().await.map_err(err)
}

#[tauri::command]
pub async fn save_profile(
    mut profile: ConnectionProfile,
    state: State<'_, AppState>,
) -> Result<(), String> {
    crate::credential_refs::clear_embedded_secret(&mut profile);
    if state.profiles.keychain_enabled() {
        let keep = state.profiles.is_unresolved(&profile.id);
        crate::profiles::sync_profile_secret(&profile, &state.db, keep).map_err(err)?;
    }
    state.profiles.upsert(profile).await.map_err(err)
}

/// Names of profiles whose saved secret couldn't be read from the keychain at
/// launch. The UI shows these as a warning.
#[tauri::command]
pub fn profile_keychain_warnings(state: State<'_, AppState>) -> Vec<String> {
    state.profiles.keychain_warnings()
}

/// Where saved connection passwords go on this machine.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordStorage {
    /// Saved in the OS keychain. When false, kept only until Faro closes.
    keychain: bool,
    /// Connections whose password an older version left readable in
    /// `profiles.json`, and that Faro couldn't move to the keychain.
    exposed: Vec<String>,
}

#[tauri::command]
pub async fn profile_password_storage(state: State<'_, AppState>) -> Result<PasswordStorage, String> {
    Ok(PasswordStorage {
        keychain: state.profiles.keychain_enabled(),
        exposed: state.profiles.exposed().await,
    })
}

/// Take the passwords an older version left in `profiles.json` out of it.
#[tauri::command]
pub async fn remove_exposed_passwords(state: State<'_, AppState>) -> Result<(), String> {
    state.profiles.remove_exposed().await.map_err(err)
}

/// Persist the rail's drag-and-drop order: `ids` is every profile id in the
/// desired display order; each gets `sort_order` = its index in one write.
#[tauri::command]
pub async fn reorder_profiles(
    ids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.profiles.reorder(&ids).await.map_err(err)
}

/// The keychain purpose of the credential a storefront or CMS connection keeps
/// outside its profile, so deleting the connection can delete it too.
fn site_credential_key(protocol: &str, profile_id: &str) -> Option<String> {
    use crate::session::{dynamics, hubspot, shopify, wordpress};
    match protocol {
        "shopify" => Some(shopify::credential_key(profile_id)),
        "hubspot" => Some(hubspot::credential_key(profile_id)),
        "wordpress" => Some(wordpress::credential_key(profile_id)),
        "dynamics" => Some(dynamics::credential_key(profile_id)),
        _ => None,
    }
}

#[tauri::command]
pub async fn delete_profile(
    id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    crate::transfer::unchanged::forget_connection(&id);
    // Clean up any keychain-stored OAuth tokens for this profile.
    if let Ok(Some(p)) = state.profiles.get(&id).await {
        match p.protocol.as_str() {
            "dropbox" => {
                crate::oauth::delete_tokens(crate::session::dropbox::DROPBOX_SERVICE, &id)
            }
            "onedrive" => {
                crate::oauth::delete_tokens(crate::session::onedrive::ONEDRIVE_SERVICE, &id)
            }
            "gdrive" => {
                crate::oauth::delete_tokens(crate::session::gdrive::GDRIVE_SERVICE, &id)
            }
            "box" => crate::oauth::delete_tokens(crate::session::boxdrive::BOX_SERVICE, &id),
            "dynamics" => {
                crate::oauth::delete_tokens(crate::session::dynamics::DYNAMICS_TOKEN_SERVICE, &id)
            }
            _ => {}
        }
        // Keychain-stored site credential (never in profiles.json).
        if let Some(key) = site_credential_key(&p.protocol, &id) {
            crate::credentials::delete_secret(&key);
            let _ = state
                .db
                .forget_keychain(crate::credentials::SERVICE, &key);
        }
        if matches!(p.protocol.as_str(), "dropbox" | "onedrive" | "gdrive" | "box") {
            let purpose = crate::oauth::app_secret_purpose(&id);
            crate::credentials::delete_secret(&purpose);
            let _ = state.db.forget_keychain(crate::credentials::SERVICE, &purpose);
        }
        // Grant-imported profiles hold their private key in the OS keychain
        // under `grant-key:<profile-id>` — remove it with the profile.
        if let AuthMethod::KeyRef { key_ref } = &p.auth {
            crate::credentials::delete_secret(key_ref);
            let _ = state
                .db
                .forget_keychain(crate::credentials::SERVICE, key_ref);
        }
        // Keychain-held saved password or key passphrase (no-op when none stored).
        for purpose in crate::profiles::all_secret_purposes(&p.id)
            .into_iter()
            .chain([
                crate::credentials::profile_proxy_password_purpose(&p.id),
                crate::credentials::profile_cf_token_secret_purpose(&p.id),
            ])
        {
            crate::credentials::delete_secret(&purpose);
            let _ = state
                .db
                .forget_keychain(crate::credentials::SERVICE, &purpose);
        }
    }
    state.profiles.delete(&id).await.map_err(err)
}

// ---------- SSH key generation ----------

/// Suggested defaults for the in-app key generator: the `~/.ssh` dir and a
/// non-colliding filename under it.
#[tauri::command]
pub fn ssh_key_defaults() -> crate::keys::SshKeyDefaults {
    crate::keys::defaults()
}

/// Generate a new SSH keypair, write the private key (PKCS#8 PEM, encrypted when
/// a passphrase is given) plus a `.pub` beside it, and return the public-key line
/// to install on the server. Key generation is CPU-bound (RSA-4096 especially),
/// so it runs on the blocking pool rather than the async runtime.
#[tauri::command]
pub async fn generate_ssh_key(
    req: crate::keys::GenerateKeyRequest,
) -> Result<crate::keys::GeneratedKey, String> {
    tokio::task::spawn_blocking(move || crate::keys::generate(&req))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Derive the public-key line + fingerprint for an existing private key path, so
/// the user can copy it without regenerating. Needs the passphrase if the key is
/// encrypted.
#[tauri::command]
pub async fn ssh_public_key_for(
    path: String,
    passphrase: Option<String>,
) -> Result<crate::keys::GeneratedKey, String> {
    tokio::task::spawn_blocking(move || {
        crate::keys::public_key_for(&path, passphrase.as_deref())
    })
    .await
    .map_err(err)?
    .map_err(err)
}

// ---------- Sessions ----------

#[tauri::command]
pub async fn connect(
    profile_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, FaroError> {
    let profile = state
        .profiles
        .get(&profile_id)
        .await
        .map_err(FaroError::from)?
        .ok_or_else(|| {
            FaroError::new(ErrorKind::NotFound, format!("profile {profile_id} not found"))
        })?;
    let forwards = profile.clone();
    let session_id = state
        .sessions
        .connect(profile, app.clone())
        .await
        .map_err(FaroError::from)?;
    // Named Access TCP forwards come up with the session. A port conflict
    // is reported on the forward; it does not fail the connection.
    if !forwards.cf_forwards.is_empty() {
        let mgr = state.cf_forwards.clone();
        let _ = tokio::task::spawn_blocking(move || mgr.start_profile(&forwards)).await;
        let _ = app.emit("cf-forward://status", ());
    }
    // Re-apply a previously-granted Agent Bridge access for this profile (session
    // ids are per-connect, so the bridge tracks the persistent grant by profile).
    state
        .bridge
        .on_session_connected(&session_id, &profile_id)
        .await;
    Ok(session_id)
}

/// "Test connection" in the editor: connect with the profile as it stands in
/// the form (not necessarily saved), then disconnect right away. Uses the
/// normal connect path, so host-key and login prompts behave exactly as they
/// will for real. Keychain-held secrets must already be set by the caller.
#[tauri::command]
pub async fn test_connection(
    profile: ConnectionProfile,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), FaroError> {
    let profile = state.profiles.with_jump_resolved(profile).await;
    let session_id = state
        .sessions
        .connect(profile, app)
        .await
        .map_err(FaroError::from)?;
    let _ = state.sessions.disconnect(&session_id).await;
    Ok(())
}

#[tauri::command]
pub async fn diagnose_connection(
    profile: ConnectionProfile,
    credential: Option<crate::diagnostics::DiagnosticCredential>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<crate::diagnostics::DiagnosticReport, String> {
    Ok(crate::diagnostics::run(profile, credential, app, &state).await)
}

#[tauri::command]
pub async fn disconnect(
    session_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let profile_id = state.sessions.get(&session_id).await.map(|s| s.profile().id.clone());
    // Stop streamed execs first, while the transport can still carry the kill.
    state.streams.stop_session(&session_id).await;
    state.ptys.forget_session(&session_id).await;
    state.sessions.disconnect(&session_id).await.map_err(err)?;
    // Stop this connection's forwards once nothing is using the session.
    // A forward started from faro-cli is left running.
    if let Some(id) = profile_id {
        if state.sessions.ids_for_profile(&id).await.is_empty() {
            let mgr = state.cf_forwards.clone();
            let _ = tokio::task::spawn_blocking(move || mgr.stop_profile(&id)).await;
            let _ = app.emit("cf-forward://status", ());
        }
    }
    Ok(())
}

// ---------- Faro Agent (Faro-to-Faro remote control) ----------

/// A discovered daemon plus what this Faro already knows about it, so the UI
/// can label machines that are already paired instead of offering to re-pair.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredAgent {
    #[serde(flatten)]
    pub agent: crate::session::agent::discovery::Discovered,
    /// Id of a saved profile whose pinned key matches this machine, if any.
    pub paired_profile_id: Option<String>,
}

/// Discover `faro-agentd` daemons on the local network over mDNS. Best-effort;
/// returns an empty list on a network without multicast rather than erroring.
#[tauri::command]
pub async fn discover_agents(
    state: State<'_, AppState>,
) -> Result<Vec<DiscoveredAgent>, String> {
    let found = crate::session::agent::discovery::browse(Duration::from_millis(1500)).await;
    // Map the pinned keys of saved profiles to the fingerprints daemons advertise.
    let mut fp_to_profile = std::collections::HashMap::new();
    for p in state.profiles.list().await.map_err(err)? {
        if let Some(key) = &p.agent_key {
            if let Ok(raw) = faro_agent_proto::decode_public(key) {
                fp_to_profile.insert(faro_agent_proto::fingerprint_of(&raw), p.id.clone());
            }
        }
    }
    Ok(found
        .into_iter()
        .map(|agent| DiscoveredAgent {
            paired_profile_id: fp_to_profile.get(&agent.fingerprint).cloned(),
            agent,
        })
        .collect())
}

/// This controller's own agent public key (base64). Shown in the pairing UI so a
/// user can eyeball which controller a daemon just pinned.
#[tauri::command]
pub async fn agent_public_key() -> Result<String, String> {
    crate::session::agent::controller_public_key().map_err(err)
}

/// Result of pairing, surfaced to the UI to confirm the machine. Carries the
/// daemon's pinned key; the frontend stores it into the profile it saves.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPairResult {
    pub server_key: String,
    pub fingerprint: String,
    pub hostname: String,
    pub os: String,
}

/// Pair with a `faro-agentd` at `host:port` using a one-time `code`. Persists
/// nothing — the connection editor keeps the returned key and only saves a
/// profile once pairing has succeeded, so a failed attempt leaves no
/// half-configured connection behind.
#[tauri::command]
pub async fn pair_agent(
    host: String,
    port: u16,
    code: String,
    proxy: Option<crate::profiles::ProxyConfig>,
) -> Result<AgentPairResult, String> {
    let outcome = crate::session::agent_pair(host.trim(), port, &code, proxy.as_ref())
        .await
        .map_err(err)?;
    Ok(AgentPairResult {
        server_key: outcome.server_key,
        fingerprint: outcome.fingerprint,
        hostname: outcome.system_info.hostname,
        os: outcome.system_info.os,
    })
}

// ---------- Dropbox (OAuth cloud) ----------

/// Apply the user's own OAuth app (if the editor sent one) to a provider
/// config. A secret typed for this attempt wins over the one already stored.
/// Returns the trimmed custom id so the probe connects through the same app.
fn custom_oauth_app(
    base: crate::oauth::OAuthConfig,
    profile_id: &str,
    client_id: Option<String>,
    client_secret: &Option<String>,
) -> (crate::oauth::OAuthConfig, Option<String>) {
    let client_id = client_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    let mut config = crate::oauth::with_profile_app(base, profile_id, client_id.as_deref());
    if let Some(secret) = client_secret.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if client_id.is_some() {
            config.client_secret = Some(secret.to_string());
        }
    }
    (config, client_id)
}

/// Keep a typed app secret once authorization worked, and drop a stored one
/// when the profile went back to the built-in app.
fn store_oauth_app_secret(
    state: &AppState,
    profile_id: &str,
    custom_app: bool,
    client_secret: Option<String>,
) -> Result<(), String> {
    let purpose = crate::oauth::app_secret_purpose(profile_id);
    if !custom_app {
        crate::credentials::delete_secret(&purpose);
        let _ = state.db.forget_keychain(crate::credentials::SERVICE, &purpose);
        return Ok(());
    }
    if let Some(secret) = client_secret.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        crate::credentials::set_secret(&purpose, &secret).map_err(err)?;
        state
            .db
            .record_keychain(crate::credentials::SERVICE, &purpose)
            .map_err(err)?;
    }
    Ok(())
}

/// Which cloud drives have an OAuth app built into this release. The editor
/// asks the user for their own app's Client ID for the rest.
#[tauri::command]
pub async fn oauth_builtin_apps() -> Result<std::collections::HashMap<String, bool>, String> {
    Ok([
        ("dropbox", crate::session::dropbox::dropbox_config().client_id),
        ("onedrive", crate::session::onedrive::onedrive_config().client_id),
        ("gdrive", crate::session::gdrive::gdrive_config().client_id),
        ("box", crate::session::boxdrive::box_config().client_id),
    ]
    .into_iter()
    .map(|(protocol, id)| (protocol.to_string(), !id.is_empty()))
    .collect())
}

/// Result of a Dropbox authorization, shown to the user to confirm the account.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropboxAuthResult {
    pub account_label: String,
}

/// Run the interactive Dropbox OAuth flow (opens the browser, catches the
/// loopback redirect), store the tokens in the OS keychain keyed by `profile_id`,
/// and return the account label. Mirrors agent pairing: the editor persists the
/// profile once this succeeds, so a cancelled flow leaves no saved connection.
#[tauri::command]
pub async fn dropbox_authorize(
    profile_id: String,
    client_id: Option<String>,
    client_secret: Option<String>,
    state: State<'_, AppState>,
) -> Result<DropboxAuthResult, String> {
    let (config, client_id) = custom_oauth_app(crate::session::dropbox::dropbox_config(), &profile_id, client_id, &client_secret);
    let (tokens, _raw) = crate::oauth::authorize_loopback(&config).await.map_err(err)?;
    store_oauth_app_secret(&state, &profile_id, client_id.is_some(), client_secret)?;
    crate::oauth::store_tokens(
        crate::session::dropbox::DROPBOX_SERVICE,
        &profile_id,
        &tokens,
    )
    .map_err(err)?;

    // Fetch the account label with a throwaway session over the fresh tokens.
    let probe = ConnectionProfile {
        id: profile_id.clone(),
        name: String::new(),
        protocol: "dropbox".into(),
        host: "dropbox.com".into(),
        port: 443,
        username: String::new(),
        auth: AuthMethod::Password { password: String::new() },
        default_remote_path: None,
        default_local_path: None,
        color: None,
        auto_connect: None,
        bucket: None,
        region: None,
        endpoint: None,
        account: None,
        agent_key: None,
        agent_relay: None,
        notes: None,
        credential_ref: None,
        identity_agent: None,
        group: None,
        sort_order: None,
        icon: None,
        jump_host: None,
        jump_port: None,
        jump_username: None,
        ftp_encoding: None,
        ftp_active_mode: None,
        ftp_max_connections: None,
        ftp_segments: None,
        proxy: None,
        jump_profile: None,
        jump_via: None,
        proxy_command: None,
        oauth_client_id: client_id,
        cf_forwards: Vec::new(),
        cli_auth: None,
        cli_source: None,
    };
    let account_label = match crate::session::dropbox_connect(&probe).await {
        Ok(session) => session.account_label().await.unwrap_or_default(),
        Err(_) => String::new(),
    };
    Ok(DropboxAuthResult { account_label })
}

/// Run the interactive OneDrive OAuth flow, store tokens in the keychain keyed by
/// `profile_id`, and return the account label. Same shape as `dropbox_authorize`.
#[tauri::command]
pub async fn onedrive_authorize(
    profile_id: String,
    client_id: Option<String>,
    client_secret: Option<String>,
    state: State<'_, AppState>,
) -> Result<DropboxAuthResult, String> {
    let (config, client_id) = custom_oauth_app(crate::session::onedrive::onedrive_config(), &profile_id, client_id, &client_secret);
    let (tokens, _raw) = crate::oauth::authorize_loopback(&config).await.map_err(err)?;
    store_oauth_app_secret(&state, &profile_id, client_id.is_some(), client_secret)?;
    crate::oauth::store_tokens(
        crate::session::onedrive::ONEDRIVE_SERVICE,
        &profile_id,
        &tokens,
    )
    .map_err(err)?;

    let probe = ConnectionProfile {
        id: profile_id.clone(),
        name: String::new(),
        protocol: "onedrive".into(),
        host: "onedrive.com".into(),
        port: 443,
        username: String::new(),
        auth: AuthMethod::Password { password: String::new() },
        default_remote_path: None,
        default_local_path: None,
        color: None,
        auto_connect: None,
        bucket: None,
        region: None,
        endpoint: None,
        account: None,
        agent_key: None,
        agent_relay: None,
        notes: None,
        credential_ref: None,
        identity_agent: None,
        group: None,
        sort_order: None,
        icon: None,
        jump_host: None,
        jump_port: None,
        jump_username: None,
        ftp_encoding: None,
        ftp_active_mode: None,
        ftp_max_connections: None,
        ftp_segments: None,
        proxy: None,
        jump_profile: None,
        jump_via: None,
        proxy_command: None,
        oauth_client_id: client_id,
        cf_forwards: Vec::new(),
        cli_auth: None,
        cli_source: None,
    };
    let account_label = match crate::session::onedrive_connect(&probe).await {
        Ok(session) => session.account_label().await.unwrap_or_default(),
        Err(_) => String::new(),
    };
    Ok(DropboxAuthResult { account_label })
}

/// Run the interactive Dynamics 365 (delegated) OAuth flow — the OneDrive
/// pattern with the org's `user_impersonation` scope — store tokens in the
/// keychain keyed by `profile_id`, and return the account label. `host` is
/// the environment URL the editor collected (`{org}.crm.dynamics.com`).
#[tauri::command]
pub async fn dynamics_authorize(
    profile_id: String,
    host: String,
) -> Result<DropboxAuthResult, String> {
    let host = host
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_string();
    let config = crate::session::dynamics::dynamics_config(&host);
    let (tokens, _raw) = crate::oauth::authorize_loopback(&config).await.map_err(err)?;
    crate::oauth::store_tokens(
        crate::session::dynamics::DYNAMICS_TOKEN_SERVICE,
        &profile_id,
        &tokens,
    )
    .map_err(err)?;

    let probe = ConnectionProfile {
        id: profile_id.clone(),
        name: String::new(),
        protocol: "dynamics".into(),
        host: host.clone(),
        port: 443,
        username: String::new(),
        auth: AuthMethod::Password { password: String::new() },
        default_remote_path: None,
        default_local_path: None,
        color: None,
        auto_connect: None,
        bucket: None,
        region: None,
        endpoint: None,
        account: None,
        agent_key: None,
        agent_relay: None,
        notes: None,
        credential_ref: None,
        identity_agent: None,
        group: None,
        sort_order: None,
        icon: None,
        jump_host: None,
        jump_port: None,
        jump_username: None,
        ftp_encoding: None,
        ftp_active_mode: None,
        ftp_max_connections: None,
        ftp_segments: None,
        proxy: None,
        jump_profile: None,
        jump_via: None,
        proxy_command: None,
        oauth_client_id: None,
        cf_forwards: Vec::new(),
        cli_auth: None,
        cli_source: None,
    };
    // Probe the Microsoft account just authorized, even if the saved profile
    // still has a client credential. Only Save changes the selected login.
    let account_label = match crate::session::dynamics::connect_with_secret(&probe, None, true).await {
        Ok(session) => session.account_label().await.unwrap_or_default(),
        Err(_) => String::new(),
    };
    Ok(DropboxAuthResult { account_label })
}

/// Run the interactive Google Drive OAuth flow, store tokens, return the label.
#[tauri::command]
pub async fn gdrive_authorize(
    profile_id: String,
    client_id: Option<String>,
    client_secret: Option<String>,
    state: State<'_, AppState>,
) -> Result<DropboxAuthResult, String> {
    let (config, client_id) = custom_oauth_app(crate::session::gdrive::gdrive_config(), &profile_id, client_id, &client_secret);
    let (tokens, _raw) = crate::oauth::authorize_loopback(&config).await.map_err(err)?;
    store_oauth_app_secret(&state, &profile_id, client_id.is_some(), client_secret)?;
    crate::oauth::store_tokens(crate::session::gdrive::GDRIVE_SERVICE, &profile_id, &tokens)
        .map_err(err)?;

    let probe = ConnectionProfile {
        id: profile_id.clone(),
        name: String::new(),
        protocol: "gdrive".into(),
        host: "drive.google.com".into(),
        port: 443,
        username: String::new(),
        auth: AuthMethod::Password { password: String::new() },
        default_remote_path: None,
        default_local_path: None,
        color: None,
        auto_connect: None,
        bucket: None,
        region: None,
        endpoint: None,
        account: None,
        agent_key: None,
        agent_relay: None,
        notes: None,
        credential_ref: None,
        identity_agent: None,
        group: None,
        sort_order: None,
        icon: None,
        jump_host: None,
        jump_port: None,
        jump_username: None,
        ftp_encoding: None,
        ftp_active_mode: None,
        ftp_max_connections: None,
        ftp_segments: None,
        proxy: None,
        jump_profile: None,
        jump_via: None,
        proxy_command: None,
        oauth_client_id: client_id,
        cf_forwards: Vec::new(),
        cli_auth: None,
        cli_source: None,
    };
    let account_label = match crate::session::gdrive_connect(&probe).await {
        Ok(session) => session.account_label().await.unwrap_or_default(),
        Err(_) => String::new(),
    };
    Ok(DropboxAuthResult { account_label })
}

/// Run the interactive Box OAuth flow, store tokens, return the label.
#[tauri::command]
pub async fn box_authorize(
    profile_id: String,
    client_id: Option<String>,
    client_secret: Option<String>,
    state: State<'_, AppState>,
) -> Result<DropboxAuthResult, String> {
    let (config, client_id) = custom_oauth_app(crate::session::boxdrive::box_config(), &profile_id, client_id, &client_secret);
    let (tokens, _raw) = crate::oauth::authorize_loopback(&config).await.map_err(err)?;
    store_oauth_app_secret(&state, &profile_id, client_id.is_some(), client_secret)?;
    crate::oauth::store_tokens(crate::session::boxdrive::BOX_SERVICE, &profile_id, &tokens)
        .map_err(err)?;

    let probe = ConnectionProfile {
        id: profile_id.clone(),
        name: String::new(),
        protocol: "box".into(),
        host: "box.com".into(),
        port: 443,
        username: String::new(),
        auth: AuthMethod::Password { password: String::new() },
        default_remote_path: None,
        default_local_path: None,
        color: None,
        auto_connect: None,
        bucket: None,
        region: None,
        endpoint: None,
        account: None,
        agent_key: None,
        agent_relay: None,
        notes: None,
        credential_ref: None,
        identity_agent: None,
        group: None,
        sort_order: None,
        icon: None,
        jump_host: None,
        jump_port: None,
        jump_username: None,
        ftp_encoding: None,
        ftp_active_mode: None,
        ftp_max_connections: None,
        ftp_segments: None,
        proxy: None,
        jump_profile: None,
        jump_via: None,
        proxy_command: None,
        oauth_client_id: client_id,
        cf_forwards: Vec::new(),
        cli_auth: None,
        cli_source: None,
    };
    let account_label = match crate::session::box_connect(&probe).await {
        Ok(session) => session.account_label().await.unwrap_or_default(),
        Err(_) => String::new(),
    };
    Ok(DropboxAuthResult { account_label })
}

/// List the in-flight tracked commands (agent/bridge `exec`s, tails) running on a
/// session, so the UI can show a Jobs panel with a Kill button. Returns an empty
/// list for a non-SSH or unknown session rather than erroring.
#[tauri::command]
pub async fn list_agent_jobs(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<JobHandle>, String> {
    match state.sessions.get_ssh(&session_id).await {
        Some(ssh) => Ok(ssh.list_jobs().await),
        None => Ok(Vec::new()),
    }
}

/// Terminate a running tracked job (by op_id) on a session — the user-facing
/// "stop this" for a long background command. Returns `true` if a matching live
/// job was found and signalled.
#[tauri::command]
pub async fn kill_agent_job(
    session_id: String,
    op_id: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let Some(ssh) = state.sessions.get_ssh(&session_id).await else {
        return Err(format!("session {session_id} is not a live SSH connection"));
    };
    ssh.kill_job(&op_id).await.map_err(err)
}

#[tauri::command]
pub async fn respond_to_host_prompt(
    request_id: String,
    decision: HostDecision,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .sessions
        .prompts
        .resolve(&request_id, decision)
        .await
        .map_err(err)
}

/// Answer a keyboard-interactive auth prompt (e.g. a forced password change for
/// an expired/temp password). `responses` is one string per prompt, or `null`
/// when the user cancelled the dialog (which aborts the connection).
#[tauri::command]
pub async fn respond_to_auth_prompt(
    request_id: String,
    responses: Option<Vec<String>>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .sessions
        .auth_prompts
        .resolve(&request_id, responses)
        .await
        .map_err(err)
}

// ---------- File system ----------

#[tauri::command]
pub async fn list_directory(
    session_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<Vec<DirEntry>, String> {
    let fs = fs_for(&session_id, &state).await?;
    fs.list_dir(&path).await.map_err(err)
}

/// Only the file pane uses this endpoint. Listing for conflict detection,
/// transfers and all other operations remains strict through `list_directory`.
#[tauri::command]
pub async fn browse_directory(
    session_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<DirectoryListing, String> {
    let fs = fs_for(&session_id, &state).await?;
    fs.browse_dir(&path).await.map_err(err)
}

#[tauri::command]
pub async fn capabilities(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<Capabilities, String> {
    let fs = fs_for(&session_id, &state).await?;
    Ok(fs.capabilities())
}

/// Absolute form of a relative remote path (SFTP's "." home). Lets the file
/// pane climb above a relative starting folder.
#[tauri::command]
pub async fn resolve_path(
    session_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let fs = fs_for(&session_id, &state).await?;
    fs.canonicalize(&path).await.map_err(err)
}

/// Largest local file we'll slurp for an image thumbnail. Beyond this the grid
/// falls back to a type icon rather than reading a huge file into memory.
const MAX_PREVIEW_BYTES: u64 = 4 * 1024 * 1024; // 4 MiB

/// Read a small **local** file and return it base64-encoded, so the grid view
/// can render a real image preview instead of a generic icon. Local-only and
/// size-capped: remote previews would need a per-protocol read primitive, which
/// the `RemoteFs` trait doesn't expose yet — the frontend treats an error here
/// as "no preview" and shows the icon.
#[tauri::command]
pub async fn read_file_preview(
    session_id: String,
    path: String,
) -> Result<String, String> {
    if session_id != LOCAL_SESSION {
        return Err("preview is only supported for local files".into());
    }
    let data = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
        let meta = std::fs::metadata(&path)?;
        if meta.len() > MAX_PREVIEW_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "file too large for preview",
            ));
        }
        std::fs::read(&path)
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(data))
}

/// Largest head the preview pane may ask for.
const MAX_FILE_HEAD_BYTES: u64 = 256 * 1024;

/// Read the first `max_bytes` (capped) of a file on any backend — local or a
/// live session — for the file browser's text preview pane. A bounded read
/// (`preview::read_head`), so a huge log never comes over the wire whole.
#[tauri::command]
pub async fn read_file_head(
    session_id: String,
    path: String,
    max_bytes: u64,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let max = max_bytes.min(MAX_FILE_HEAD_BYTES);
    let data = if session_id == LOCAL_SESSION {
        crate::preview::read_head(None, &path, max).await
    } else {
        let sess = state
            .sessions
            .get(&session_id)
            .await
            .ok_or_else(|| format!("no session {session_id}"))?;
        crate::preview::read_head(Some(&sess), &path, max).await
    }
    .map_err(err)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(data))
}

// ---------- Terminal ----------

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn open_terminal(
    session_id: String,
    cols: u32,
    rows: u32,
    shell: Option<String>,
    cwd: Option<String>,
    persist_name: Option<String>,
    scrollback: Option<u32>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if session_id == LOCAL_SESSION {
        // An agent tab: a local program wired to the bridge for one connection.
        if let Some((agent, target)) = shell.as_deref().and_then(crate::local_agents::parse_shell_id) {
            let sess = state
                .sessions
                .get(target)
                .await
                .ok_or_else(|| "That connection is no longer open".to_string())?;
            let bridge = state.bridge.status().await;
            let data_dir = app_data_dir(&app).map_err(err)?;
            let saved = state.db.settings_get(crate::local_agents::START_ARGS_SETTING).ok().flatten();
            let extra = crate::local_agents::start_args(saved.as_deref(), agent);
            let launch =
                crate::local_agents::prepare(agent, sess.profile(), target, &bridge, &data_dir, &extra)
                    .map_err(err)?;
            let cwd = Some(launch.cwd.to_string_lossy().into_owned());
            return state
                .ptys
                .open_local(&launch.shell, cwd, cols, rows, app)
                .await
                .map_err(err);
        }
        let profile = crate::local_shell::resolve(shell.as_deref().unwrap_or(""));
        return state
            .ptys
            .open_local(&profile, cwd, cols, rows, app)
            .await
            .map_err(err);
    }
    let ssh = state
        .sessions
        .get_ssh(&session_id)
        .await
        .ok_or_else(|| "FTP sessions have no shell".to_string())?;
    let persist = persist_name.map(|name| crate::terminal::PersistRequest {
        name,
        scrollback: scrollback.unwrap_or(5000),
    });
    state
        .ptys
        .open(&session_id, &ssh, cols, rows, persist, app)
        .await
        .map_err(err)
}

/// Faro's tmux sessions on a connection's host (Plan 36 Phase 4): the ones a
/// restored workspace reattaches to, and any left over from earlier.
#[tauri::command]
pub async fn terminal_persist_list(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<crate::term_persist::PersistedSession>, String> {
    let ssh = state
        .sessions
        .get_ssh(&session_id)
        .await
        .ok_or_else(|| "This connection has no shell".to_string())?;
    Ok(crate::term_persist::list(&ssh).await)
}

/// End one of Faro's tmux sessions on the host.
#[tauri::command]
pub async fn terminal_persist_kill(
    session_id: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if !crate::term_persist::valid_name(&name) {
        return Err("Not a Faro session name".into());
    }
    let ssh = state
        .sessions
        .get_ssh(&session_id)
        .await
        .ok_or_else(|| "This connection has no shell".to_string())?;
    crate::term_persist::kill(&ssh, &name).await;
    Ok(())
}

/// Save a pasted clipboard image where a terminal's shell runs and return its
/// path, which the frontend types into the shell (Plan 36 Phase 3).
#[tauri::command]
pub async fn terminal_paste_image(
    session_id: String,
    data: String,
    ext: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| format!("The pasted image couldn't be read: {e}"))?;
    if session_id == LOCAL_SESSION {
        return crate::term_paste::save_local(bytes, &ext).await.map_err(err);
    }
    let ssh = state
        .sessions
        .get_ssh(&session_id)
        .await
        .ok_or_else(|| "This connection has no shell".to_string())?;
    crate::term_paste::save_remote(&ssh, bytes, &ext)
        .await
        .map_err(err)
}

/// Write text to a local file the user just picked in a save dialog (the
/// terminal's "Save output to file").
#[tauri::command]
pub async fn write_text_file(path: String, contents: String) -> Result<(), String> {
    tokio::fs::write(&path, contents)
        .await
        .map_err(|e| format!("Couldn't write {path}: {e}"))
}

/// Write base64-encoded bytes to a local file the user just picked in a save
/// dialog (the image viewer's "Save as").
#[tauri::command]
pub async fn write_base64_file(path: String, data: String) -> Result<(), String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| format!("The data couldn't be decoded: {e}"))?;
    tokio::fs::write(&path, bytes)
        .await
        .map_err(|e| format!("Couldn't write {path}: {e}"))
}

/// An open connection, for a window that has no connection list of its own
/// (a terminal window's "new tab" menu). No secrets.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSession {
    session_id: String,
    profile_id: String,
    name: String,
    protocol: serde_json::Value,
}

#[tauri::command]
pub async fn list_open_sessions(state: State<'_, AppState>) -> Result<Vec<OpenSession>, String> {
    let mut out: Vec<OpenSession> = state
        .sessions
        .open_sessions()
        .await
        .into_iter()
        .map(|(session_id, s)| {
            let p = s.profile();
            OpenSession {
                session_id,
                profile_id: p.id.clone(),
                name: p.name.clone(),
                protocol: serde_json::to_value(&p.protocol).unwrap_or_default(),
            }
        })
        .collect();
    out.sort_by_key(|a| a.name.to_lowercase());
    Ok(out)
}

/// The `--help` text of one installed AI agent.
#[tauri::command]
pub async fn local_agent_help(agent: String) -> Result<String, String> {
    crate::local_agents::help(&agent).await.map_err(err)
}

/// AI agents on this machine that can be opened against a connection.
#[tauri::command]
pub async fn list_local_agents() -> Result<Vec<crate::local_agents::LocalAgent>, String> {
    tokio::task::spawn_blocking(crate::local_agents::list)
        .await
        .map_err(err)
}

/// Shells installed on this machine, the default first (Plan 36 Phase 1).
#[tauri::command]
pub async fn list_local_shells() -> Result<Vec<crate::local_shell::LocalShell>, String> {
    tokio::task::spawn_blocking(crate::local_shell::list)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn terminal_write(
    terminal_id: String,
    data: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.ptys.write(&terminal_id, data).await.map_err(err)
}

#[tauri::command]
pub async fn terminal_resize(
    terminal_id: String,
    cols: u32,
    rows: u32,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .ptys
        .resize(&terminal_id, cols, rows)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn close_terminal(
    terminal_id: String,
    end_session: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .ptys
        .close(&terminal_id, end_session.unwrap_or(true))
        .await
        .map_err(err)
}

// ---------- Command snippets (Plan 11 Phase 4) ----------
//
// The low-friction, single-session counterpart to Fleet Skills: saved command
// lines with optional `{{variable}}` placeholders, inserted into a live shell
// with one keystroke. Backed by the `snippets` table in `faro.db`; every
// mutation returns the fresh, re-ordered list (most-used first) so the store
// stays in lockstep — the same shape the saved-commands / skills IPC uses.

#[tauri::command]
pub async fn snippet_list(
    state: State<'_, AppState>,
) -> Result<Vec<crate::db::Snippet>, String> {
    state.db.list_snippets().map_err(err)
}

#[tauri::command]
pub async fn snippet_save(
    snippet: crate::db::Snippet,
    state: State<'_, AppState>,
) -> Result<Vec<crate::db::Snippet>, String> {
    state
        .db
        .upsert_snippet(
            &snippet.id,
            &snippet.name,
            &snippet.body,
            snippet.folder.as_deref().filter(|s| !s.is_empty()),
        )
        .map_err(err)
}

#[tauri::command]
pub async fn snippet_delete(
    id: String,
    state: State<'_, AppState>,
) -> Result<Vec<crate::db::Snippet>, String> {
    state.db.delete_snippet(&id).map_err(err)
}

/// Record that a snippet's text was inserted into a shell (bumps its use count
/// so it floats up the palette ordering). Returns the re-ordered list.
#[tauri::command]
pub async fn snippet_run(
    id: String,
    state: State<'_, AppState>,
) -> Result<Vec<crate::db::Snippet>, String> {
    state.db.touch_snippet(&id).map_err(err)
}

// ---------- Transfers ----------

#[tauri::command]
pub async fn start_download(
    session_id: String,
    remote_path: String,
    local_dir: String,
    overwrite_policy: Option<OverwritePolicy>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let session = state
        .sessions
        .get(&session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;
    state
        .transfers
        .start_download(
            session,
            remote_path,
            local_dir,
            overwrite_policy.unwrap_or_default(),
            app,
        )
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn start_upload(
    session_id: String,
    local_path: String,
    remote_dir: String,
    overwrite_policy: Option<OverwritePolicy>,
    expected_fingerprint: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if let Some(expected) = expected_fingerprint {
        let manifest = crate::transfer::manifest::inventory(std::path::Path::new(&local_path)).await.map_err(err)?;
        if manifest.fingerprint != expected { return Err(format!("Upload selection changed since inventory: {local_path}")); }
    }
    let session = state
        .sessions
        .get(&session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;
    state
        .transfers
        .start_upload(
            session,
            local_path,
            remote_dir,
            overwrite_policy.unwrap_or_default(),
            app,
        )
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cancel_transfer(
    transfer_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .transfers
        .cancel(&transfer_id, &app)
        .await
        .map_err(err)
}

/// Pause a queued or running transfer (Plan 17 Phase 2). A running one parks
/// at the next chunk boundary; resume re-runs its file from byte 0.
#[tauri::command]
pub async fn transfer_pause(
    transfer_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfers.pause(&transfer_id, &app).await.map_err(err)
}

#[tauri::command]
pub async fn transfer_resume(
    transfer_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    // A row restored from an earlier run (Plan 24) resumes on its connection,
    // which the user has to have open.
    if let Some(profile_id) = state.transfers.restored_connection(&transfer_id).await {
        let Some(session) = state.sessions.find_by_profile(&profile_id).await else {
            let name = state
                .profiles
                .get(&profile_id)
                .await
                .ok()
                .flatten()
                .map(|p| p.name)
                .unwrap_or_else(|| "its connection".into());
            return Err(format!("Connect to {name} first, then resume this transfer."));
        };
        return state
            .transfers
            .resume_restored(&transfer_id, session, &app)
            .await
            .map_err(err);
    }
    state
        .transfers
        .resume(&transfer_id, &app)
        .await
        .map_err(err)
}

/// Re-enqueue a failed or canceled transfer with its original source/
/// destination (Plan 17 Phase 3). Same id — the panel row resets in place.
#[tauri::command]
pub async fn transfer_retry(
    transfer_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let profile_id = state.transfers.snapshot(&transfer_id).await.and_then(|t| t.profile_id);
    let open = match &profile_id {
        Some(id) => state.sessions.find_by_profile(id).await,
        None => None,
    };
    state.transfers.retry(&transfer_id, open, &app).await.map_err(err)
}

/// Reorder a waiting transfer in the queue FIFO (Plan 17). `direction` is
/// "up" (sooner) or "down" (later); active transfers are untouched.
#[tauri::command]
pub async fn transfer_move(
    transfer_id: String,
    direction: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .transfers
        .move_in_queue(&transfer_id, direction == "up", &app)
        .await
        .map_err(err)
}

/// Pause admission of new transfers; running ones keep going.
#[tauri::command]
pub async fn transfer_pause_all(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfers.pause_all(&app).await;
    Ok(())
}

#[tauri::command]
pub async fn transfer_resume_all(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfers.resume_all(&app).await;
    Ok(())
}

/// Turn tar-streamed folder transfers on or off (Plan 37 Phase 4).
#[tauri::command]
pub async fn transfer_set_tar_folders(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfers.set_tar_folders(enabled);
    Ok(())
}

/// Live-adjust how many transfers may run at once (1..=32).
#[tauri::command]
pub async fn transfer_set_concurrency(
    count: u32,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfers.set_concurrency(count as usize);
    Ok(())
}

/// Live-adjust the global bandwidth cap in KiB/s (0 = unlimited). Takes
/// effect on the next chunk of every active transfer (Plan 17 Phase 4).
#[tauri::command]
pub async fn transfer_set_throttle(
    kbps: u64,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfers.set_throttle_kbps(kbps);
    Ok(())
}

/// Live-adjust the delta-sync switch (Plan 23). Applies to the next transfer
/// decision; `FARO_DELTA=0` still force-disables regardless of the setting.
#[tauri::command]
pub async fn transfer_set_delta_sync(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfers.set_delta_enabled(enabled);
    Ok(())
}

/// Live-adjust how many parallel ranges/parts one file may use (Plan 24);
/// 0 = auto.
#[tauri::command]
pub async fn transfer_set_segments(
    count: u32,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .transfers
        .set_segments((count > 0).then_some(count as usize));
    Ok(())
}

/// Live-adjust checksum verification of finished transfers (Plan 24).
#[tauri::command]
pub async fn transfer_set_verify(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfers.set_verify(enabled);
    Ok(())
}

/// Queue snapshot for the panel's initial load (waiting FIFO + pause-all +
/// concurrency + throttle).
#[tauri::command]
pub async fn transfer_queue_state(
    state: State<'_, AppState>,
) -> Result<crate::transfer::QueueState, String> {
    Ok(state.transfers.queue_state().await)
}

#[tauri::command]
pub async fn list_transfers(
    state: State<'_, AppState>,
) -> Result<Vec<Transfer>, String> {
    Ok(state.transfers.list().await)
}

#[tauri::command]
pub async fn transfer_forget_finished(
    transfer_ids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfers.forget_finished(&transfer_ids).await;
    Ok(())
}

#[tauri::command]
pub async fn start_directory_download(
    session_id: String,
    remote_dir: String,
    local_dir: String,
    overwrite_policy: Option<OverwritePolicy>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let session = state
        .sessions
        .get(&session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;
    state
        .transfers
        .start_directory_download(
            session,
            remote_dir,
            local_dir,
            overwrite_policy.unwrap_or_default(),
            app,
        )
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn inspect_upload_paths(paths: Vec<String>) -> Result<Vec<serde_json::Value>, String> {
    let mut items = Vec::new();
    let mut names = std::collections::HashSet::new();
    for path in paths {
        let local = std::path::PathBuf::from(&path);
        let name = local.file_name().and_then(|n| n.to_str())
            .ok_or_else(|| format!("Invalid upload name: {path}"))?;
        if !names.insert(name.to_lowercase()) {
            return Err(format!("Selection contains conflicting destination names: {name}"));
        }
        let manifest = crate::transfer::manifest::inventory(&local).await.map_err(err)?;
        let directory = !manifest.directories.is_empty();
        let directories: Vec<String> = manifest.directories.iter().map(|p| {
            p.strip_prefix(local.parent().unwrap_or_else(|| std::path::Path::new("")))
                .unwrap_or(p).to_string_lossy().replace('\\', "/")
        }).collect();
        items.push(serde_json::json!({ "path": path,
            "kind": if directory { "directory" } else { "file" },
            "files": manifest.files.len(), "directories": manifest.directories.len(),
            "size": manifest.bytes, "fingerprint": manifest.fingerprint, "directoryPaths": directories }));
    }
    Ok(items)
}

#[tauri::command]
pub async fn verify_upload_directories(
    session_id: String,
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let fs = fs_for(&session_id, &state).await?;
    if !fs.capabilities().has_directories && !paths.is_empty() {
        return Err("This backend cannot verify physical directories, including empty folders".into());
    }
    for path in paths {
        fs.list_dir(&path).await.map_err(|e| format!("Directory verification failed: {path}: {e:#}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn start_directory_upload(
    session_id: String,
    local_dir: String,
    remote_dir: String,
    overwrite_policy: Option<OverwritePolicy>,
    expected_fingerprint: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let session = state
        .sessions
        .get(&session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;
    state
        .transfers
        .start_directory_upload_checked(
            session,
            local_dir,
            remote_dir,
            overwrite_policy.unwrap_or_default(),
            app,
            expected_fingerprint.as_deref(),
        )
        .await
        .map_err(err)
}

// ---------- File ops (rename, delete, mkdir, chmod) ----------
//
// Polymorphic dispatch on session type. The UI doesn't need to know whether
// it's talking to SFTP or FTP — RemoteFs hides that.

async fn fs_for(
    session_id: &str,
    state: &AppState,
) -> Result<Box<dyn RemoteFs>, String> {
    if session_id == LOCAL_SESSION {
        return Ok(Box::new(crate::remotefs::local::LocalFs));
    }
    let session = state
        .sessions
        .get(session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;
    Ok(fs_for_session(&session))
}

/// `fs_for` for other subsystems (e.g. the disk-usage scanner) that resolve a
/// `RemoteFs` from a session id — same `local`-aware dispatch, exported.
pub async fn fs_for_public(
    session_id: &str,
    state: &AppState,
) -> Result<Box<dyn RemoteFs>, String> {
    fs_for(session_id, state).await
}

pub fn fs_for_session(session: &Session) -> Box<dyn RemoteFs> {
    match session {
        Session::Ssh(ssh) => Box::new(crate::remotefs::sftp::SftpFs::new(ssh.clone())),
        Session::Ftp(ftp) => Box::new(crate::remotefs::ftp::FtpFs::new(ftp.clone())),
        Session::Object(obj) => {
            Box::new(crate::remotefs::object::ObjectFs::new(obj.clone()))
        }
        Session::Webdav(dav) => Box::new(crate::remotefs::webdav::WebdavFs::new(dav.clone())),
        Session::Http(http) => Box::new(crate::remotefs::http::HttpFs::new(http.clone())),
        Session::Dropbox(dbx) => Box::new(crate::remotefs::dropbox::DropboxFs::new(dbx.clone())),
        Session::OneDrive(od) => Box::new(crate::remotefs::onedrive::OneDriveFs::new(od.clone())),
        Session::GDrive(gd) => Box::new(crate::remotefs::gdrive::GDriveFs::new(gd.clone())),
        Session::Box(bx) => Box::new(crate::remotefs::boxdrive::BoxFs::new(bx.clone())),
        Session::Shopify(sh) => Box::new(crate::remotefs::shopify::ShopifyFs::new(sh.clone())),
        Session::HubSpot(hs) => Box::new(crate::remotefs::hubspot::HubSpotFs::new(hs.clone())),
        Session::Dynamics(dynm) => Box::new(crate::remotefs::dynamics::DynamicsFs::new(dynm.clone())),
        Session::WordPress(wp) => Box::new(crate::remotefs::wordpress::WordPressFs::new(wp.clone())),
        Session::Agent(agent) => Box::new(crate::remotefs::agent::AgentFs::new(agent.clone())),
    }
}

#[tauri::command]
pub async fn rename_path(
    session_id: String,
    from: String,
    to: String,
    no_replace: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), FaroError> {
    let fs = fs_for(&session_id, &state).await?;
    // Undo / redo (Plan 38) must never replace whatever now sits at `to`.
    if no_replace.unwrap_or(false) {
        // Local `rename_no_replace` publishes through a hard link, which only
        // works for files. A folder: refuse a taken name, then rename.
        if session_id == LOCAL_SESSION && tokio::fs::symlink_metadata(&from).await.map(|m| m.is_dir()).unwrap_or(false) {
            if tokio::fs::symlink_metadata(&to).await.is_ok() {
                return Err(FaroError::new(crate::error::ErrorKind::Conflict, format!("{to} already exists")));
            }
            return fs.rename(&from, &to).await.map_err(FaroError::from);
        }
        return fs.rename_no_replace(&from, &to).await.map_err(FaroError::from);
    }
    fs.rename(&from, &to).await.map_err(FaroError::from)
}

/// Move local paths to the Recycle Bin / Trash (Plan 38). Each path is handled
/// on its own; see `trash::TrashOutcome`.
#[tauri::command]
pub async fn trash_paths(
    session_id: String,
    paths: Vec<String>,
) -> Result<Vec<crate::trash::TrashOutcome>, FaroError> {
    if session_id != LOCAL_SESSION {
        return Err(FaroError::new(
            crate::error::ErrorKind::Unsupported,
            "Only files on this computer can go to the trash",
        ));
    }
    tokio::task::spawn_blocking(move || crate::trash::trash_paths_blocking(&paths))
        .await
        .map_err(|e| FaroError::other(e.to_string()))
}

/// Put items trashed by `trash_paths` back (undo). Never overwrites.
#[tauri::command]
pub async fn restore_trashed(tokens: Vec<String>) -> Result<Vec<crate::trash::RestoreOutcome>, FaroError> {
    tokio::task::spawn_blocking(move || crate::trash::restore_blocking(&tokens))
        .await
        .map_err(|e| FaroError::other(e.to_string()))
}

#[tauri::command]
pub async fn delete_path(
    session_id: String,
    path: String,
    recursive: bool,
    state: State<'_, AppState>,
) -> Result<(), FaroError> {
    let fs = fs_for(&session_id, &state).await?;
    fs.delete(&path, recursive).await.map_err(FaroError::from)
}

#[tauri::command]
pub async fn create_directory(
    session_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<(), FaroError> {
    let fs = fs_for(&session_id, &state).await?;
    fs.create_dir(&path).await.map_err(FaroError::from)
}

#[tauri::command]
pub async fn chmod_path(
    session_id: String,
    path: String,
    mode: u32,
    state: State<'_, AppState>,
) -> Result<(), FaroError> {
    let fs = fs_for(&session_id, &state).await?;
    fs.chmod(&path, mode).await.map_err(FaroError::from)
}

// ---------- Duplicate ----------

// POSIX single-quote a string so it survives spaces / shell metacharacters when
// interpolated into a remote command. `'` is closed, escaped, and reopened.
use crate::scp::quote_path as sh_quote;

/// Split a POSIX path into (parent, last-component). "/foo" → ("", "foo"),
/// "/a/b" → ("/a", "b"), "rel" → (".", "rel").
fn split_remote(path: &str) -> (&str, &str) {
    match path.rfind('/') {
        Some(0) => ("", &path[1..]),
        Some(i) => (&path[..i], &path[i + 1..]),
        None => (".", path),
    }
}

/// "foo.txt" + 1 → "foo copy.txt"; + 2 → "foo copy 2.txt". The extension (a dot
/// that isn't the leading char) is preserved; dotfiles / extension-less names
/// just get the suffix appended.
fn copy_name(name: &str, n: usize) -> String {
    let suffix = if n <= 1 {
        " copy".to_string()
    } else {
        format!(" copy {n}")
    };
    match name.rfind('.') {
        Some(i) if i > 0 => format!("{}{}{}", &name[..i], suffix, &name[i..]),
        _ => format!("{name}{suffix}"),
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&entry.path(), &to)?;
        } else {
            std::fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

/// `cp` line for `duplicate_ssh`. A symlink to a directory is copied as the
/// folder it points at (`cp -aH` follows the command-line link and keeps links
/// inside the tree). A file link or a broken link is copied as itself.
fn duplicate_remote_command(src: &str, dst: &str) -> String {
    let src_q = sh_quote(src);
    let dst_q = sh_quote(dst);
    format!(
        "if test -L {src_q} && test -d {src_q}; then cp -aH -- {src_q} {dst_q}; else cp -a -- {src_q} {dst_q}; fi"
    )
}

pub(crate) fn duplicate_local(path: &str) -> Result<String, String> {
    let src = Path::new(path);
    if !src.exists() {
        return Err(format!("{path} does not exist"));
    }
    let parent = src
        .parent()
        .ok_or_else(|| "can't duplicate this path".to_string())?;
    let name = src
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "invalid file name".to_string())?;

    let mut n = 1;
    let mut dst = parent.join(copy_name(name, n));
    while dst.exists() {
        n += 1;
        if n > 1000 {
            return Err("too many copies already exist".into());
        }
        dst = parent.join(copy_name(name, n));
    }

    if src.is_dir() {
        copy_dir_recursive(src, &dst).map_err(err)?;
    } else {
        std::fs::copy(src, &dst).map_err(err)?;
    }
    Ok(dst.to_string_lossy().into_owned())
}

pub(crate) async fn duplicate_ssh(ssh: &Arc<SshSession>, path: &str) -> Result<String, String> {
    let path = path.trim_end_matches('/');
    let (parent, name) = split_remote(path);
    let mut n = 1;
    let dst = loop {
        let cand = format!("{parent}/{}", copy_name(name, n));
        let probe = ssh
            .exec(&format!("test -e {}", sh_quote(&cand)))
            .await
            .map_err(err)?;
        if probe.exit_code != Some(0) {
            break cand; // doesn't exist yet
        }
        n += 1;
        if n > 1000 {
            return Err("too many copies already exist".into());
        }
    };
    let out = ssh
        .exec(&duplicate_remote_command(path, &dst))
        .await
        .map_err(err)?;
    if out.exit_code != Some(0) {
        let msg = out.stderr.trim();
        return Err(if msg.is_empty() {
            "copy failed".into()
        } else {
            format!("copy failed: {msg}")
        });
    }
    Ok(dst)
}

/// Copy a file/folder next to the original under a free "… copy" name. Local
/// uses a filesystem copy; SSH uses `cp -a` server-side. FTP/object stores have
/// no copy primitive, so they're refused.
#[tauri::command]
pub async fn duplicate_path(
    session_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if session_id == LOCAL_SESSION {
        return duplicate_local(&path);
    }
    let session = state
        .sessions
        .get(&session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;
    match &*session {
        Session::Ssh(ssh) => duplicate_ssh(ssh, &path).await,
        _ => Err("Duplicate isn't supported on this connection yet".into()),
    }
}

/// Whether `path` is `ancestor` or anything below it, by whole segments:
/// `/users-archive` is not inside `/users`. Windows-style paths (drive letter
/// or UNC) accept either separator and compare without case.
fn is_same_or_inside(path: &str, ancestor: &str) -> bool {
    let windows = |p: &str| {
        p.starts_with("\\\\") || (p.len() >= 2 && p.as_bytes()[1] == b':' && p.as_bytes()[0].is_ascii_alphabetic())
    };
    let win = windows(path) || windows(ancestor);
    let parts = |p: &str| -> Vec<String> {
        let split: Vec<&str> = if win {
            p.split(['/', '\\']).collect()
        } else {
            p.split('/').collect()
        };
        split
            .into_iter()
            .filter(|s| !s.is_empty() && *s != ".")
            .map(|s| if win { s.to_lowercase() } else { s.to_string() })
            .collect()
    };
    let (p, a) = (parts(path), parts(ancestor));
    // A relative path and an absolute one never nest.
    if !win && path.starts_with('/') != ancestor.starts_with('/') {
        return false;
    }
    p.len() >= a.len() && p[..a.len()] == a[..]
}

/// Refuse a copy that would overwrite or nest a folder inside itself.
fn copy_guard(from: &str, to: &str) -> Result<(), String> {
    if is_same_or_inside(to, from) {
        return Err("Can't copy a folder into itself.".into());
    }
    Ok(())
}

pub(crate) fn copy_local(from: &str, to: &str) -> Result<(), String> {
    copy_guard(from, to)?;
    let src = Path::new(from);
    let dst = Path::new(to);
    let meta = std::fs::symlink_metadata(src).map_err(|e| format!("{from}: {e}"))?;
    // symlink_metadata: a dangling link still "exists" here, so it's never
    // replaced.
    if std::fs::symlink_metadata(dst).is_ok() {
        return Err(format!("{to} already exists"));
    }
    if meta.is_dir() || (meta.file_type().is_symlink() && src.is_dir()) {
        copy_dir_recursive(src, dst).map_err(err)
    } else {
        std::fs::copy(src, dst).map(|_| ()).map_err(err)
    }
}

pub(crate) async fn copy_ssh(ssh: &Arc<SshSession>, from: &str, to: &str) -> Result<(), String> {
    copy_guard(from, to)?;
    let from = from.trim_end_matches('/');
    let to = to.trim_end_matches('/');
    let probe = ssh.exec(&format!("test -e {} || test -L {}", sh_quote(to), sh_quote(to))).await.map_err(err)?;
    if probe.exit_code == Some(0) {
        return Err(format!("{to} already exists"));
    }
    let out = ssh.exec(&duplicate_remote_command(from, to)).await.map_err(err)?;
    if out.exit_code != Some(0) {
        let msg = out.stderr.trim();
        return Err(if msg.is_empty() { "copy failed".into() } else { format!("copy failed: {msg}") });
    }
    Ok(())
}

/// Copy a file/folder to exactly `to` on the same connection (Paste after
/// Copy; the pane has already picked a free name). Local disk or `cp -a` over
/// SSH. Other backends have no cheap server-side copy, so the pane offers a
/// cross-pane transfer instead.
#[tauri::command]
pub async fn copy_path(
    session_id: String,
    from: String,
    to: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if session_id == LOCAL_SESSION {
        return tokio::task::spawn_blocking(move || copy_local(&from, &to))
            .await
            .map_err(err)?;
    }
    let session = state
        .sessions
        .get(&session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;
    match &*session {
        Session::Ssh(ssh) => copy_ssh(ssh, &from, &to).await,
        _ => Err("This connection can't copy files in place. Paste them into the other pane to transfer them.".into()),
    }
}

// ---------- Server-side archive + download ----------

/// Archive a remote directory on the server (a single `tar`/`zip` command) and
/// download the resulting file — far cheaper than walking the tree and pulling
/// each file. The temp archive lives in a unique `/tmp` dir so the downloaded
/// file keeps a friendly name (`<folder>.tar.gz`); it's removed once the
/// transfer settles. SSH/SFTP only.
#[tauri::command]
pub async fn start_archive_download(
    session_id: String,
    remote_path: String,
    format: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let ssh = state
        .sessions
        .get_ssh(&session_id)
        .await
        .ok_or_else(|| "Archiving requires an SSH/SFTP connection".to_string())?;
    let session = state
        .sessions
        .get(&session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;

    let folder = remote_path.trim_end_matches('/');
    if folder.is_empty() {
        return Err("Can't archive the filesystem root".into());
    }
    let (parent, base) = split_remote(folder);
    let parent = if parent.is_empty() { "/" } else { parent };

    let is_zip = format == "zip";
    let ext = if is_zip { "zip" } else { "tar.gz" };
    let tmp_dir = format!("/tmp/faro-archive-{}", Uuid::new_v4());
    let tmp = format!("{tmp_dir}/{base}.{ext}");

    // `cd parent` (zip) / `-C parent` (tar) so paths inside the archive are
    // relative to the folder, not absolute.
    let build = if is_zip {
        format!(
            "mkdir -p {dir} && cd {p} && zip -r -q {out} {b}",
            dir = sh_quote(&tmp_dir),
            p = sh_quote(parent),
            out = sh_quote(&tmp),
            b = sh_quote(&format!("./{base}")),
        )
    } else {
        format!(
            "mkdir -p {dir} && tar -czf {out} -C {p} -- {b}",
            dir = sh_quote(&tmp_dir),
            out = sh_quote(&tmp),
            p = sh_quote(parent),
            b = sh_quote(base),
        )
    };

    let out = ssh.exec(&build).await.map_err(err)?;
    if out.exit_code != Some(0) {
        let _ = ssh.exec(&format!("rm -rf {}", sh_quote(&tmp_dir))).await;
        let stderr = out.stderr.trim();
        let hint = if is_zip
            && (stderr.contains("not found") || stderr.contains("command not found"))
        {
            "  (the `zip` command may not be installed on the server — try .tar.gz)"
        } else {
            ""
        };
        return Err(format!(
            "Archive failed: {}{}",
            if stderr.is_empty() {
                "non-zero exit"
            } else {
                stderr
            },
            hint
        ));
    }

    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(err)?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    let local_dir = dir.to_string_lossy().into_owned();

    let id = state
        .transfers
        .start_download(session, tmp.clone(), local_dir, OverwritePolicy::Rename, app)
        .await
        .map_err(err)?;

    // Poll the transfer; once it settles, delete the server-side temp dir.
    let transfers = Arc::clone(&state.transfers);
    let ssh_cleanup = Arc::clone(&ssh);
    let tmp_dir_cleanup = tmp_dir.clone();
    let id_cleanup = id.clone();
    tokio::spawn(async move {
        for _ in 0..14_400u32 {
            tokio::time::sleep(Duration::from_millis(500)).await;
            match transfers.snapshot(&id_cleanup).await {
                Some(t) => {
                    if matches!(
                        t.status,
                        TransferStatus::Done
                            | TransferStatus::Error
                            | TransferStatus::Skipped
                            | TransferStatus::Canceled
                    ) {
                        break;
                    }
                }
                None => break,
            }
        }
        let _ = ssh_cleanup
            .exec(&format!("rm -rf {}", sh_quote(&tmp_dir_cleanup)))
            .await;
    });

    Ok(id)
}

// ---------- Compress / extract / ownership (issue #62) ----------

use crate::archive_ops::{self, ArchiveKind, CompressFormat, Ownership};

/// A plain file name for the new archive — no separators, no `..`.
fn check_archive_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
        return Err(format!("\"{name}\" isn't a valid file name"));
    }
    Ok(name)
}

fn archive_kind(path: &str) -> Result<(ArchiveKind, String), String> {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    archive_ops::detect(name)
        .map(|(kind, stem)| (kind, stem.to_string()))
        .ok_or_else(|| format!("{name} isn't an archive Faro can extract"))
}

async fn ssh_run(ssh: &SshSession, command: &str, verb: &str) -> Result<(), String> {
    let out = ssh.exec(command).await.map_err(err)?;
    if out.exit_code != Some(0) {
        return Err(archive_ops::archive_error(&out.stderr, verb));
    }
    Ok(())
}

/// Compress sibling items into a new archive in their folder. SSH runs
/// `tar`/`zip`/`7z` on the server; local uses the zip/tar crates. Returns the
/// archive's path.
#[tauri::command]
pub async fn compress_paths(
    session_id: String,
    paths: Vec<String>,
    archive_name: String,
    format: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let format = CompressFormat::parse(&format).map_err(err)?;
    let archive_name = check_archive_name(&archive_name)?;
    if paths.is_empty() {
        return Err("Nothing selected to compress".into());
    }

    if session_id == LOCAL_SESSION {
        let sources: Vec<std::path::PathBuf> = paths.iter().map(Into::into).collect();
        let parent = sources[0]
            .parent()
            .ok_or_else(|| "Can't compress a drive root".to_string())?
            .to_path_buf();
        if sources.iter().any(|s| s.parent() != Some(parent.as_path())) {
            return Err("Compress items from one folder at a time".into());
        }
        let out = parent.join(archive_name);
        let out_clone = out.clone();
        tokio::task::spawn_blocking(move || archive_ops::local_compress(&sources, &out_clone, format))
            .await
            .map_err(err)?
            .map_err(err)?;
        return Ok(out.to_string_lossy().into_owned());
    }

    let ssh = state
        .sessions
        .get_ssh(&session_id)
        .await
        .ok_or_else(|| "Compressing needs an SSH/SFTP connection".to_string())?;
    let mut parent = None;
    let mut names = Vec::with_capacity(paths.len());
    for p in &paths {
        let (dir, name) = split_remote(p.trim_end_matches('/'));
        if name.is_empty() {
            return Err("Can't compress the filesystem root".into());
        }
        if *parent.get_or_insert(dir) != dir {
            return Err("Compress items from one folder at a time".into());
        }
        names.push(name.to_string());
    }
    let parent = match parent.unwrap_or("/") {
        "" => "/",
        p => p,
    };
    let out = format!("{}/{archive_name}", parent.trim_end_matches('/'));
    ssh_run(
        &ssh,
        &archive_ops::remote_compress_command(parent, &names, &out, format),
        "Compress",
    )
    .await?;
    Ok(out)
}

/// Extract an archive. `destination: None` extracts into a new folder named
/// after the archive (made unique); otherwise into that folder, created if
/// missing. Existing files are never overwritten. Returns the destination.
#[tauri::command]
pub async fn extract_archive(
    session_id: String,
    path: String,
    destination: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let (kind, stem) = archive_kind(&path)?;

    if session_id == LOCAL_SESSION {
        let archive = std::path::PathBuf::from(&path);
        let dest = match destination {
            Some(d) => std::path::PathBuf::from(d),
            None => {
                let parent = archive.parent().ok_or_else(|| "invalid archive path".to_string())?;
                (1..=1000)
                    .map(|n| parent.join(archive_ops::fresh_folder_name(&stem, n)))
                    .find(|p| !p.exists())
                    .ok_or_else(|| "too many folders with that name already exist".to_string())?
            }
        };
        let dest_clone = dest.clone();
        tokio::task::spawn_blocking(move || archive_ops::local_extract(&archive, &dest_clone, kind))
            .await
            .map_err(err)?
            .map_err(err)?;
        return Ok(dest.to_string_lossy().into_owned());
    }

    let ssh = state
        .sessions
        .get_ssh(&session_id)
        .await
        .ok_or_else(|| "Extracting needs an SSH/SFTP connection".to_string())?;
    let dest = match destination {
        Some(d) => d,
        None => {
            let (parent, _) = split_remote(path.trim_end_matches('/'));
            let mut n = 1;
            loop {
                let cand = format!("{parent}/{}", archive_ops::fresh_folder_name(&stem, n));
                let probe = ssh.exec(&format!("test -e {}", sh_quote(&cand))).await.map_err(err)?;
                if probe.exit_code != Some(0) {
                    break cand;
                }
                n += 1;
                if n > 1000 {
                    return Err("too many folders with that name already exist".into());
                }
            }
        }
    };
    ssh_run(&ssh, &archive_ops::remote_extract_command(&path, &dest, kind), "Extract").await?;
    Ok(dest)
}

/// Owner and group names of an item (for the Properties sheet).
#[tauri::command]
pub async fn path_ownership(
    session_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<Ownership, String> {
    if session_id == LOCAL_SESSION {
        return archive_ops::local_ownership(Path::new(&path)).map_err(err);
    }
    let ssh = state
        .sessions
        .get_ssh(&session_id)
        .await
        .ok_or_else(|| "Owner and group need an SSH/SFTP connection".to_string())?;
    let out = ssh
        .exec(&archive_ops::remote_ownership_command(&path))
        .await
        .map_err(err)?;
    archive_ops::parse_ownership(&out.stdout).map_err(err)
}

/// Change owner and/or group (empty leaves it alone), optionally recursively.
#[tauri::command]
pub async fn chown_path(
    session_id: String,
    path: String,
    owner: String,
    group: String,
    recursive: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let spec = archive_ops::chown_spec(&owner, &group).map_err(err)?;
    if session_id == LOCAL_SESSION {
        return archive_ops::local_chown(Path::new(&path), &spec, recursive).map_err(err);
    }
    let ssh = state
        .sessions
        .get_ssh(&session_id)
        .await
        .ok_or_else(|| "Changing the owner needs an SSH/SFTP connection".to_string())?;
    let out = ssh
        .exec(&archive_ops::remote_chown_command(&path, &spec, recursive))
        .await
        .map_err(err)?;
    if out.exit_code != Some(0) {
        return Err(archive_ops::chown_error(&out.stderr));
    }
    Ok(())
}

// ---------- Importers (OpenSSH config, FileZilla, PuTTY) ----------

use crate::importers::{self, ProfilePreview};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImporterPaths {
    pub openssh: Option<String>,
    pub filezilla: Option<String>,
    pub putty: Option<String>,
    /// Whether the default files exist. A missing one is normal (no
    /// `~/.ssh/config` yet, FileZilla never installed), so the UI shows an
    /// empty state instead of a read error.
    pub openssh_exists: bool,
    pub filezilla_exists: bool,
}

#[tauri::command]
pub fn importer_default_paths() -> ImporterPaths {
    let openssh = importers::openssh::default_path();
    let filezilla = importers::filezilla::default_path();
    ImporterPaths {
        openssh_exists: openssh.as_ref().is_some_and(|p| p.is_file()),
        filezilla_exists: filezilla.as_ref().is_some_and(|p| p.is_file()),
        openssh: openssh.map(|p| p.display().to_string()),
        filezilla: filezilla.map(|p| p.display().to_string()),
        putty: importers::putty::default_path().map(|p| p.display().to_string()),
    }
}

/// Previews with any existing connection they'd duplicate marked.
async fn with_conflicts(
    mut previews: Vec<ProfilePreview>,
    state: &State<'_, AppState>,
) -> Result<Vec<ProfilePreview>, String> {
    let existing = state.profiles.list().await.map_err(err)?;
    importers::mark_conflicts(&mut previews, &existing);
    Ok(previews)
}

#[tauri::command]
pub async fn import_openssh(
    path: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<ProfilePreview>, String> {
    let path = path
        .map(std::path::PathBuf::from)
        .or_else(importers::openssh::default_path)
        .ok_or_else(|| "could not determine ~/.ssh/config location".to_string())?;
    with_conflicts(importers::openssh::parse_file(&path).map_err(err)?, &state).await
}

#[tauri::command]
pub async fn import_filezilla(
    path: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<ProfilePreview>, String> {
    let path = path
        .map(std::path::PathBuf::from)
        .or_else(importers::filezilla::default_path)
        .ok_or_else(|| "could not determine FileZilla sitemanager.xml location".to_string())?;
    with_conflicts(importers::filezilla::parse_file(&path).map_err(err)?, &state).await
}

#[tauri::command]
pub async fn import_putty(state: State<'_, AppState>) -> Result<Vec<ProfilePreview>, String> {
    with_conflicts(importers::putty::parse_default().map_err(err)?, &state).await
}

/// A `.faro` file read for the Import dialog. `previews` is absent while an
/// encrypted file waits for its passphrase.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaroImport {
    pub encrypted: bool,
    pub secrets: bool,
    pub previews: Option<Vec<ProfilePreview>>,
}

#[tauri::command]
pub async fn import_faro_file(
    path: String,
    passphrase: Option<String>,
    state: State<'_, AppState>,
) -> Result<FaroImport, String> {
    let path = std::path::PathBuf::from(path);
    let bytes = std::fs::read(&path).map_err(|e| format!("Couldn't read {}: {e}", path.display()))?;
    let encrypted = crate::faro_file::is_encrypted(&bytes);
    let passphrase = passphrase.filter(|p| !p.is_empty());
    if encrypted && passphrase.is_none() {
        return Ok(FaroImport { encrypted, secrets: true, previews: None });
    }
    // Argon2 takes a moment; keep it off the async runtime.
    let file = tauri::async_runtime::spawn_blocking(move || crate::faro_file::decode(&bytes, passphrase.as_deref()))
        .await
        .map_err(err)?
        .map_err(err)?;
    let secrets = file.secrets;
    let previews = with_conflicts(crate::faro_file::previews(file), &state).await?;
    Ok(FaroImport { encrypted, secrets, previews: Some(previews) })
}

/// A connection the Import dialog saved, and what it still lacks.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedConnection {
    pub id: String,
    pub name: String,
    pub needs: Vec<String>,
}

/// What a saved connection still lacks, looking at this machine's keychain
/// and key files.
fn missing_setup(profile: &ConnectionProfile) -> Vec<String> {
    use crate::credentials::has_secret;
    let stored = match &profile.auth {
        AuthMethod::KeyRef { key_ref } => has_secret(key_ref),
        _ => {
            // Cloud drives keep a token per profile; Shopify, HubSpot,
            // WordPress and a Dynamics client login keep a key.
            has_secret(&format!("{}:{}", profile.protocol, profile.id))
                || crate::session::oauth_token_service(&profile.protocol).is_some_and(|service| {
                    matches!(crate::credentials::keychain_get(service, &profile.id), Ok(Some(_)))
                })
        }
    };
    crate::faro_file::setup_needs(profile, stored)
}

/// What each of these connections still lacks, after one was edited.
#[tauri::command]
pub async fn connection_needs(
    ids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    let mut out = std::collections::HashMap::new();
    for id in ids {
        if let Some(profile) = state.profiles.get(&id).await.map_err(err)? {
            out.insert(id, missing_setup(&profile));
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn save_imported_profiles(
    previews: Vec<ProfilePreview>,
    state: State<'_, AppState>,
) -> Result<Vec<ImportedConnection>, String> {
    let existing = state.profiles.list().await.map_err(err)?;
    let profiles = crate::importers::into_profiles_with_keys(previews, &existing);
    let mut saved = Vec::with_capacity(profiles.len());
    for (mut profile, key) in profiles {
        // A keychain-held key from an encrypted `.faro` file goes back into
        // this machine's keychain, under the new profile's id.
        if let Some(pem) = key.filter(|_| matches!(profile.auth, AuthMethod::KeyRef { .. })) {
            let key_ref = format!("{}{}", crate::grant::GRANT_KEY_PREFIX, profile.id);
            crate::credentials::set_secret(&key_ref, &pem).map_err(err)?;
            state.db.record_keychain(crate::credentials::SERVICE, &key_ref).map_err(err)?;
            profile.auth = AuthMethod::KeyRef { key_ref };
        }
        if state.profiles.keychain_enabled() {
            crate::profiles::sync_profile_secret(&profile, &state.db, false).map_err(err)?;
        }
        saved.push(ImportedConnection {
            id: profile.id.clone(),
            name: profile.name.clone(),
            needs: missing_setup(&profile),
        });
        state.profiles.upsert(profile).await.map_err(err)?;
    }
    Ok(saved)
}

/// Write the connections `ids` (and the jump hosts they go through) to
/// `path`: a `.faro` file (`format = "faro"`), encrypted with `passphrase`
/// when `include_secrets`, or an OpenSSH config (`format = "openssh"`).
#[tauri::command]
pub async fn export_connections(
    ids: Vec<String>,
    path: String,
    format: String,
    include_secrets: bool,
    passphrase: Option<String>,
    state: State<'_, AppState>,
) -> Result<crate::faro_file::ExportSummary, String> {
    let all = state.profiles.exportable().await.map_err(err)?;
    let path = std::path::PathBuf::from(path);
    let (bytes, summary) = match format.as_str() {
        "openssh" => {
            let (text, summary) = crate::faro_file::to_openssh_config(&all, &ids);
            (text.into_bytes(), summary)
        }
        "faro" => {
            let (file, summary) = crate::faro_file::build(&all, &ids, include_secrets, |key_ref| {
                crate::credentials::get_secret(key_ref).ok().flatten()
            });
            let bytes = tauri::async_runtime::spawn_blocking(move || {
                crate::faro_file::encode(&file, passphrase.as_deref())
            })
            .await
            .map_err(err)?
            .map_err(err)?;
            (bytes, summary)
        }
        other => return Err(format!("unknown export format '{other}'")),
    };
    if summary.connections == 0 {
        return Err("None of these connections can be exported in this format.".into());
    }
    crate::fsutil::write_atomic(&path, &bytes).map_err(|e| format!("Couldn't write {}: {e:#}", path.display()))?;
    Ok(summary)
}

// ---------- Sync ----------

use crate::sync::{self, SyncDirection, SyncPlan, SyncStrategy};

#[tauri::command]
pub async fn sync_plan(
    session_id: String,
    local_path: String,
    remote_path: String,
    direction: SyncDirection,
    strategy: SyncStrategy,
    state: State<'_, AppState>,
) -> Result<SyncPlan, String> {
    let local_fs: Box<dyn RemoteFs> = Box::new(crate::remotefs::local::LocalFs);
    let remote_fs = fs_for(&session_id, &state).await?;
    let session = state.sessions.get(&session_id).await.ok_or("Session not found")?;
    sync::journal::recover(local_fs.as_ref(), "local", &local_path).await.map_err(err)?;
    sync::journal::recover(remote_fs.as_ref(), &sync::recovery::destination_key(session.profile(), false), &remote_path).await.map_err(err)?;
    sync::plan(
        local_fs.as_ref(),
        remote_fs.as_ref(),
        &local_path,
        &remote_path,
        direction,
        strategy,
    )
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn sync_execute(
    session_id: String,
    plan: SyncPlan,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let session = state
        .sessions
        .get(&session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;
    let origin = sync::SyncOrigin::manual(&plan);
    execute_sync_plan(session, plan, Some(&origin), &state.transfers, &app)
        .await
        .map_err(err)
}

/// Queue a sync plan's copies through the transfer engine (overwriting the
/// destination — the user confirmed the plan), then apply its Mirror deletes.
/// Shared by the `sync_execute` Tauri command and the Agent Bridge's
/// `faro_sync`, so both paths behave identically.
pub(crate) async fn execute_sync_plan(
    session: Arc<Session>,
    plan: SyncPlan,
    origin: Option<&sync::SyncOrigin>,
    transfers: &Arc<crate::transfer::TransferManager>,
    app: &AppHandle,
) -> anyhow::Result<Vec<String>> {
    let local_fs: Box<dyn RemoteFs> = Box::new(crate::remotefs::local::LocalFs);
    let remote_fs = fs_for_session(&session);

    let destination_fs: &dyn RemoteFs = match plan.direction {
        SyncDirection::LocalToRemote => remote_fs.as_ref(),
        SyncDirection::RemoteToLocal => local_fs.as_ref(),
    };
    crate::sync::journal::recover(destination_fs, &crate::sync::recovery::destination_key(session.profile(), matches!(plan.direction, SyncDirection::RemoteToLocal)), crate::sync::recovery::destination_root(&plan)).await?;
    crate::sync::recovery::validate_plan(destination_fs, &plan).await?;
    let recovery_root = crate::sync::recovery::destination_root(&plan).to_string();
    let recovery_batch = crate::sync::recovery::new_batch();
    let mut ids = Vec::new();
    let policy = crate::transfer::OverwritePolicy::Overwrite;

    for directory in &plan.directories {
        match plan.direction {
            SyncDirection::LocalToRemote => remote_fs.create_dir(directory).await?,
            SyncDirection::RemoteToLocal => tokio::fs::create_dir_all(directory).await?,
        }
    }

    for copy in plan.copies {
        if let Some(previous) = &copy.destination_state {
            let stage = crate::sync::recovery::StagedReplacement {
                destination_key: Some(crate::sync::recovery::destination_key(session.profile(), matches!(plan.direction, SyncDirection::RemoteToLocal))),
                root: recovery_root.clone(), batch: crate::sync::recovery::new_batch(),
                relative: copy.relative.clone(), expected: previous.clone(), size: copy.size,
            };
            ids.push(transfers.start_sync_replacement(session.clone(), copy, plan.direction,
                stage, origin, app.clone()).await?);
            continue;
        } else {
            crate::sync::recovery::check_missing(destination_fs, &recovery_root, &copy.relative).await?;
        }
        let dest_parent = parent_of(&copy.destination_path);
        let id = match plan.direction {
            SyncDirection::LocalToRemote => {
                transfers
                    .start_upload(
                        session.clone(),
                        copy.source_path,
                        dest_parent,
                        policy,
                        app.clone(),
                    )
                    .await?
            }
            SyncDirection::RemoteToLocal => {
                transfers
                    .start_download(
                        session.clone(),
                        copy.source_path,
                        dest_parent,
                        policy,
                        app.clone(),
                    )
                    .await?
            }
        };
        ids.push(id);
    }

    // Do not remove destination files if a replacement copy failed.
    if !plan.deletes.is_empty() {
        for id in &ids {
            loop {
                let transfer = transfers.get(id).await.ok_or_else(|| anyhow::anyhow!("sync transfer disappeared"))?;
                match transfer.status {
                    crate::transfer::TransferStatus::Done | crate::transfer::TransferStatus::Skipped => break,
                    crate::transfer::TransferStatus::Error | crate::transfer::TransferStatus::Canceled => {
                        anyhow::bail!("sync copy failed; mirror deletions were not applied");
                    }
                    _ => tokio::time::sleep(std::time::Duration::from_millis(250)).await,
                }
            }
        }
    }
    for d in plan.deletes {
        let fs: &dyn RemoteFs = match plan.direction {
            SyncDirection::LocalToRemote => remote_fs.as_ref(),
            SyncDirection::RemoteToLocal => local_fs.as_ref(),
        };
        crate::sync::recovery::preserve(fs, &recovery_root, &recovery_batch, &d.relative,
            d.destination_state.as_ref().ok_or_else(|| anyhow::anyhow!("Missing sync preview; re-plan"))?).await?;
    }

    Ok(ids)
}

#[tauri::command]
pub async fn sync_recovery_list(session_id: String, root: String, local: bool, staging: Option<bool>, state: State<'_, AppState>) -> Result<Vec<crate::sync::recovery::RecoveryEntry>, String> {
    let session = state.sessions.get(&session_id).await.ok_or_else(|| "Session not found".to_string())?;
    let fs: Box<dyn RemoteFs> = if local { Box::new(crate::remotefs::local::LocalFs) } else { fs_for_session(&session) };
    crate::sync::journal::recover(fs.as_ref(), &crate::sync::recovery::destination_key(session.profile(), local), &root).await.map_err(err)?;
    crate::sync::recovery::list_area(fs.as_ref(), &root, staging.unwrap_or(false)).await.map_err(err)
}

#[tauri::command]
pub async fn sync_recovery_restore(session_id: String, root: String, local: bool, entry: crate::sync::recovery::RecoveryEntry, state: State<'_, AppState>) -> Result<String, String> {
    let session = state.sessions.get(&session_id).await.ok_or_else(|| "Session not found".to_string())?;
    let fs: Box<dyn RemoteFs> = if local { Box::new(crate::remotefs::local::LocalFs) } else { fs_for_session(&session) };
    crate::sync::recovery::restore(fs.as_ref(), &root, &entry).await.map_err(err)
}

fn parent_of(p: &str) -> String {
    let last_slash = p.rfind(['/', '\\']);
    match last_slash {
        Some(0) => "/".to_string(),
        Some(i) => p[..i].to_string(),
        None => ".".to_string(),
    }
}

// ---------- Edit-in-place ----------

#[tauri::command]
pub async fn start_edit(
    session_id: String,
    remote_path: String,
    editor: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<crate::editor::EditStartedEvent, String> {
    let session = state
        .sessions
        .get(&session_id)
        .await
        .ok_or_else(|| format!("session {session_id} not found"))?;
    state
        .editors
        .start(session, session_id, remote_path, editor, app)
        .await
        .map_err(err)
}

/// Built-in editor: read a text file and the stamp of the version read.
#[tauri::command]
pub async fn editor_read(
    session_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<crate::builtin_editor::EditorFile, FaroError> {
    let session = editor_session(&session_id, &state).await?;
    crate::builtin_editor::read(session, &path).await
}

/// Built-in editor: save, unless the file changed since `expected` was read.
/// A changed file fails with kind `conflict`; `force` overwrites it.
#[tauri::command]
pub async fn editor_write(
    session_id: String,
    path: String,
    text: String,
    expected: Option<crate::builtin_editor::FileStamp>,
    force: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Option<crate::builtin_editor::FileStamp>, FaroError> {
    let session = editor_session(&session_id, &state).await?;
    crate::builtin_editor::write(session, &path, text, expected, force.unwrap_or(false)).await
}

/// Image viewer: a whole image file, base64-encoded.
#[tauri::command]
pub async fn read_image_file(
    session_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<String, FaroError> {
    use base64::Engine;
    let session = editor_session(&session_id, &state).await?;
    let bytes = crate::builtin_editor::read_image(session, &path).await?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// `None` for the local machine, else the connected session.
async fn editor_session(
    session_id: &str,
    state: &AppState,
) -> Result<Option<Arc<crate::session::Session>>, FaroError> {
    if session_id == LOCAL_SESSION {
        return Ok(None);
    }
    state
        .sessions
        .get(session_id)
        .await
        .map(Some)
        .ok_or_else(|| FaroError::from(format!("session {session_id} not found")))
}

#[tauri::command]
pub async fn retry_edit(
    edit_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.editors.retry(&edit_id, &app).await.map_err(err)
}

#[tauri::command]
pub async fn stop_edit(
    edit_id: String,
    discard: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    state.editors.stop(&edit_id, discard.as_deref()).await.map_err(err)
}

// ---------- Agent Bridge ----------

use crate::bridge::{ActivityEntry, ApprovalDecision, ApprovalPolicy, BridgeStatus, SavedCommand, Skill};

#[tauri::command]
pub async fn bridge_start(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BridgeStatus, String> {
    state.bridge.start(app).await.map_err(err)
}

#[tauri::command]
pub async fn bridge_stop(state: State<'_, AppState>) -> Result<BridgeStatus, String> {
    state.bridge.stop().await;
    Ok(state.bridge.status().await)
}

/// The master on/off switch (persisted, default off). On => start + publish the
/// discovery file + auto-start next launch; off => stop + remove the token/file.
#[tauri::command]
pub async fn bridge_set_enabled(
    enabled: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BridgeStatus, String> {
    state.bridge.set_enabled(app, enabled).await.map_err(err)
}

#[tauri::command]
pub async fn bridge_status(state: State<'_, AppState>) -> Result<BridgeStatus, String> {
    Ok(state.bridge.status().await)
}

/// Change the local port the bridge listens on (persisted). Restarts the
/// listener when it is running so the new port applies immediately.
#[tauri::command]
pub async fn bridge_set_port(
    port: u16,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BridgeStatus, String> {
    state.bridge.set_port(app, port).await.map_err(err)
}

/// Mint a new bridge token. Every saved agent config stops working until it is
/// re-registered; `faro-cli` picks the new one up from the discovery file.
#[tauri::command]
pub async fn bridge_regenerate_token(state: State<'_, AppState>) -> Result<BridgeStatus, String> {
    Ok(state.bridge.regenerate_token().await)
}

#[tauri::command]
pub async fn bridge_set_session_access(
    session_id: String,
    enabled: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BridgeStatus, String> {
    state.bridge.set_access(&app, &session_id, enabled).await;
    Ok(state.bridge.status().await)
}

#[tauri::command]
pub async fn bridge_set_profile_access(
    profile_id: String,
    access: crate::bridge::ProfileAccess,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BridgeStatus, String> {
    state.bridge.set_profile_access(&app, &profile_id, access).await;
    Ok(state.bridge.status().await)
}

#[tauri::command]
pub async fn bridge_set_direct_cli(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<BridgeStatus, String> {
    state.bridge.set_direct_cli(enabled).await;
    Ok(state.bridge.status().await)
}

#[tauri::command]
pub async fn bridge_set_policy(
    policy: ApprovalPolicy,
    state: State<'_, AppState>,
) -> Result<BridgeStatus, String> {
    state.bridge.set_policy(policy).await;
    Ok(state.bridge.status().await)
}

#[tauri::command]
pub async fn respond_to_bridge_approval(
    request_id: String,
    decision: ApprovalDecision,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .bridge
        .resolve_approval(&request_id, decision)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn bridge_activity(
    state: State<'_, AppState>,
) -> Result<Vec<ActivityEntry>, String> {
    Ok(state.bridge.recent_activity().await)
}

#[tauri::command]
pub async fn bridge_clear_activity(state: State<'_, AppState>) -> Result<(), String> {
    state.bridge.clear_activity().await;
    Ok(())
}

// ---------- Saved commands (pre-approved; local-UI managed only) ----------

#[tauri::command]
pub async fn bridge_list_commands(
    state: State<'_, AppState>,
) -> Result<Vec<SavedCommand>, String> {
    Ok(state.bridge.list_commands().await)
}

#[tauri::command]
pub async fn bridge_save_command(
    command: SavedCommand,
    state: State<'_, AppState>,
) -> Result<Vec<SavedCommand>, String> {
    Ok(state.bridge.upsert_command(command).await)
}

#[tauri::command]
pub async fn bridge_delete_command(
    id: String,
    state: State<'_, AppState>,
) -> Result<Vec<SavedCommand>, String> {
    Ok(state.bridge.delete_command(&id).await)
}

// ---------- Skills (Plan 8; local-UI authoring + fleet runner) ----------

#[tauri::command]
pub async fn bridge_list_skills(state: State<'_, AppState>) -> Result<Vec<Skill>, String> {
    Ok(state.bridge.list_skills().await)
}

/// Create/update a hand-authored Skill (born approved). Keyed by id; a blank id
/// mints a new one. Local-UI only — the agent's write path is `faro_save_skill`,
/// which forces a proposal.
#[tauri::command]
pub async fn bridge_save_skill(
    skill: Skill,
    state: State<'_, AppState>,
) -> Result<Vec<Skill>, String> {
    Ok(state.bridge.upsert_skill(skill).await)
}

#[tauri::command]
pub async fn bridge_delete_skill(
    id: String,
    state: State<'_, AppState>,
) -> Result<Vec<Skill>, String> {
    Ok(state.bridge.delete_skill(&id).await)
}

/// Approve a proposed (AI-authored) Skill so it becomes runnable — the one human
/// gate on the agent's authoring path.
#[tauri::command]
pub async fn bridge_approve_skill(
    id: String,
    state: State<'_, AppState>,
) -> Result<Vec<Skill>, String> {
    Ok(state.bridge.approve_skill(&id).await)
}

/// Run a Skill across its targets from the GUI. Returns the aggregated per-target
/// result on success; a hard failure (proposal not approved, no targets, unknown
/// skill) surfaces as an error.
#[tauri::command]
pub async fn bridge_run_skill(
    name: String,
    params: std::collections::HashMap<String, String>,
    targets: Option<Vec<String>>,
    dry_run: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let (status, body) =
        crate::bridge::op_run_skill(&app, &state.bridge, &name, params, targets, dry_run).await;
    if status == 200 {
        Ok(body)
    } else {
        Err(body
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("skill run failed")
            .to_string())
    }
}

// ---------- Agent console export ----------

/// Write the Agent console's text to the user's Downloads folder (falling back
/// to the app data dir) and return the saved path. Kept plugin-free to match the
/// rest of the app — a direct write, not the dialog/fs plugins. `name` is the
/// caller-suggested filename; path separators are stripped and a name collision
/// gets a " (n)" suffix so an export never clobbers an existing file.
#[tauri::command]
pub async fn export_agent_log(
    content: String,
    name: String,
    app: AppHandle,
) -> Result<String, String> {
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(err)?;
    std::fs::create_dir_all(&dir).map_err(err)?;

    let safe: String = name.chars().filter(|c| !matches!(c, '/' | '\\')).collect();
    let safe = if safe.trim().is_empty() {
        "faro-agent-console.txt".to_string()
    } else {
        safe
    };
    let (stem, ext) = match safe.rsplit_once('.') {
        Some((s, e)) => (s.to_string(), format!(".{e}")),
        None => (safe.clone(), String::new()),
    };
    let mut path = dir.join(&safe);
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    std::fs::write(&path, content).map_err(err)?;
    Ok(path.to_string_lossy().into_owned())
}

// ---------- Agent Bridge ----------

/// Notify the bridge which session is currently focused in the UI. The bridge
/// exposes this in `faro_context` so agents know what the user is looking at.
#[tauri::command]
pub async fn bridge_set_active_session(
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.bridge.set_active_session(session_id).await;
    Ok(())
}

// ---------- Service credentials (Plan 12 Phase 1) ----------

/// Store (or clear, if `value` is empty) a service credential in the OS
/// keychain, keyed by `purpose`. **One-way** — there is deliberately no command
/// that reads the value back; Rust fetches it at the point of use. Also updates
/// the `faro.db` keychain manifest so the encrypted backup can enumerate it.
#[tauri::command]
pub async fn set_api_key(
    purpose: String,
    value: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    crate::credentials::set_secret(&purpose, &value).map_err(err)?;
    if value.is_empty() {
        state
            .db
            .forget_keychain(crate::credentials::SERVICE, &purpose)
            .map_err(err)?;
    } else {
        state
            .db
            .record_keychain(crate::credentials::SERVICE, &purpose)
            .map_err(err)?;
    }
    Ok(())
}

/// Whether a credential exists for `purpose`. The only credential state the
/// frontend gets — enough to render a Set/••••/Clear affordance.
#[tauri::command]
pub async fn api_key_status(purpose: String) -> Result<bool, String> {
    Ok(crate::credentials::has_secret(&purpose))
}

// ---------- Settings (Plan 12 Phase 2) ----------

/// Every persisted setting as `key -> raw JSON value`. The frontend store seeds
/// itself from the pre-paint injection when it can; this is the async fallback
/// (popout windows, or reconciling after a background write).
#[tauri::command]
pub async fn settings_get_all(
    state: State<'_, AppState>,
) -> Result<std::collections::HashMap<String, String>, String> {
    state.db.settings_get_all().map_err(err)
}

/// Open a web link (About → GitHub, Help → Report an issue, release notes) in
/// the system browser. The webview's `window.open` doesn't reach the OS
/// browser under Tauri 2, so the frontend routes every external link here.
/// Only http(s) — anything else could launch an arbitrary local handler.
#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|e| format!("invalid URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("refusing to open a {} link", parsed.scheme()));
    }
    crate::proc::open_in_browser(parsed.as_str()).map_err(|e| format!("{e:#}"))
}

/// Faro's fixed app id for WordPress's "Authorize Application" page (it
/// must be a UUID; WordPress uses it to group the passwords it issues).
const WORDPRESS_APP_ID: &str = "8c4e4c26-3b8f-4f0e-9a6e-2f6d7f3c5a91";

/// Open the site's "Authorize Application" page in the browser with Faro's
/// name filled in. The admin approves there and WordPress shows the new
/// Application Password on the page; they paste it into the editor.
/// (WordPress can't hand it back by itself: its page drops redirect URLs
/// that aren't http(s), and plain-http loopback is refused off local sites.)
/// Returns the normalized site address and the link, shown as a fallback
/// when no browser opens.
#[tauri::command]
pub async fn wordpress_authorize(site: String) -> Result<WordPressAuthorize, String> {
    let (base, authorize) = crate::session::wordpress::authorize_endpoint(&site)
        .await
        .map_err(err)?;
    let mut url = url::Url::parse(&authorize).map_err(|e| format!("bad authorize URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("the site's authorize page isn't http(s)".into());
    }
    url.query_pairs_mut()
        .append_pair("app_name", "Faro")
        .append_pair("app_id", WORDPRESS_APP_ID);
    // A browser that fails to start isn't fatal — the editor shows the link.
    if let Err(e) = crate::proc::open_in_browser(url.as_str()) {
        tracing::warn!("wordpress authorize: couldn't open the browser: {e}");
    }
    Ok(WordPressAuthorize { site: base, authorize_url: url.to_string() })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WordPressAuthorize {
    site: String,
    authorize_url: String,
}

/// Upsert one setting. `value` is a raw JSON string (the frontend stringifies).
#[tauri::command]
pub async fn settings_set(
    key: String,
    value: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.db.settings_set(&key, &value).map_err(err)
}

/// One setting's raw JSON value, or null when it was never set.
#[tauri::command]
pub async fn settings_get(
    key: String,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    state.db.settings_get(&key).map_err(err)
}

/// Delete one setting row (reset-to-default for shortcut overrides & friends).
#[tauri::command]
pub async fn settings_delete(
    key: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.db.settings_delete(&key).map_err(err)
}

/// Bulk-upsert settings in one transaction — the one-time localStorage import.
#[tauri::command]
pub async fn settings_set_all(
    values: std::collections::HashMap<String, String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let entries: Vec<(String, String)> = values.into_iter().collect();
    state.db.settings_set_many(&entries).map_err(err)
}

// ---------- Encrypted backup / restore (Plan 12 Phase 4) ----------

fn app_data_dir(app: &AppHandle) -> Result<std::path::PathBuf, FaroError> {
    app.path()
        .app_data_dir()
        .map_err(|e| FaroError::other(format!("resolving app data dir: {e}")))
}

/// Export an encrypted backup (profiles + faro.db + configs + all keychain
/// credentials) to `path`, protected by `password`.
#[tauri::command]
pub async fn backup_export(
    path: String,
    password: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<crate::backup::BackupSummary, FaroError> {
    let dir = app_data_dir(&app)?;
    crate::backup::export(&dir, &state.db, &password, Path::new(&path)).map_err(FaroError::from)
}

/// Decrypt a backup and report what's inside — without applying it (the UI's
/// "what's inside" confirmation before restoring).
#[tauri::command]
pub async fn backup_inspect(
    path: String,
    password: String,
) -> Result<crate::backup::BackupSummary, FaroError> {
    crate::backup::inspect(&password, Path::new(&path)).map_err(FaroError::from)
}

/// Restore a backup: stage its files (applied on next launch) and inject its
/// keychain credentials now. The frontend prompts the user to restart.
#[tauri::command]
pub async fn backup_import(
    path: String,
    password: String,
    app: AppHandle,
) -> Result<crate::backup::BackupSummary, FaroError> {
    let dir = app_data_dir(&app)?;
    // defer = true: the GUI has files open, so stage + swap on next startup.
    crate::backup::import(&dir, &password, Path::new(&path), true).map_err(FaroError::from)
}

/// Register Faro's MCP server with Claude Code so the user doesn't have to
/// copy/paste the `claude mcp add` command. Best-effort: reports success or
/// the error text so the UI can guide the user.
#[tauri::command]
pub async fn bridge_register_mcp(url: String, token: String) -> Result<String, String> {
    // Try the most likely binary names across platforms.
    let candidates: Vec<&str> = if cfg!(windows) {
        vec!["claude.exe", "claude"]
    } else {
        vec!["claude"]
    };

    let args = [
        "mcp",
        "add",
        "--transport",
        "http",
        "faro",
        &url,
        "--header",
        &format!("Authorization: Bearer {token}"),
    ];

    let mut last_err = String::new();
    for bin in candidates {
        let output = std::process::Command::new(bin)
            .args(args)
            .no_console_window()
            .output()
            .map_err(|e| format!("couldn't run {bin}: {e}"))?;
        if output.status.success() {
            return Ok("Faro MCP server registered as 'faro'. Claude Code can now use it.".to_string());
        }
        last_err = format!(
            "{} exited with {}: {}",
            bin,
            output.status,
            String::from_utf8_lossy(&output.stderr)
        );
    }
    Err(format!(
        "Couldn't register the MCP server automatically. Make sure Claude Code is installed and on your PATH. {last_err}"
    ))
}

#[cfg(test)]
mod upload_inventory_tests {
    use super::inspect_upload_paths;

    #[tokio::test]
    async fn multiple_folders_and_mixed_selection_are_fully_counted() {
        let root = std::env::temp_dir().join(format!("faro-selection-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("dist/assets")).unwrap();
        std::fs::create_dir_all(root.join("second/vide")).unwrap();
        std::fs::write(root.join("dist/assets/main.js"), "asset").unwrap();
        std::fs::write(root.join("index.html"), "html").unwrap();
        let paths = ["dist", "second", "index.html"].map(|p| root.join(p).to_string_lossy().into_owned()).to_vec();
        let items = inspect_upload_paths(paths).await.unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["files"], 1);
        assert_eq!(items[0]["directories"], 2);
        assert_eq!(items[1]["files"], 0);
        assert_eq!(items[1]["directories"], 2);
        assert_eq!(items[2]["kind"], "file");
        assert!(items[0]["directoryPaths"].as_array().unwrap().iter().any(|p| p == "dist/assets"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn multiple_files_and_colliding_names() {
        let root = std::env::temp_dir().join(format!("faro-collisions-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("other")).unwrap();
        std::fs::write(root.join("a"), "a").unwrap();
        std::fs::write(root.join("b"), "bb").unwrap();
        std::fs::write(root.join("other/a"), "different").unwrap();
        let paths = ["a", "b"].map(|p| root.join(p).to_string_lossy().into_owned()).to_vec();
        let items = inspect_upload_paths(paths).await.unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["size"], 1);
        assert_eq!(items[1]["size"], 2);
        let collision = ["a", "other/a"].map(|p| root.join(p).to_string_lossy().into_owned()).to_vec();
        assert!(inspect_upload_paths(collision).await.unwrap_err().contains("conflicting"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn copy_ancestry_is_separator_aware() {
        use super::is_same_or_inside as inside;
        assert!(inside("/users", "/users"));
        assert!(inside("/users/a/b", "/users"));
        assert!(inside("/users/a/", "/users/"));
        assert!(!inside("/users-archive", "/users"));
        assert!(!inside("/users-archive/x", "/users"));
        assert!(!inside("/", "/users"));
        assert!(inside("C:\\Data\\Sub", "c:/data"));
        assert!(!inside("C:\\Database", "C:\\Data"));
        assert!(inside("\\\\srv\\share\\a", "\\\\SRV\\share"));
        assert!(!inside("users/a", "/users"), "relative vs absolute");
    }

    #[test]
    fn local_copy_refuses_overwrite_and_self_nesting() {
        let dir = std::env::temp_dir().join(format!("faro-copy-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("folder/inner")).unwrap();
        std::fs::write(dir.join("folder/inner/a.txt"), b"hi").unwrap();
        std::fs::write(dir.join("b.txt"), b"b").unwrap();
        let p = |s: &str| dir.join(s).to_string_lossy().into_owned();

        assert!(super::copy_local(&p("folder"), &p("folder/inner/copy")).is_err());
        assert!(super::copy_local(&p("b.txt"), &p("folder/inner/a.txt")).is_err(), "never overwrites");
        assert_eq!(std::fs::read(dir.join("folder/inner/a.txt")).unwrap(), b"hi");

        super::copy_local(&p("folder"), &p("folder (2)")).unwrap();
        assert_eq!(std::fs::read(dir.join("folder (2)/inner/a.txt")).unwrap(), b"hi");
        super::copy_local(&p("b.txt"), &p("b (2).txt")).unwrap();
        assert_eq!(std::fs::read(dir.join("b (2).txt")).unwrap(), b"b");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn directory_link_copy_follows_only_the_command_line_link() {
        let cmd = super::duplicate_remote_command("/srv/linked", "/srv/linked copy");
        assert!(cmd.contains("test -L '/srv/linked' && test -d '/srv/linked'"));
        assert!(cmd.contains("cp -aH -- '/srv/linked' '/srv/linked copy'"));
        assert!(cmd.contains("cp -a -- '/srv/linked' '/srv/linked copy'"));
    }
}

#[tauri::command]
pub async fn organize_profiles(changes: crate::profiles::Arrangement, expected: Option<crate::profiles::Arrangement>, state: State<'_, AppState>) -> Result<crate::profiles::OrganizationChange, String> {
    state.profiles.organize(&changes, expected.as_ref()).await.map_err(err)
}

/// What is saved about the folders of the server list, by path.
#[tauri::command]
pub fn profile_folders(state: State<'_, AppState>) -> Result<std::collections::BTreeMap<String, crate::profiles::FolderInfo>, String> {
    state.profiles.folders().map_err(err)
}

/// Rename a rail group and the groups nested in it; what is saved for them
/// moves along.
#[tauri::command]
pub async fn rename_group(from: String, to: String, state: State<'_, AppState>) -> Result<crate::profiles::OrganizationChange, String> {
    state.profiles.rename_group(&from, &to).await.map_err(err)
}

#[tauri::command]
pub fn group_gateways(state: State<'_, AppState>) -> Result<std::collections::BTreeMap<String, String>, String> { state.profiles.group_gateways().map_err(err) }
#[tauri::command]
pub async fn set_group_gateway(group: String, gateway: Option<String>, state: State<'_, AppState>) -> Result<(), String> { state.profiles.set_group_gateway(group, gateway).await.map_err(err) }

#[tauri::command]
pub fn ssh_agents() -> Vec<crate::ssh_agents::AgentInfo> { crate::ssh_agents::list() }

#[tauri::command]
pub fn credential_providers() -> Result<Vec<String>, String> {
    // The built-in managers first; a configured adapter can't reuse their ids.
    let mut ids: Vec<String> = [crate::password_managers::ONEPASSWORD, crate::password_managers::BITWARDEN].map(String::from).into();
    ids.extend(crate::credential_refs::providers().map_err(err)?.into_keys());
    Ok(ids)
}

#[tauri::command]
pub async fn password_managers_status() -> Vec<crate::password_managers::PmStatus> { crate::password_managers::status().await }
#[tauri::command]
pub async fn password_manager_unlock(provider: String, password: String) -> Result<(), String> {
    crate::password_managers::unlock(&provider, password).await.map_err(err)
}
/// 1Password without the desktop app: add the account to the CLI and sign in.
#[tauri::command]
pub async fn password_manager_op_add_account(address: String, email: String, secret_key: String, password: String) -> Result<(), String> {
    crate::password_managers::op_add_account(&address, &email, &secret_key, password).await.map_err(err)
}
/// Bitwarden: `bw sync`, so a password changed elsewhere is seen.
#[tauri::command]
pub async fn password_manager_sync(provider: String) -> Result<(), String> { crate::password_managers::sync(&provider).await.map_err(err) }
#[tauri::command]
pub async fn password_manager_lock(provider: String) -> Result<(), String> { crate::password_managers::lock(&provider).await.map_err(err) }
#[tauri::command]
pub async fn password_manager_items(provider: String, query: String) -> Result<Vec<crate::password_managers::PmItem>, String> {
    crate::password_managers::items(&provider, &query).await.map_err(err)
}
#[tauri::command]
pub async fn password_manager_fields(provider: String, item_id: String) -> Result<Vec<crate::password_managers::PmField>, String> {
    crate::password_managers::fields(&provider, &item_id).await.map_err(err)
}
/// Resolve a reference and throw the value away: the editor's Test button.
#[tauri::command]
pub async fn credential_ref_test(reference: crate::credential_refs::CredentialRef) -> Result<(), String> {
    crate::credential_refs::resolve(&reference).await.map(|_| ()).map_err(err)
}

#[tauri::command]
pub async fn sync_recovery_purge(session_id: String, root: String, local: bool, staging: bool, days: u32, entries: Vec<crate::sync::recovery::RecoveryEntry>, state: State<'_, AppState>) -> Result<usize, String> {
    let session = state.sessions.get(&session_id).await.ok_or("Session not found")?;
    let fs: Box<dyn RemoteFs> = if local { Box::new(crate::remotefs::local::LocalFs) } else { fs_for_session(&session) };
    crate::sync::recovery::purge(fs.as_ref(), &root, staging, days, &entries).await.map_err(err)
}

#[cfg(test)]
mod site_credential_tests {
    use super::site_credential_key;

    // These must match the purposes the connection editor saves under.
    #[test]
    fn deleting_a_site_connection_finds_its_credential() {
        for protocol in ["shopify", "hubspot", "wordpress", "dynamics"] {
            assert_eq!(site_credential_key(protocol, "p1"), Some(format!("{protocol}:p1")));
        }
        assert_eq!(site_credential_key("sftp", "p1"), None);
    }
}
