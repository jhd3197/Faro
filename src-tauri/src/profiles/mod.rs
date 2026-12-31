use crate::credentials::{self, SecretStore};
use crate::db::Db;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Manager};
use tokio::sync::Mutex;

/// faro.db setting (JSON `"true"`/`"false"`): this install keeps saved secrets in
/// the OS keychain. It used to be a choice, with plain text in `profiles.json`
/// as the other side. Now Faro only records what it found, so that versions
/// from before look for the passwords in the right place.
pub const KEYCHAIN_SETTING: &str = "storePasswordsInKeychain";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AuthMethod {
    Password {
        #[serde(default, skip_serializing_if = "String::is_empty")]
        password: String,
    },
    #[serde(rename_all = "camelCase")]
    Key {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        passphrase: Option<String>,
        /// OpenSSH user certificate (`-cert.pub`) for the key, signed by a CA
        /// the server trusts. Absent = `<path>-cert.pub` when that exists, as
        /// OpenSSH does.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cert_path: Option<String>,
    },
    Agent,
    /// A reference to private-key material stored in the OS keychain (under
    /// `key_ref`, e.g. `grant-key:<profile-id>`), never on disk. The connect
    /// path resolves it via `credentials::get_secret` at connect time.
    #[serde(rename_all = "camelCase")]
    KeyRef { key_ref: String },
    /// A short-lived certificate from Cloudflare Access, issued fresh on every
    /// connect by `cloudflared access ssh-gen` for the signed-in user. Needs
    /// the Cloudflare Access route; nothing is stored.
    CloudflareCert,
}

/// Client-side proxy a connection's first TCP hop goes through.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyKind {
    Socks5,
    Http,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    // Kept in the keychain, never in profiles.json.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyCommandKind {
    /// An OpenSSH-style `ProxyCommand` line.
    Command,
    /// `cloudflared access ssh`, built from the Access hostname.
    Cloudflare,
    /// `aws ssm start-session --document-name AWS-StartSSHSession`: an EC2
    /// instance with no open port 22 (Plan 35).
    #[serde(rename = "awsSsm")]
    AwsSsm,
    /// `gcloud compute start-iap-tunnel --listen-on-stdin`: a Compute Engine
    /// VM with no external address (Plan 35).
    #[serde(rename = "gcpIap")]
    GcpIap,
}

/// SSH over a local process's stdin/stdout (OpenSSH `ProxyCommand`), for
/// Cloudflare Access, AWS SSM, Google IAP and the like. See `proxy_command.rs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyCommandConfig {
    pub kind: ProxyCommandKind,
    /// The command line, with `%h %p %r` expanded (`kind = command`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub command: String,
    /// Access hostname (`kind = cloudflare`). Absent = the profile's host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    /// Access service token, for logins with no browser (CLI, Agent Bridge).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_token_id: Option<String>,
    // Kept in the keychain, never in profiles.json.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_token_secret: Option<String>,
    /// The instance (`kind = awsSsm`: `i-…`; `kind = gcpIap`: the VM name).
    /// Absent = the profile's host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// The AWS profile or gcloud account the tunnel runs as. Absent = the
    /// CLI's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_account: Option<String>,
    /// AWS region, or the VM's Google Cloud zone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    /// Google Cloud project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

/// Sign in with a CLI's own login instead of a saved key (Plan 35): short-
/// lived credentials from `aws`, `az` or `gcloud`, fetched at connect time and
/// kept in memory only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliAuth {
    /// `aws`, `az` or `gcloud`.
    pub tool: String,
    /// AWS profile, Azure subscription id or gcloud account. Empty = the
    /// CLI's default.
    #[serde(default)]
    pub account: String,
}

/// Where an imported connection came from, so a later import from the same
/// CLI updates it instead of adding a copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliSource {
    pub tool: String,
    #[serde(default)]
    pub account: String,
    /// The CLI's id for it: `ec2:i-0abc`, `s3:my-bucket`, `droplet:123`.
    pub remote_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    pub protocol: String, // "sftp" | "ftp" | "ftps" | "s3"
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: AuthMethod,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_remote_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_local_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    // Connect automatically on app launch. Optional so existing profile JSON
    // files (written before this field existed) keep loading as `None`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_connect: Option<bool>,
    // Object-store-specific fields. Unused for sftp/ftp protocols. We keep
    // them optional so existing profile JSON files keep loading.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bucket: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    // Azure Blob specific. `account` is the Azure storage account name,
    // and `bucket` doubles as the container. For S3, both stay absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    // Faro Agent (protocol "faro-agent") specific: the daemon's pinned static
    // public key (base64), learned at pairing time. Its presence means this
    // profile is paired; absence means the user still needs to pair with a code.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<crate::credential_refs::CredentialRef>,
    /// Which SSH agent `AuthMethod::Agent` uses: absent = automatic, else
    /// `system`, `1password`, `bitwarden` or a socket / pipe path. See
    /// `ssh_agents`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_relay: Option<faro_agent_proto::relay::RelayConfig>,
    // Rail organisation. `group` is a free-form folder name (absent = ungrouped);
    // `sort_order` is the manual drag-and-drop position. Profiles without one
    // sort after ordered ones, by protocol/name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort_order: Option<u32>,
    // Custom bubble glyph for the rail: an emoji (any short string without a
    // colon) or a bundled Iconify key ("prefix:name"). Absent = the name
    // monogram. Optional so existing profile JSON files keep loading.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    // Single-hop bastion (ProxyJump). When `jump_host` is set, the SSH connect
    // path first connects there with the SAME auth material, then tunnels to
    // `host:port` over a direct-tcpip channel. `jump_port` defaults to 22,
    // `jump_username` defaults to `username`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_username: Option<String>,
    // FTP/FTPS character set for path names: absent or "auto" negotiates
    // UTF-8 and falls back to Windows-1252; otherwise a WHATWG label
    // ("utf-8", "windows-1252", "shift_jis", "gbk", ...).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ftp_encoding: Option<String>,
    // FTP/FTPS data connections in active (PORT) mode instead of passive.
    // Absent = passive, which works through client-side NAT.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ftp_active_mode: Option<bool>,
    // FTP/FTPS: logged-in connections kept for transfers, separate from the
    // browsing connection (Plan 24). Absent = 2. Lowered automatically when
    // the server refuses more logins.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ftp_max_connections: Option<u8>,
    // FTP/FTPS: parallel connections one download may split across. Absent
    // = 1, since many servers cap logins per user.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ftp_segments: Option<u8>,
    // SOCKS5 / HTTP CONNECT proxy for backends that dial TCP. Absent = direct.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy: Option<ProxyConfig>,
    // SSH only: run this command and speak SSH over its stdin/stdout instead
    // of dialing TCP. Exclusive with `proxy`. Absent = dial directly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_command: Option<ProxyCommandConfig>,
    // Id of another SSH profile to connect through (ProxyJump), with that
    // profile's own auth, proxy and jump host. Distinct from the inline
    // `jump_host` above, which access grants use.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_profile: Option<String>,
    // `jump_profile` resolved against the store when the profile is read.
    #[serde(skip)]
    pub jump_via: Option<JumpVia>,
    // Cloud drives (Dropbox/OneDrive/Google Drive/Box): the client id of the
    // user's own registered OAuth app. Absent = the app built into Faro, if
    // the release has one. Its optional client secret lives in the keychain.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth_client_id: Option<String>,
    /// Named Cloudflare Access TCP forwards (`cloudflared access tcp`) for
    /// this connection: a database, RDP, an internal API, or a web panel.
    /// Started and stopped with the session. Absent on profiles saved before
    /// this field existed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cf_forwards: Vec<CfForward>,
    /// Sign in with a CLI's login (Plan 35). Exclusive with `credential_ref`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_auth: Option<CliAuth>,
    /// The CLI this connection was imported from (Plan 35).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_source: Option<CliSource>,
}

/// One Access-protected service a connection exposes on a local port.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CfForward {
    /// Name unique on this connection. `faro-cli cf forward` addresses it by
    /// this name (or `connection/name` when another connection uses it too).
    pub name: String,
    /// Access hostname of the service. Absent = the connection's Cloudflare
    /// hostname, then its host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    /// Local port `cloudflared access tcp` listens on.
    pub local_port: u16,
    /// A web panel: the server rail offers Open in browser for
    /// `http://127.0.0.1:<localPort>`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub web: bool,
}

/// Longest bastion chain a profile may connect through.
pub const MAX_JUMP_HOPS: usize = 8;

/// A profile's resolved jump host: the bastion profile (itself resolved), or
/// why the chain can't be built. Connecting fails on `Broken` rather than
/// silently going direct.
#[derive(Debug, Clone)]
pub enum JumpVia {
    Profile(Box<ConnectionProfile>),
    Broken(String),
}

/// Resolve `profile.jump_profile` (recursively) against `all`.
fn resolve_jump(all: &[ConnectionProfile], mut profile: ConnectionProfile) -> ConnectionProfile {
    profile.jump_via = jump_chain(all, &profile, &mut vec![profile.id.clone()]);
    profile
}

fn jump_chain(
    all: &[ConnectionProfile],
    profile: &ConnectionProfile,
    seen: &mut Vec<String>,
) -> Option<JumpVia> {
    let id = profile.jump_profile.as_deref().filter(|id| !id.is_empty())?;
    let broken = |msg: String| Some(JumpVia::Broken(msg));
    if seen.iter().any(|s| s == id) {
        return broken(format!("the jump host chain of '{}' loops back on itself", profile.name));
    }
    if seen.len() > MAX_JUMP_HOPS {
        return broken(format!("the jump host chain is longer than {MAX_JUMP_HOPS} hops"));
    }
    let Some(bastion) = all.iter().find(|p| p.id == id) else {
        return broken(format!(
            "the jump host of '{}' was deleted; pick another in the connection editor",
            profile.name
        ));
    };
    if !matches!(bastion.protocol.as_str(), "sftp" | "ssh" | "") {
        return broken(format!("jump host '{}' is not an SSH connection", bastion.name));
    }
    seen.push(id.to_string());
    let mut bastion = bastion.clone();
    bastion.jump_via = jump_chain(all, &bastion, seen);
    Some(JumpVia::Profile(Box::new(bastion)))
}

/// The secrets a profile carries itself.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Secrets {
    /// The saved password or key passphrase.
    auth: Option<String>,
    proxy: Option<String>,
    /// Cloudflare Access service-token secret.
    token: Option<String>,
}

impl Secrets {
    fn of(p: &ConnectionProfile) -> Self {
        let filled = |v: Option<&str>| v.filter(|v| !v.is_empty()).map(str::to_string);
        Self {
            auth: match &p.auth {
                AuthMethod::Password { password } => filled(Some(password)),
                AuthMethod::Key { passphrase, .. } => filled(passphrase.as_deref()),
                _ => None,
            },
            proxy: filled(p.proxy.as_ref().and_then(|x| x.password.as_deref())),
            token: filled(p.proxy_command.as_ref().and_then(|c| c.service_token_secret.as_deref())),
        }
    }

    fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// Each secret with the keychain purpose it is stored under.
    fn by_purpose(&self, p: &ConnectionProfile) -> Vec<(String, &str)> {
        let mut out = Vec::new();
        if let (Some(v), Some(purpose)) = (&self.auth, secret_purpose(p)) {
            out.push((purpose, v.as_str()));
        }
        if let Some(v) = &self.proxy {
            out.push((credentials::profile_proxy_password_purpose(&p.id), v));
        }
        if let Some(v) = &self.token {
            out.push((credentials::profile_cf_token_secret_purpose(&p.id), v));
        }
        out
    }
}

// JSON file in the app data dir, without the saved secrets: those live in the
// OS keychain. On a machine that has none they are kept in memory only, until
// Faro closes.
pub struct ProfileStore {
    path: PathBuf,
    keychain: bool,
    /// Secrets an older version wrote to `profiles.json` that couldn't move to
    /// the keychain, by profile id. They stay in the file until the user says to
    /// remove them, because it may be the only copy.
    exposed: std::sync::Mutex<BTreeMap<String, Secrets>>,
    /// Profiles whose keychain secret could not be read at launch, as
    /// `(id, name)`. They run with an empty secret, and nothing is ever written
    /// to or deleted from their keychain entry until the app restarts, so a
    /// transient keychain error can't destroy a stored secret.
    unresolved: Vec<(String, String)>,
    inner: Arc<Mutex<Vec<ConnectionProfile>>>,
}

impl ProfileStore {
    pub fn load_or_create(app: &AppHandle, db: &Db) -> Result<Self> {
        let dir = app
            .path()
            .app_data_dir()
            .context("resolving app_data_dir")?;
        Self::from_dir(&dir, db)
    }

    /// Load (or initialise) the profile store from a known directory. Used by
    /// the CLI binary, which doesn't have a Tauri AppHandle. Resolves to the
    /// same on-disk path the GUI uses — see `default_data_dir`.
    pub fn from_dir(dir: &std::path::Path, db: &Db) -> Result<Self> {
        Self::open(dir, db, &credentials::OsKeychain)
    }

    fn open(dir: &std::path::Path, db: &Db, secrets: &dyn SecretStore) -> Result<Self> {
        std::fs::create_dir_all(dir).ok();
        let path = dir.join("profiles.json");
        // An unparseable file is moved aside rather than read as "no
        // profiles" — otherwise the next save would replace it for good.
        let mut profiles: Vec<ConnectionProfile> = crate::fsutil::read_json_or_quarantine(&path);
        profiles.iter_mut().for_each(crate::credential_refs::clear_embedded_secret);

        let in_file = profiles.iter().any(|p| !Secrets::of(p).is_empty());
        let was_on = db.settings_get(KEYCHAIN_SETTING).ok().flatten().as_deref() == Some("true");
        // Trying the keychain writes to it, so only when the answer matters.
        let works = if was_on && !in_file { true } else { secrets.works() };
        let keychain = was_on || works;
        if keychain != was_on {
            let _ = db.settings_set(KEYCHAIN_SETTING, "true");
        }

        let mut unresolved = Vec::new();
        if keychain {
            for p in profiles.iter_mut() {
                // One entry per profile, however many of its secrets failed.
                if let Err(e) = fill_from_keychain(p, secrets) {
                    eprintln!("keychain read failed for profile {}: {e:#}", p.name);
                    unresolved.push((p.id.clone(), p.name.clone()));
                }
            }
        }

        let store = Self {
            path,
            keychain,
            exposed: Default::default(),
            unresolved,
            inner: Arc::new(Mutex::new(Vec::new())),
        };
        if in_file {
            store.move_out_of_file(&profiles, db, works.then_some(secrets));
        }
        Ok(Self { inner: Arc::new(Mutex::new(profiles)), ..store })
    }

    /// Move secrets that are readable in `profiles.json` to the keychain. A
    /// secret leaves the file only once the keychain has given it back.
    fn move_out_of_file(&self, profiles: &[ConnectionProfile], db: &Db, secrets: Option<&dyn SecretStore>) {
        // The file again: `profiles` also holds what the keychain already had.
        let on_disk: Vec<ConnectionProfile> = crate::fsutil::read_json_or_quarantine(&self.path);
        let mut copied = Vec::new();
        for mut p in on_disk {
            crate::credential_refs::clear_embedded_secret(&mut p);
            let found = Secrets::of(&p);
            if found.is_empty() {
                continue;
            }
            let done = match secrets {
                Some(keychain) => found.by_purpose(&p).into_iter().try_for_each(|(purpose, value)| {
                    keychain.set(&purpose, value)?;
                    db.record_keychain(credentials::SERVICE, &purpose)
                }),
                None => Err(anyhow::anyhow!("no keychain on this machine")),
            };
            copied.push((p, found, done));
        }
        // Read back only after all the writes: on Windows another program using
        // the keychain at the same moment can undo one.
        let mut exposed = BTreeMap::new();
        let mut any_moved = false;
        for (p, found, done) in copied {
            let kept = done.and_then(|()| {
                found.by_purpose(&p).into_iter().try_for_each(|(purpose, value)| {
                    let stored = secrets.map_or(Ok(None), |keychain| keychain.get(&purpose))?;
                    anyhow::ensure!(stored.as_deref() == Some(value), "the keychain didn't keep it");
                    Ok(())
                })
            });
            match kept {
                Ok(()) => any_moved = true,
                Err(e) => {
                    eprintln!("saved secrets of profile {} stay in profiles.json: {e:#}", p.name);
                    exposed.insert(p.id.clone(), found);
                }
            }
        }
        *self.exposed.lock().unwrap() = exposed;
        // Nothing to take out, so don't write over what the app or the CLI,
        // whichever else is running, may be saving right now.
        if !any_moved {
            return;
        }
        if let Err(e) = self.write(profiles) {
            // Nothing left the file, so everything in it is still readable.
            eprintln!("couldn't take saved secrets out of profiles.json: {e:#}");
            let on_disk: Vec<ConnectionProfile> = crate::fsutil::read_json_or_quarantine(&self.path);
            *self.exposed.lock().unwrap() =
                on_disk.iter().map(|p| (p.id.clone(), Secrets::of(p))).filter(|(_, s)| !s.is_empty()).collect();
        }
    }

    pub fn keychain_enabled(&self) -> bool {
        self.keychain
    }

    /// Names of profiles with a secret an older version left in `profiles.json`.
    pub async fn exposed(&self) -> Vec<String> {
        let g = self.inner.lock().await;
        let exposed = self.exposed.lock().unwrap();
        g.iter().filter(|p| exposed.contains_key(&p.id)).map(|p| p.name.clone()).collect()
    }

    /// Take those secrets out of `profiles.json`. They keep working until Faro
    /// closes.
    pub async fn remove_exposed(&self) -> Result<()> {
        let g = self.inner.lock().await;
        let old = std::mem::take(&mut *self.exposed.lock().unwrap());
        if let Err(e) = self.write(&g) {
            *self.exposed.lock().unwrap() = old;
            return Err(e);
        }
        Ok(())
    }

    /// Names of profiles whose saved secret couldn't be read from the keychain.
    pub fn keychain_warnings(&self) -> Vec<String> {
        self.unresolved.iter().map(|(_, name)| name.clone()).collect()
    }

    /// Whether a profile's keychain entry must be left alone on an empty save.
    pub fn is_unresolved(&self, id: &str) -> bool {
        self.unresolved.iter().any(|(uid, _)| uid == id)
    }

    pub async fn list(&self) -> Result<Vec<ConnectionProfile>> {
        let g = self.inner.lock().await;
        Ok(g.iter().cloned().map(|p| resolve_jump(&g, p)).collect())
    }

    pub async fn get(&self, id: &str) -> Result<Option<ConnectionProfile>> {
        let g = self.inner.lock().await;
        Ok(g.iter().find(|p| p.id == id).cloned().map(|p| self.resolve_group_jump(&g, p)))
    }

    /// `profile` (e.g. an unsaved one from the editor) with its jump host
    /// resolved against the saved profiles.
    pub async fn with_jump_resolved(&self, profile: ConnectionProfile) -> ConnectionProfile {
        self.resolve_group_jump(&self.inner.lock().await, profile)
    }

    pub fn group_gateways(&self) -> Result<std::collections::BTreeMap<String, String>> {
        let path = self.path.with_file_name("profile-groups.json");
        if !path.exists() { return Ok(Default::default()); }
        Ok(serde_json::from_slice(&std::fs::read(path)?)?)
    }

    pub async fn set_group_gateway(&self, group: String, gateway: Option<String>) -> Result<()> {
        anyhow::ensure!(!group.trim().is_empty(), "Choose a group first");
        let g = self.inner.lock().await;
        let mut groups = self.group_gateways()?;
        if let Some(id) = gateway {
            anyhow::ensure!(g.iter().any(|p| p.id == id && matches!(p.protocol.as_str(), "sftp" | "ssh" | "")), "Choose an existing SSH gateway");
            groups.insert(group, id);
        } else { groups.remove(&group); }
        self.write_gateways(&groups)
    }

    fn write_gateways(&self, groups: &BTreeMap<String, String>) -> Result<()> {
        self.write_beside("profile-groups.json", groups)
    }

    fn write_beside(&self, name: &str, value: &impl Serialize) -> Result<()> {
        let path = self.path.with_file_name(name);
        crate::fsutil::write_atomic(&path, &serde_json::to_vec_pretty(value)?)
            .with_context(|| format!("writing {}", path.display()))
    }

    /// What is saved about the folders of the server list, by path.
    pub fn folders(&self) -> Result<BTreeMap<String, FolderInfo>> {
        let path = self.path.with_file_name("profile-folders.json");
        if !path.exists() { return Ok(Default::default()); }
        serde_json::from_slice(&std::fs::read(&path)?).with_context(|| format!("reading {}", path.display()))
    }

    /// Write what differs from `old`, so an unreadable file is left alone.
    fn write_groups(&self, groups: &Groups, old: &Groups) -> Result<()> {
        if groups.gateways != old.gateways { self.write_gateways(&groups.gateways)?; }
        if groups.folders != old.folders { self.write_beside("profile-folders.json", &groups.folders)?; }
        Ok(())
    }

    fn resolve_group_jump(&self, all: &[ConnectionProfile], mut original: ConnectionProfile) -> ConnectionProfile {
        match self.group_gateways() {
            Ok(groups) => {
                let all: Vec<_> = all.iter().cloned().map(|p| inherit_gateway(p, &groups)).collect();
                original.jump_via = resolve_jump(&all, inherit_gateway(original.clone(), &groups)).jump_via;
            }
            Err(_) => original.jump_via = Some(JumpVia::Broken("Group settings could not be read; repair profile-groups.json before connecting".into())),
        }
        original
    }

    pub async fn exportable(&self) -> Result<Vec<ConnectionProfile>> {
        let groups = self.group_gateways()?;
        Ok(self.inner.lock().await.iter().cloned().map(|p| inherit_gateway(p, &groups)).collect())
    }

    pub async fn upsert(&self, profile: ConnectionProfile) -> Result<()> {
        let mut g = self.inner.lock().await;
        // Callers put the secret in the keychain first, so the file can let go.
        if self.keychain {
            self.exposed.lock().unwrap().remove(&profile.id);
        }
        if let Some(existing) = g.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile;
        } else {
            g.push(profile);
        }
        self.write(&g)?;
        Ok(())
    }

    /// Apply organization as one durable write, preserving credentials and edits.
    pub async fn organize(&self, changes: &Arrangement, expected: Option<&Arrangement>) -> Result<OrganizationChange> {
        let mut g = self.inner.lock().await;
        // Servers can still move while the gateway file is unreadable (it is left
        // alone, and connecting reports it). Putting gateways back needs it. The
        // same goes for the folder file.
        let old = Groups {
            gateways: match self.group_gateways() {
                Err(e) if !changes.gateways.is_empty() => return Err(e),
                read => read.unwrap_or_default(),
            },
            folders: match self.folders() {
                Err(e) if !changes.folders.is_empty() => return Err(e),
                read => read.unwrap_or_default(),
            },
        };
        if let Some(expected) = expected {
            let unchanged = expected.profiles.iter().all(|old| g.iter().find(|p| p.id == old.id).map(Organization::from).as_ref() == Some(old))
                && expected.gateways.iter().all(|(group, id)| old.gateways.get(group) == id.as_ref())
                && expected.folders.iter().all(|(path, info)| old.folders.get(path) == info.as_ref());
            anyhow::ensure!(unchanged, "Organization changed since this action; reload before undoing");
        }
        let mut change = OrganizationChange::default();
        let mut next = g.clone();
        for c in &changes.profiles {
            let p = next.iter_mut().find(|p| p.id == c.id).context("Profile was removed; reload organization")?;
            change.before.profiles.push(Organization::from(&*p));
            p.group = c.group.clone();
            p.sort_order = c.sort_order;
            change.after.profiles.push(c.clone());
        }
        let mut new = old.clone();
        put_entries(&mut new.folders, &changes.folders);
        new.drop_leftovers(&next, &old, &g);
        put_entries(&mut new.gateways, &changes.gateways);
        self.save(&mut g, next, &old, new, change)
    }

    /// Rename a group and the groups nested in it, gateways included. Gateways
    /// are looked up by group name: left behind, they would send these servers
    /// direct and then route the next group that takes the old name.
    pub async fn rename_group(&self, from: &str, to: &str) -> Result<OrganizationChange> {
        let to = to.trim();
        anyhow::ensure!(!to.is_empty(), "Choose a group name");
        let mut g = self.inner.lock().await;
        let old = Groups {
            gateways: self.group_gateways().context("Group settings could not be read; repair profile-groups.json before renaming a group")?,
            folders: self.folders().context("Folder settings could not be read; repair profile-folders.json before renaming a group")?,
        };
        // Renaming into a group of its own ("Acme" to "Acme/EU") moves only the
        // group's own servers; the other groups nested in it stay where they are.
        let into_itself = within(to, from);
        let depth = parts(from).count();
        let renamed = |name: &str| {
            let names: Vec<_> = std::iter::once(to).chain(parts(name).skip(depth)).collect();
            (within(name, from) && (names.len() == 1 || !into_itself)).then(|| names.join("/"))
        };

        let mut change = OrganizationChange::default();
        let mut next = g.clone();
        for p in &mut next {
            let Some(group) = p.group.as_deref().and_then(renamed) else { continue };
            change.before.profiles.push(Organization::from(&*p));
            p.group = Some(group);
            change.after.profiles.push(Organization::from(&*p));
        }
        anyhow::ensure!(!change.after.profiles.is_empty(), "The group {from} has no servers any more; reload organization");

        // Folder settings follow. A group renamed into itself stays the parent
        // of its new name, which goes by the settings it leaves there.
        let mut new = old.clone();
        if !into_itself {
            new.folders.retain(|path, _| !within(path, from));
            for (path, info) in &old.folders {
                if let Some(path) = renamed(path) { new.folders.entry(path).or_insert_with(|| info.clone()); }
            }
        }

        // Gateways too, but groups that stay nested under the old name may
        // inherit the one it has.
        let staying = into_itself
            && (old.keeps(from) || g.iter().filter_map(|p| p.group.as_deref()).any(|name| within(name, from) && renamed(name).is_none()));
        new.drop_leftovers(&next, &old, &g);
        new.gateways.retain(|name, _| staying || renamed(name).is_none());
        for (name, id) in old.gateways.iter().filter(|(name, _)| old.has(&g, name)) {
            let Some(name) = renamed(name) else { continue };
            // Renaming onto an existing group merges the two. If that group has
            // a gateway of its own it keeps it, and the renamed servers use it.
            new.gateways.entry(name).or_insert_with(|| id.clone());
        }
        // A group that leaves the parent it inherited a gateway from keeps using
        // that gateway, unless its new name comes with one.
        if closest_gateway(&new.gateways, to).is_none() {
            if let Some(id) = closest_gateway(&old.gateways, from) {
                new.gateways.insert(to.into(), id.clone());
            }
        }
        self.save(&mut g, next, &old, new, change)
    }

    /// Save servers together with what belongs to their groups, and note in
    /// `change` what that touched. A group's gateway and settings go with its
    /// last server: kept, they would apply to the next group with that name. An
    /// empty folder that has a place in the list is still there, and keeps them.
    fn save(
        &self,
        g: &mut Vec<ConnectionProfile>,
        next: Vec<ConnectionProfile>,
        old: &Groups,
        mut new: Groups,
        mut change: OrganizationChange,
    ) -> Result<OrganizationChange> {
        let kept: Vec<String> = new.folders.iter().filter(|(_, info)| info.order.is_some()).map(|(path, _)| path.clone()).collect();
        let stays = |group: &str| in_use(&next, group) || kept.iter().any(|path| within(path, group));
        new.gateways.retain(|group, _| !old.has(g, group) || stays(group));
        new.folders.retain(|path, _| stays(path));
        for group in old.gateways.keys().chain(new.gateways.keys()) {
            let (was, is) = (old.gateways.get(group), new.gateways.get(group));
            if was == is {
                continue;
            }
            // A group this change creates has nothing to put back: undo empties
            // it, unless servers were added since, and those keep its gateway.
            if old.has(g, group) {
                change.before.gateways.insert(group.clone(), was.cloned());
            }
            change.after.gateways.insert(group.clone(), is.cloned());
        }
        for path in old.folders.keys().chain(new.folders.keys()) {
            let (was, is) = (old.folders.get(path), new.folders.get(path));
            if was != is {
                change.before.folders.insert(path.clone(), was.cloned());
                change.after.folders.insert(path.clone(), is.cloned());
            }
        }
        if let Err(e) = self.write_groups(&new, old).and_then(|_| self.write(&next)) {
            // The servers stay where they were, so what belongs to their groups
            // has to as well.
            self.write_groups(old, &new)?;
            return Err(e);
        }
        *g = next;
        Ok(change)
    }

    /// Persist a manual rail order: each listed profile gets `sort_order` =
    /// its index. Ids not in the store are skipped; one write for the batch.
    pub async fn reorder(&self, ids: &[String]) -> Result<()> {
        let mut g = self.inner.lock().await;
        for (i, id) in ids.iter().enumerate() {
            if let Some(p) = g.iter_mut().find(|p| &p.id == id) {
                p.sort_order = Some(i as u32);
            }
        }
        self.write(&g)?;
        Ok(())
    }

    pub async fn delete(&self, id: &str) -> Result<()> {
        let mut g = self.inner.lock().await;
        let next = g.iter().filter(|p| p.id != id).cloned().collect();
        let old = Groups { gateways: self.group_gateways().unwrap_or_default(), folders: self.folders().unwrap_or_default() };
        self.save(&mut g, next, &old, old.clone(), OrganizationChange::default())?;
        Ok(())
    }

    fn write(&self, profiles: &[ConnectionProfile]) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(&for_disk(profiles, &self.exposed.lock().unwrap()))?;
        crate::fsutil::write_atomic(&self.path, &bytes)
            .with_context(|| format!("writing {}", self.path.display()))?;
        Ok(())
    }
}

/// Keychain purpose holding a profile's secret (saved password or key
/// passphrase), or `None` when its auth method keeps no secret of its own.
pub fn secret_purpose(profile: &ConnectionProfile) -> Option<String> {
    match &profile.auth {
        AuthMethod::Password { .. } => Some(credentials::profile_password_purpose(&profile.id)),
        AuthMethod::Key { .. } => Some(credentials::profile_passphrase_purpose(&profile.id)),
        _ => None,
    }
}

/// Every keychain purpose a profile's own secret can live under, whatever its
/// current auth method. Used to clean up on delete and on an auth-kind switch.
pub fn all_secret_purposes(profile_id: &str) -> [String; 2] {
    [
        credentials::profile_password_purpose(profile_id),
        credentials::profile_passphrase_purpose(profile_id),
    ]
}

/// Whether the secret slot of `auth` holds nothing.
fn secret_is_empty(auth: &AuthMethod) -> bool {
    match auth {
        AuthMethod::Password { password } => password.is_empty(),
        AuthMethod::Key { passphrase, .. } => passphrase.as_deref().is_none_or(str::is_empty),
        _ => true,
    }
}

fn set_secret_value(auth: &mut AuthMethod, value: String) {
    match auth {
        AuthMethod::Password { password } => *password = value,
        AuthMethod::Key { passphrase, .. } => *passphrase = Some(value),
        _ => {}
    }
}

/// Keychain side of one profile's secret (keychain mode only): write it under
/// the profile's purpose and record it in the manifest so backups pick it up,
/// or clear both when it is empty. An empty value on an unresolved profile
/// (`keep_unresolved`) is skipped so a failed read can't delete its entry.
pub fn sync_profile_secret(profile: &ConnectionProfile, db: &Db, keep_unresolved: bool) -> Result<()> {
    sync_proxy_secret(profile, db, keep_unresolved)?;
    // An entry left under the other auth kind (e.g. password -> key) is stale.
    let current = secret_purpose(profile);
    for stale in all_secret_purposes(&profile.id) {
        if current.as_ref() != Some(&stale) {
            credentials::delete_secret(&stale);
            db.forget_keychain(credentials::SERVICE, &stale)?;
        }
    }
    let Some(purpose) = current else {
        return Ok(());
    };
    if secret_is_empty(&profile.auth) {
        if keep_unresolved {
            return Ok(());
        }
        credentials::delete_secret(&purpose);
        return db.forget_keychain(credentials::SERVICE, &purpose);
    }
    let value = match &profile.auth {
        AuthMethod::Password { password } => password.as_str(),
        AuthMethod::Key { passphrase, .. } => passphrase.as_deref().unwrap_or_default(),
        _ => return Ok(()),
    };
    credentials::set_secret(&purpose, value)?;
    db.record_keychain(credentials::SERVICE, &purpose)
}

/// Keychain side of a profile's proxy password and Access service-token
/// secret, like `sync_profile_secret`.
fn sync_proxy_secret(profile: &ConnectionProfile, db: &Db, keep_unresolved: bool) -> Result<()> {
    let password = profile.proxy.as_ref().and_then(|p| p.password.as_deref());
    sync_optional_secret(
        &credentials::profile_proxy_password_purpose(&profile.id),
        password,
        db,
        keep_unresolved,
    )?;
    let token = profile.proxy_command.as_ref().and_then(|c| c.service_token_secret.as_deref());
    sync_optional_secret(
        &credentials::profile_cf_token_secret_purpose(&profile.id),
        token,
        db,
        keep_unresolved,
    )
}

fn sync_optional_secret(purpose: &str, value: Option<&str>, db: &Db, keep_unresolved: bool) -> Result<()> {
    match value.filter(|v| !v.is_empty()) {
        Some(value) => {
            credentials::set_secret(purpose, value)?;
            db.record_keychain(credentials::SERVICE, purpose)
        }
        None if keep_unresolved => Ok(()),
        None => {
            credentials::delete_secret(purpose);
            db.forget_keychain(credentials::SERVICE, purpose)
        }
    }
}

/// Fill in the secrets of `p` that the file doesn't have. Goes through all of
/// them, and reports the first that couldn't be read.
fn fill_from_keychain(p: &mut ConnectionProfile, secrets: &dyn SecretStore) -> Result<()> {
    let mut failed = Ok(());
    let mut read = |purpose: String| match secrets.get(&purpose) {
        Ok(v) => v,
        Err(e) => {
            if failed.is_ok() {
                failed = Err(e);
            }
            None
        }
    };
    if let Some(proxy) = p.proxy.as_mut().filter(|x| x.password.is_none()) {
        proxy.password = read(credentials::profile_proxy_password_purpose(&p.id));
    }
    if let Some(cmd) = p.proxy_command.as_mut().filter(|c| c.service_token_id.is_some() && c.service_token_secret.is_none()) {
        cmd.service_token_secret = read(credentials::profile_cf_token_secret_purpose(&p.id));
    }
    if let Some(purpose) = secret_purpose(p).filter(|_| secret_is_empty(&p.auth)) {
        if let Some(v) = read(purpose) {
            set_secret_value(&mut p.auth, v);
        }
    }
    failed
}

/// What lands in `profiles.json`: everything but the secrets. The exception is
/// a secret an older version left there that has nowhere else to go
/// (`exposed`), for as long as it hasn't changed.
fn for_disk(profiles: &[ConnectionProfile], exposed: &BTreeMap<String, Secrets>) -> Vec<ConnectionProfile> {
    let nothing = Secrets::default();
    profiles
        .iter()
        .cloned()
        .map(|mut p| {
            crate::credential_refs::clear_embedded_secret(&mut p);
            let now = Secrets::of(&p);
            let old = exposed.get(&p.id).unwrap_or(&nothing);
            let keep = |now: Option<String>, old: &Option<String>| now.filter(|v| old.as_ref() == Some(v));
            let auth = keep(now.auth, &old.auth);
            match &mut p.auth {
                AuthMethod::Password { password } => *password = auth.unwrap_or_default(),
                AuthMethod::Key { passphrase, .. } => *passphrase = auth,
                _ => {}
            }
            if let Some(proxy) = p.proxy.as_mut() {
                proxy.password = keep(now.proxy, &old.proxy);
            }
            if let Some(cmd) = p.proxy_command.as_mut() {
                cmd.service_token_secret = keep(now.token, &old.token);
            }
            p
        })
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Organization {
    pub id: String,
    pub group: Option<String>,
    pub sort_order: Option<u32>,
}
impl From<&ConnectionProfile> for Organization {
    fn from(p: &ConnectionProfile) -> Self { Self { id: p.id.clone(), group: p.group.clone(), sort_order: p.sort_order } }
}

/// What the server list saves about a folder itself. Servers only name the
/// folder they are in.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderInfo {
    /// Its servers are production. Unset = whatever the folder above says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub production: Option<bool>,
    /// The place of an empty folder among the servers' `sort_order`. A folder
    /// that has one stays in the list without servers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<u32>,
}

/// What is saved per group, beside the servers in it.
#[derive(Clone, Debug, Default)]
struct Groups {
    gateways: BTreeMap<String, String>,
    folders: BTreeMap<String, FolderInfo>,
}

impl Groups {
    /// Whether `group` is a folder that stays without servers, or holds one.
    fn keeps(&self, group: &str) -> bool {
        self.folders.iter().any(|(path, info)| info.order.is_some() && within(path, group))
    }

    /// Whether `group` is there: with servers, or as a folder that stays.
    fn has(&self, servers: &[ConnectionProfile], group: &str) -> bool {
        in_use(servers, group) || self.keeps(group)
    }

    /// Take out gateways that a group that is gone left under a name in use
    /// again. Older versions kept them on a rename, and they would route the
    /// group that has the name now.
    fn drop_leftovers(&mut self, servers: &[ConnectionProfile], old: &Groups, old_servers: &[ConnectionProfile]) {
        let mut gateways = std::mem::take(&mut self.gateways);
        gateways.retain(|group, _| old.has(old_servers, group) || !self.has(servers, group));
        self.gateways = gateways;
    }
}

/// One side of a server list change: where servers sit, and the gateway and
/// settings of each group it touched (`None` = none of its own).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Arrangement {
    pub profiles: Vec<Organization>,
    #[serde(default)]
    pub gateways: BTreeMap<String, Option<String>>,
    #[serde(default)]
    pub folders: BTreeMap<String, Option<FolderInfo>>,
}

/// A saved rail change. Undo puts `before` back while `after` still holds.
#[derive(Clone, Debug, Default, Serialize)]
pub struct OrganizationChange {
    pub before: Arrangement,
    pub after: Arrangement,
}

/// The names in a group path. Spaces around a slash don't count: access grants
/// name their groups like `Agency / Client X`.
fn parts(group: &str) -> impl Iterator<Item = &str> {
    group.split('/').map(str::trim).filter(|part| !part.is_empty())
}

/// Whether the group `name` is `group` or nested in it: `Acme/Production` is
/// within `Acme`, `Acme2` isn't.
fn within(name: &str, group: &str) -> bool {
    let (mut name, mut group) = (parts(name), parts(group).peekable());
    group.peek().is_some() && group.all(|part| name.next() == Some(part))
}

/// Set each entry to its new value, or take it out.
fn put_entries<T: Clone>(saved: &mut BTreeMap<String, T>, changes: &BTreeMap<String, Option<T>>) {
    for (group, value) in changes {
        match value {
            Some(value) => saved.insert(group.clone(), value.clone()),
            None => saved.remove(group),
        };
    }
}

/// Whether any server is in `group` or in a group nested in it.
fn in_use(profiles: &[ConnectionProfile], group: &str) -> bool {
    profiles.iter().any(|p| p.group.as_deref().is_some_and(|name| within(name, group)))
}

/// The gateway `group` uses: its own, or else its closest parent's.
fn closest_gateway<'a>(groups: &'a BTreeMap<String, String>, group: &str) -> Option<&'a String> {
    let around = groups.iter().filter(|(name, _)| within(group, name));
    groups.get(group).or(around.max_by_key(|(name, _)| parts(name).count()).map(|(_, id)| id))
}

fn inherit_gateway(mut p: ConnectionProfile, groups: &BTreeMap<String, String>) -> ConnectionProfile {
    if !matches!(p.protocol.as_str(), "sftp" | "ssh" | "") || p.jump_profile.is_some() || p.jump_host.is_some() || p.proxy.is_some() || p.proxy_command.is_some() { return p; }
    // The gateway itself may live in the group it serves.
    if let Some(id) = closest_gateway(groups, p.group.as_deref().unwrap_or("")).filter(|id| **id != p.id) {
        p.jump_profile = Some(id.clone());
    }
    p
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(auth: serde_json::Value) -> ConnectionProfile {
        serde_json::from_value(serde_json::json!({
            "id": "p1",
            "name": "box",
            "protocol": "sftp",
            "host": "example.test",
            "port": 22,
            "username": "ivo",
            "auth": auth
        }))
        .unwrap()
    }

    #[test]
    fn group_gateway_inherits_nearest_parent_and_preserves_explicit_routes() {
        let mut p = profile(serde_json::json!({"kind":"agent"}));
        p.group = Some("Production/Europe/Web".into());
        let groups = std::collections::BTreeMap::from([("Production".into(), "global".into()), ("Production/Europe".into(), "regional".into())]);
        assert_eq!(inherit_gateway(p.clone(), &groups).jump_profile.as_deref(), Some("regional"));
        p.jump_profile = Some("explicit".into());
        assert_eq!(inherit_gateway(p.clone(), &groups).jump_profile.as_deref(), Some("explicit"));
        p.jump_profile = None; p.id = "regional".into();
        assert!(inherit_gateway(p, &groups).jump_profile.is_none());
    }

    #[tokio::test]
    async fn organization_undo_preserves_profile_edits_and_refuses_stale_state() {
        let dir = std::env::temp_dir().join(format!("faro-organization-{}", uuid::Uuid::new_v4()));
        let store = bare_store(&dir);
        let mut p = profile(serde_json::json!({"kind": "agent"}));
        store.upsert(p.clone()).await.unwrap();
        let after = Organization { id: p.id.clone(), group: Some("Production".into()), sort_order: Some(1) };
        let change = store.organize(&Arrangement { profiles: vec![after.clone()], ..Default::default() }, None).await.unwrap();
        p.group = after.group.clone(); p.sort_order = after.sort_order;
        p.notes = Some("Updated runbook".into());
        store.upsert(p.clone()).await.unwrap();
        store.organize(&change.before, Some(&change.after)).await.unwrap();
        let restored = store.get(&p.id).await.unwrap().unwrap();
        assert_eq!(restored.notes.as_deref(), Some("Updated runbook"));
        assert_eq!(restored.group, None);
        assert!(store.organize(&change.before, Some(&change.after)).await.is_err());
        assert_eq!(bare_store(&dir).get(&p.id).await.unwrap().unwrap().notes, restored.notes);
        std::fs::remove_file(dir.join("profiles.json")).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    /// A store in its own folder with SSH servers as (id, group), `""` =
    /// ungrouped, and group gateways as (group, id).
    async fn grouped(servers: &[(&str, &str)], gateways: &[(&str, &str)]) -> (ProfileStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("faro-groups-{}", uuid::Uuid::new_v4()));
        let store = bare_store(&dir);
        for (id, group) in servers {
            let mut p = ssh(id, None);
            p.group = Some(group.to_string()).filter(|g| !g.is_empty());
            store.upsert(p).await.unwrap();
        }
        for (group, id) in gateways {
            store.set_group_gateway(group.to_string(), Some(id.to_string())).await.unwrap();
        }
        (store, dir)
    }

    /// Each grouped server as "id: group via the gateway it connects through",
    /// then each gateway on file as "group = id".
    async fn layout(store: &ProfileStore) -> Vec<String> {
        let mut out = Vec::new();
        for p in store.list().await.unwrap() {
            let Some(group) = p.group.clone() else { continue };
            let via = hops(&store.with_jump_resolved(p.clone()).await).unwrap().first().cloned().unwrap_or("nothing".into());
            out.push(format!("{}: {group} via {via}", p.id));
        }
        out.extend(store.group_gateways().unwrap().iter().map(|(group, id)| format!("{group} = {id}")));
        out
    }

    async fn undo(store: &ProfileStore, change: &OrganizationChange) -> Result<OrganizationChange> {
        store.organize(&change.before, Some(&change.after)).await
    }

    #[tokio::test]
    async fn renaming_a_group_takes_its_gateway_and_nested_groups_along() {
        let (store, dir) = grouped(
            &[("gw", ""), ("eu", ""), ("web", "Acme"), ("db", "Acme/Production"), ("app", "Acme/Production/EU"), ("lab", "Acme2")],
            &[("Acme", "gw"), ("Acme/Production/EU", "eu"), ("Acme2", "eu")],
        ).await;
        let original = layout(&store).await;
        let renamed = [
            "web: Globex via gw", "db: Globex/Production via gw", "app: Globex/Production/EU via eu", "lab: Acme2 via eu",
            "Acme2 = eu", "Globex = gw", "Globex/Production/EU = eu",
        ];

        let change = store.rename_group("Acme", " Globex ").await.unwrap();
        assert_eq!(layout(&store).await, renamed);
        assert_eq!(layout(&bare_store(&dir)).await, renamed, "after a restart");
        undo(&store, &change).await.unwrap();
        assert_eq!(layout(&store).await, original);

        // The old name is free again: the next group with it starts without a gateway.
        let change = store.rename_group("Acme", "Globex").await.unwrap();
        let mut new = ssh("new", None);
        new.group = Some("Acme".into());
        store.upsert(new).await.unwrap();
        assert!(layout(&store).await.contains(&"new: Acme via nothing".to_string()));

        // Undo doesn't overwrite a gateway chosen since, nor take one away from
        // a server that was added to the renamed group.
        store.set_group_gateway("Globex".into(), Some("eu".into())).await.unwrap();
        assert!(undo(&store, &change).await.is_err());
        store.set_group_gateway("Globex".into(), Some("gw".into())).await.unwrap();
        let mut late = ssh("late", None);
        late.group = Some("Globex".into());
        store.upsert(late).await.unwrap();
        undo(&store, &change).await.unwrap();
        let after = layout(&store).await;
        assert!(after.contains(&"web: Acme via gw".to_string()) && after.contains(&"late: Globex via gw".to_string()), "{after:?}");

        assert!(store.rename_group("Initech", "Umbrella").await.is_err(), "no such group");
        assert!(store.rename_group("Acme", "  ").await.is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn renaming_onto_a_group_keeps_that_groups_own_gateway() {
        let (store, dir) = grouped(
            &[("gw", ""), ("eu", ""), ("web", "Acme"), ("db", "Globex"), ("app", "Initech")],
            &[("Acme", "gw"), ("Globex", "eu")],
        ).await;
        let original = layout(&store).await;

        let change = store.rename_group("Acme", "Globex").await.unwrap();
        assert_eq!(layout(&store).await, ["web: Globex via eu", "db: Globex via eu", "app: Initech via nothing", "Globex = eu"]);
        undo(&store, &change).await.unwrap();
        assert_eq!(layout(&store).await, original);

        // A group without one takes the gateway of the group that joins it.
        let change = store.rename_group("Acme", "Initech").await.unwrap();
        assert_eq!(layout(&store).await, ["web: Initech via gw", "db: Globex via eu", "app: Initech via gw", "Globex = eu", "Initech = gw"]);
        undo(&store, &change).await.unwrap();
        assert_eq!(layout(&store).await, original);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_gateway_left_under_an_unused_name_never_routes_a_renamed_group() {
        let (store, dir) = grouped(
            &[("gw", ""), ("old", ""), ("web", "Acme"), ("db", "Acme/Production"), ("app", "Initech"), ("lab", "Globex/Lab")],
            &[("Acme", "gw"), ("Acme/Lab", "old"), ("Umbrella", "old"), ("Umbrella/Production", "old")],
        ).await;

        // Acme's servers keep Acme's gateway under a name that has a leftover.
        let change = store.rename_group("Acme", "Umbrella").await.unwrap();
        let renamed = ["web: Umbrella via gw", "db: Umbrella/Production via gw", "app: Initech via nothing", "lab: Globex/Lab via nothing", "Umbrella = gw"];
        assert_eq!(layout(&store).await, renamed);
        // Undo doesn't put the leftover back on a server that was added since.
        let mut late = ssh("late", None);
        late.group = Some("Umbrella".into());
        store.upsert(late).await.unwrap();
        undo(&store, &change).await.unwrap();
        assert!(layout(&store).await.contains(&"late: Umbrella via gw".to_string()));
        store.delete("late").await.unwrap();
        assert_eq!(
            layout(&store).await,
            ["web: Acme via gw", "db: Acme/Production via gw", "app: Initech via nothing", "lab: Globex/Lab via nothing", "Acme = gw"],
        );

        // Same for a leftover on the parent, and for a group without a gateway.
        for leftover in ["Umbrella", "Hooli"] {
            store.set_group_gateway(leftover.into(), Some("old".into())).await.unwrap();
        }
        store.rename_group("Acme/Production", "Umbrella/Production").await.unwrap();
        store.rename_group("Initech", "Hooli").await.unwrap();
        assert_eq!(
            layout(&store).await,
            ["web: Acme via gw", "db: Umbrella/Production via gw", "app: Hooli via nothing", "lab: Globex/Lab via nothing", "Acme = gw", "Umbrella/Production = gw"],
        );
        // Nor does a leftover inside a renamed group land on the group it joins.
        store.set_group_gateway("Acme/Lab".into(), Some("old".into())).await.unwrap();
        store.rename_group("Acme", "Globex").await.unwrap();
        assert!(layout(&store).await.contains(&"lab: Globex/Lab via gw".to_string()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn renaming_a_nested_group_never_leaves_it_without_a_gateway() {
        let (store, dir) = grouped(
            &[("gw", ""), ("eu", ""), ("web", "Acme"), ("db", "Acme/Production"), ("app", "Globex")],
            &[("Acme", "gw"), ("Globex", "eu")],
        ).await;
        let original = layout(&store).await;
        for (from, to, expected) in [
            // Still under Acme: inherits as before.
            ("Acme/Production", "Acme/Live", ["web: Acme via gw", "db: Acme/Live via gw", "app: Globex via eu", "Acme = gw", "Globex = eu"].to_vec()),
            // Out of Acme: keeps what it inherited there.
            ("Acme/Production", "Live", ["web: Acme via gw", "db: Live via gw", "app: Globex via eu", "Acme = gw", "Globex = eu", "Live = gw"].to_vec()),
            // Under a parent with a gateway: inherits from the new one.
            ("Acme/Production", "Globex/Live", ["web: Acme via gw", "db: Globex/Live via eu", "app: Globex via eu", "Acme = gw", "Globex = eu"].to_vec()),
            // Into itself: only Acme's own servers move, and Production still inherits.
            ("Acme", "Acme/EU", ["web: Acme/EU via gw", "db: Acme/Production via gw", "app: Globex via eu", "Acme = gw", "Acme/EU = gw", "Globex = eu"].to_vec()),
        ] {
            let change = store.rename_group(from, to).await.unwrap();
            assert_eq!(layout(&store).await, expected, "{from} to {to}");
            undo(&store, &change).await.unwrap();
            assert_eq!(layout(&store).await, original, "undo {from} to {to}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn spaces_around_a_slash_dont_count() {
        let (store, dir) = grouped(
            &[("gw", ""), ("eu", ""), ("db", "Agency"), ("web", "Agency / Client X"), ("app", "Agency/Client X/EU"), ("lab", "Agency Labs")],
            &[("Agency", "gw")],
        ).await;
        let original = layout(&store).await;
        assert_eq!(
            original,
            ["db: Agency via gw", "web: Agency / Client X via gw", "app: Agency/Client X/EU via gw", "lab: Agency Labs via nothing", "Agency = gw"],
        );
        let change = store.rename_group("Agency", "Studio").await.unwrap();
        assert_eq!(
            layout(&store).await,
            ["db: Studio via gw", "web: Studio/Client X via gw", "app: Studio/Client X/EU via gw", "lab: Agency Labs via nothing", "Studio = gw"],
        );
        undo(&store, &change).await.unwrap();
        assert_eq!(layout(&store).await, original);

        // The closest one counts, however it is written.
        store.set_group_gateway("Agency /Client X".into(), Some("eu".into())).await.unwrap();
        assert_eq!(layout(&store).await[..3], ["db: Agency via gw", "web: Agency / Client X via eu", "app: Agency/Client X/EU via eu"]);
        // It goes with the last server in there, and a slash alone holds nobody.
        store.set_group_gateway("/".into(), Some("eu".into())).await.unwrap();
        store.delete("web").await.unwrap();
        assert_eq!(layout(&store).await[1..], ["app: Agency/Client X/EU via eu", "lab: Agency Labs via nothing", "/ = eu", "Agency = gw", "Agency /Client X = eu"]);
        store.delete("app").await.unwrap();
        assert_eq!(layout(&store).await, ["db: Agency via gw", "lab: Agency Labs via nothing", "/ = eu", "Agency = gw"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_groups_gateway_goes_with_its_last_server() {
        let (store, dir) = grouped(&[("gw", ""), ("web", "Acme"), ("db", "Acme/Production")], &[("Acme", "gw")]).await;
        let original = layout(&store).await;
        let ungroup = |id: &str| Arrangement {
            profiles: vec![Organization { id: id.into(), group: None, sort_order: None }],
            ..Default::default()
        };
        // Production still inherits from Acme after Acme's own server leaves.
        let first = store.organize(&ungroup("web"), None).await.unwrap();
        assert_eq!(layout(&store).await, ["db: Acme/Production via gw", "Acme = gw"]);
        let last = store.organize(&ungroup("db"), None).await.unwrap();
        assert!(layout(&store).await.is_empty());
        undo(&store, &last).await.unwrap();
        undo(&store, &first).await.unwrap();
        assert_eq!(layout(&store).await, original);

        store.delete("web").await.unwrap();
        assert_eq!(layout(&store).await, ["db: Acme/Production via gw", "Acme = gw"]);
        store.delete("db").await.unwrap();
        assert!(layout(&store).await.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn mark(production: Option<bool>, order: Option<u32>) -> FolderInfo {
        FolderInfo { production, order }
    }

    /// The folder file as "path: production order".
    fn marks(store: &ProfileStore) -> Vec<String> {
        store.folders().unwrap().iter().map(|(path, m)| format!("{path}: {:?} {:?}", m.production, m.order)).collect()
    }

    #[tokio::test]
    async fn folder_settings_follow_a_rename_and_go_with_the_last_server() {
        let (store, dir) = grouped(&[("web", "Acme"), ("db", "Acme/Production"), ("lab", "Acme2")], &[]).await;
        let set = Arrangement {
            folders: [
                ("Acme/Production".to_string(), Some(mark(Some(true), None))),
                ("Acme/Archive".to_string(), Some(mark(None, Some(3)))),
                ("Acme2".to_string(), Some(mark(Some(true), None))),
                // Neither servers nor a place in the list: there is no such folder.
                ("Nowhere".to_string(), Some(mark(Some(true), None))),
            ].into(),
            ..Default::default()
        };
        store.organize(&set, None).await.unwrap();
        let original = marks(&store);
        assert_eq!(original, ["Acme/Archive: None Some(3)", "Acme/Production: Some(true) None", "Acme2: Some(true) None"]);

        let change = store.rename_group("Acme", "Globex").await.unwrap();
        let renamed = ["Acme2: Some(true) None", "Globex/Archive: None Some(3)", "Globex/Production: Some(true) None"];
        assert_eq!(marks(&store), renamed);
        assert_eq!(marks(&bare_store(&dir)), renamed, "after a restart");
        undo(&store, &change).await.unwrap();
        assert_eq!(marks(&store), original);

        // Renamed into itself, the settings stay with the parent.
        let change = store.rename_group("Acme/Production", "Acme/Production/EU").await.unwrap();
        assert_eq!(marks(&store), original);
        undo(&store, &change).await.unwrap();

        // Ungrouping the last server takes the mark along, and undo brings it back.
        let ungroup = Arrangement { profiles: vec![Organization { id: "db".into(), group: None, sort_order: None }], ..Default::default() };
        let change = store.organize(&ungroup, None).await.unwrap();
        assert_eq!(marks(&store), ["Acme/Archive: None Some(3)", "Acme2: Some(true) None"]);
        undo(&store, &change).await.unwrap();
        assert_eq!(marks(&store), original);
        store.delete("lab").await.unwrap();
        assert_eq!(marks(&store), original[..2]);

        // Undo never overwrites a mark that changed since.
        let change = store.rename_group("Acme", "Globex").await.unwrap();
        let off = Arrangement { folders: [("Globex/Production".to_string(), Some(mark(Some(false), None)))].into(), ..Default::default() };
        store.organize(&off, None).await.unwrap();
        assert!(undo(&store, &change).await.is_err());

        // A file that can't be read is left for repair. Servers can still move.
        std::fs::write(dir.join("profile-folders.json"), "{broken").unwrap();
        store.organize(&ungroup, None).await.unwrap();
        assert!(store.organize(&off, None).await.is_err());
        assert!(store.rename_group("Globex", "Acme").await.unwrap_err().to_string().contains("repair profile-folders.json"));
        assert_eq!(std::fs::read_to_string(dir.join("profile-folders.json")).unwrap(), "{broken");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn an_empty_folder_with_a_place_keeps_its_gateway() {
        let (store, dir) = grouped(&[("gw", ""), ("web", "Acme/Production")], &[("Acme", "gw")]).await;
        // The compact list keeps the folder a drag empties.
        let out = Arrangement {
            profiles: vec![Organization { id: "web".into(), group: None, sort_order: Some(0) }],
            folders: [("Acme/Production".to_string(), Some(mark(None, Some(1))))].into(),
            ..Default::default()
        };
        let change = store.organize(&out, None).await.unwrap();
        assert_eq!(layout(&store).await, ["Acme = gw"]);
        undo(&store, &change).await.unwrap();
        assert_eq!(layout(&store).await, ["web: Acme/Production via gw", "Acme = gw"]);
        assert!(marks(&store).is_empty());

        store.organize(&out, None).await.unwrap();
        // Removing the folder takes its parent's gateway: nothing is left in it.
        let gone = Arrangement { folders: [("Acme/Production".to_string(), None)].into(), ..Default::default() };
        let change = store.organize(&gone, None).await.unwrap();
        assert!(layout(&store).await.is_empty());
        undo(&store, &change).await.unwrap();
        assert_eq!(layout(&store).await, ["Acme = gw"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_rename_counts_the_empty_folders_in_the_list() {
        // An empty folder, the gateways, the rename and what it should leave.
        type Case<'a> = (&'a str, &'a [(&'a str, &'a str)], (&'a str, &'a str), &'a [&'a str]);
        let cases: [Case; 3] = [
            // One inside the group takes its own gateway along.
            ("Acme/Archive", &[("Acme", "gw"), ("Acme/Archive", "eu")], ("Acme", "Globex"),
                &["web: Globex via gw", "Globex = gw", "Globex/Archive = eu"]),
            // One with the new name is there to merge into: its gateway wins.
            ("Globex", &[("Acme", "gw"), ("Globex", "eu")], ("Acme", "Globex"),
                &["web: Globex via eu", "Globex = eu"]),
            // One that stays behind goes on inheriting.
            ("Acme/Archive", &[("Acme", "gw")], ("Acme", "Acme/EU"),
                &["web: Acme/EU via gw", "Acme = gw", "Acme/EU = gw"]),
        ];
        let keep = |empty: &str| Arrangement { folders: [(empty.to_string(), Some(mark(None, Some(9))))].into(), ..Default::default() };
        for (empty, gateways, (from, to), expected) in cases {
            let (store, dir) = grouped(&[("gw", ""), ("eu", ""), ("web", "Acme")], &[]).await;
            store.organize(&keep(empty), None).await.unwrap();
            for (group, id) in gateways {
                store.set_group_gateway(group.to_string(), Some(id.to_string())).await.unwrap();
            }
            let original = layout(&store).await;
            let change = store.rename_group(from, to).await.unwrap();
            assert_eq!(layout(&store).await, expected, "{from} to {to}, with an empty {empty}");
            undo(&store, &change).await.unwrap();
            assert_eq!(layout(&store).await, original, "{from} to {to} undone, with an empty {empty}");
            std::fs::remove_dir_all(dir).unwrap();
        }

        // A gateway left under an unused name doesn't get the empty folder either.
        let (store, dir) = grouped(&[("gw", ""), ("eu", ""), ("web", "Acme")], &[("Acme", "gw"), ("Globex/Archive", "eu")]).await;
        store.organize(&keep("Acme/Archive"), None).await.unwrap();
        store.rename_group("Acme", "Globex").await.unwrap();
        assert_eq!(layout(&store).await, ["web: Globex via gw", "Globex = gw"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_new_group_never_gets_a_gateway_left_under_its_name() {
        let (store, dir) = grouped(
            &[("gw", ""), ("old", ""), ("web", "Acme"), ("db", "")],
            &[("Acme", "gw"), ("Globex", "old"), ("Hooli", "old"), ("Umbrella", "old")],
        ).await;
        let put = |id: &str, group: &str| vec![Organization { id: id.into(), group: Some(group.into()), sort_order: None }];
        // A server filed into a new group, next to a new empty folder.
        let new = Arrangement {
            profiles: put("db", "Globex/EU"),
            folders: [("Hooli".to_string(), Some(mark(None, Some(4))))].into(),
            ..Default::default()
        };
        let change = store.organize(&new, None).await.unwrap();
        assert_eq!(layout(&store).await, ["web: Acme via gw", "db: Globex/EU via nothing", "Acme = gw", "Umbrella = old"]);
        undo(&store, &change).await.unwrap();
        assert_eq!(layout(&store).await, ["web: Acme via gw", "Acme = gw", "Umbrella = old"]);

        // One that the change asks for is no leftover, even if it is the same.
        let asked = Arrangement {
            profiles: put("web", "Umbrella"),
            gateways: [("Umbrella".to_string(), Some("old".to_string()))].into(),
            ..Default::default()
        };
        store.organize(&asked, None).await.unwrap();
        assert_eq!(layout(&store).await, ["web: Umbrella via old", "Umbrella = old"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_rename_that_cannot_be_saved_changes_nothing() {
        let (store, dir) = grouped(&[("gw", ""), ("web", "Acme")], &[("Acme", "gw")]).await;
        let production = Arrangement { folders: [("Acme".to_string(), Some(mark(Some(true), None)))].into(), ..Default::default() };
        store.organize(&production, None).await.unwrap();
        let original = layout(&store).await;
        // A folder in the way of profiles.json: the gateways save, the servers don't.
        let profiles = dir.join("profiles.json");
        std::fs::remove_file(&profiles).unwrap();
        std::fs::create_dir(&profiles).unwrap();
        assert!(store.rename_group("Acme", "Globex").await.is_err());
        assert_eq!(layout(&store).await, original);
        assert_eq!(marks(&store), ["Acme: Some(true) None"]);
        std::fs::remove_dir(&profiles).unwrap();

        // Unreadable gateways can't follow a rename. They stay on disk for
        // repair, and servers can still be moved and deleted.
        let gateways = dir.join("profile-groups.json");
        std::fs::write(&gateways, "{broken").unwrap();
        assert!(store.rename_group("Acme", "Globex").await.unwrap_err().to_string().contains("repair profile-groups.json"));
        let mut to_globex = Arrangement {
            profiles: vec![Organization { id: "web".into(), group: Some("Globex".into()), sort_order: None }],
            ..Default::default()
        };
        store.organize(&to_globex, None).await.unwrap();
        to_globex.gateways.insert("Globex".into(), Some("gw".into()));
        assert!(store.organize(&to_globex, None).await.is_err());
        store.delete("web").await.unwrap();
        assert_eq!(std::fs::read_to_string(&gateways).unwrap(), "{broken");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A keychain in memory. `refuses` names a secret it won't take.
    struct TestKeychain {
        works: bool,
        refuses: &'static str,
        entries: std::sync::Mutex<BTreeMap<String, String>>,
    }

    impl TestKeychain {
        fn new(works: bool) -> Self {
            Self { works, refuses: "-", entries: Default::default() }
        }
    }

    impl SecretStore for TestKeychain {
        fn get(&self, purpose: &str) -> Result<Option<String>> {
            anyhow::ensure!(self.works, "locked");
            Ok(self.entries.lock().unwrap().get(purpose).cloned())
        }
        fn set(&self, purpose: &str, value: &str) -> Result<()> {
            anyhow::ensure!(self.works && value != self.refuses, "refused");
            self.entries.lock().unwrap().insert(purpose.into(), value.into());
            Ok(())
        }
        fn works(&self) -> bool {
            self.works
        }
    }

    fn bare_store(dir: &std::path::Path) -> ProfileStore {
        ProfileStore::open(dir, &Db::open_in_memory().unwrap(), &TestKeychain::new(false)).unwrap()
    }

    const OLD_SECRETS: [&str; 4] = ["old-password", "old-passphrase", "old-proxy-pw", "old-cf-secret"];

    /// Two connections as a version that kept secrets in the file wrote them.
    fn old_install(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("faro-secrets-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut a = profile(serde_json::json!({ "kind": "password", "password": OLD_SECRETS[0] }));
        a.id = "a".into();
        a.name = "Web".into();
        a.proxy = Some(ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "proxy.test".into(),
            port: 1080,
            username: Some("u".into()),
            password: Some(OLD_SECRETS[2].into()),
        });
        let mut b = profile(serde_json::json!({ "kind": "key", "path": "~/.ssh/id_ed25519", "passphrase": OLD_SECRETS[1] }));
        b.id = "b".into();
        b.name = "Db".into();
        b.proxy_command = Some(ProxyCommandConfig {
            kind: ProxyCommandKind::Cloudflare,
            command: String::new(),
            hostname: Some("ssh.example.com".into()),
            service_token_id: Some("tok.access".into()),
            service_token_secret: Some(OLD_SECRETS[3].into()),
            target: None,
            cli_account: None,
            region: None,
            project: None,
        });
        std::fs::write(dir.join("profiles.json"), serde_json::to_vec_pretty(&[a, b]).unwrap()).unwrap();
        dir
    }

    /// Which of the old secrets can be read in the file.
    fn readable(dir: &std::path::Path) -> Vec<&'static str> {
        let file = std::fs::read_to_string(dir.join("profiles.json")).unwrap();
        OLD_SECRETS.into_iter().filter(|s| file.contains(s)).collect()
    }

    async fn loaded(store: &ProfileStore) -> Vec<Secrets> {
        store.list().await.unwrap().iter().map(Secrets::of).collect()
    }

    fn old_secrets() -> Vec<Secrets> {
        let some = |i: usize| Some(OLD_SECRETS[i].to_string());
        vec![
            Secrets { auth: some(0), proxy: some(2), token: None },
            Secrets { auth: some(1), proxy: None, token: some(3) },
        ]
    }

    #[tokio::test]
    async fn old_plain_text_secrets_move_to_the_keychain() {
        // Never asked, turned off by hand, and on but restored from an old backup.
        for setting in [None, Some("false"), Some("true")] {
            let dir = old_install("move");
            let db = Db::open_in_memory().unwrap();
            if let Some(v) = setting {
                db.settings_set(KEYCHAIN_SETTING, v).unwrap();
            }
            let keychain = TestKeychain::new(true);
            let store = ProfileStore::open(&dir, &db, &keychain).unwrap();
            assert!(readable(&dir).is_empty(), "{setting:?}: {:?}", readable(&dir));
            assert_eq!(loaded(&store).await, old_secrets());
            assert!(store.keychain_enabled() && store.exposed().await.is_empty());
            // Backups find them, and versions from before look in the keychain.
            assert_eq!(db.list_keychain().unwrap().len(), 4);
            assert_eq!(db.settings_get(KEYCHAIN_SETTING).unwrap().as_deref(), Some("true"));
            // What isn't secret stays, and a restart finds everything again.
            assert!(std::fs::read_to_string(dir.join("profiles.json")).unwrap().contains("tok.access"));
            assert_eq!(loaded(&ProfileStore::open(&dir, &db, &keychain).unwrap()).await, old_secrets());
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn a_secret_the_keychain_refuses_stays_until_removed() {
        let dir = old_install("refuse");
        let db = Db::open_in_memory().unwrap();
        let keychain = TestKeychain { refuses: OLD_SECRETS[1], ..TestKeychain::new(true) };
        let store = ProfileStore::open(&dir, &db, &keychain).unwrap();
        assert_eq!(readable(&dir), [OLD_SECRETS[1], OLD_SECRETS[3]]);
        assert_eq!(store.exposed().await, ["Db"]);
        assert_eq!(loaded(&store).await, old_secrets());

        // Saving it again goes through the keychain first, which settles it.
        let p = store.get("b").await.unwrap().unwrap();
        store.upsert(p).await.unwrap();
        assert!(readable(&dir).is_empty() && store.exposed().await.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn without_a_keychain_secrets_last_until_faro_closes() {
        let dir = std::env::temp_dir().join(format!("faro-secrets-none-{}", uuid::Uuid::new_v4()));
        let store = bare_store(&dir);
        assert!(!store.keychain_enabled());
        store.upsert(profile(serde_json::json!({ "kind": "password", "password": OLD_SECRETS[0] }))).await.unwrap();
        assert!(readable(&dir).is_empty());
        assert_eq!(loaded(&store).await[0].auth.as_deref(), Some(OLD_SECRETS[0]));
        assert!(loaded(&bare_store(&dir)).await[0].is_empty(), "after a restart");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn without_a_keychain_old_secrets_wait_for_the_user() {
        let dir = old_install("wait");
        let store = bare_store(&dir);
        assert_eq!(store.exposed().await, ["Web", "Db"]);
        assert_eq!(loaded(&store).await, old_secrets());

        // Other saves must not lose the only copy, nor write a new password.
        store.reorder(&["b".into(), "a".into()]).await.unwrap();
        assert_eq!(readable(&dir), OLD_SECRETS);
        let mut web = store.get("a").await.unwrap().unwrap();
        web.auth = AuthMethod::Password { password: "typed-later".into() };
        store.upsert(web).await.unwrap();
        assert!(!readable(&dir).contains(&OLD_SECRETS[0]));
        assert!(!std::fs::read_to_string(dir.join("profiles.json")).unwrap().contains("typed-later"));
        assert_eq!(bare_store(&dir).exposed().await, ["Web", "Db"], "the proxy password is still there");

        store.remove_exposed().await.unwrap();
        assert!(readable(&dir).is_empty() && store.exposed().await.is_empty());
        assert_eq!(loaded(&store).await[0].auth.as_deref(), Some("typed-later"), "still works until Faro closes");
        assert!(bare_store(&dir).exposed().await.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn an_unreadable_keychain_is_reported_and_left_alone() {
        let dir = old_install("locked");
        let db = Db::open_in_memory().unwrap();
        let mut keychain = TestKeychain::new(true);
        ProfileStore::open(&dir, &db, &keychain).unwrap();
        keychain.works = false;
        let store = ProfileStore::open(&dir, &db, &keychain).unwrap();
        assert_eq!(store.keychain_warnings(), ["Web", "Db"]);
        assert!(store.is_unresolved("a") && store.keychain_enabled());
        assert_eq!(keychain.entries.lock().unwrap().len(), 4);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn ssh(id: &str, jump: Option<&str>) -> ConnectionProfile {
        let mut p = profile(serde_json::json!({ "kind": "agent" }));
        p.id = id.into();
        p.name = id.into();
        p.jump_profile = jump.map(Into::into);
        p
    }

    #[test]
    fn optional_local_folder_survives_profile_serialization() {
        let mut p = profile(serde_json::json!({ "kind": "agent" }));
        assert!(p.default_local_path.is_none());
        assert!(serde_json::to_value(&p).unwrap().get("defaultLocalPath").is_none());
        p.default_local_path = Some(r"C:\Users\Juan\Project files".into());
        let saved = serde_json::to_value(for_disk(&[p.clone()], &BTreeMap::new())).unwrap();
        let loaded: Vec<ConnectionProfile> = serde_json::from_value(saved).unwrap();
        assert_eq!(loaded[0].default_local_path, p.default_local_path);
    }

    fn hops(p: &ConnectionProfile) -> Result<Vec<String>, String> {
        let mut out = Vec::new();
        let mut cur = p;
        loop {
            match &cur.jump_via {
                None => return Ok(out),
                Some(JumpVia::Broken(msg)) => return Err(msg.clone()),
                Some(JumpVia::Profile(b)) => {
                    out.push(b.id.clone());
                    cur = b;
                }
            }
        }
    }

    #[test]
    fn jump_chain_resolves_recursively() {
        let all = vec![ssh("a", Some("b")), ssh("b", Some("c")), ssh("c", None)];
        assert_eq!(hops(&resolve_jump(&all, all[0].clone())), Ok(vec!["b".into(), "c".into()]));
        assert_eq!(hops(&resolve_jump(&all, all[2].clone())), Ok(vec![]));
    }

    #[test]
    fn jump_chain_rejects_cycles_missing_and_non_ssh() {
        let all = vec![ssh("a", Some("b")), ssh("b", Some("a"))];
        assert!(hops(&resolve_jump(&all, all[0].clone())).unwrap_err().contains("loops back"));
        let self_loop = vec![ssh("a", Some("a"))];
        assert!(hops(&resolve_jump(&self_loop, self_loop[0].clone())).is_err());

        let missing = vec![ssh("a", Some("gone"))];
        assert!(hops(&resolve_jump(&missing, missing[0].clone())).unwrap_err().contains("deleted"));

        let mut s3 = ssh("b", None);
        s3.protocol = "s3".into();
        let all = vec![ssh("a", Some("b")), s3];
        assert!(hops(&resolve_jump(&all, all[0].clone())).unwrap_err().contains("not an SSH"));
    }

    #[test]
    fn jump_chain_depth_is_capped() {
        let mut all: Vec<_> = (0..12).map(|i| ssh(&format!("p{i}"), Some(&format!("p{}", i + 1)))).collect();
        all.push(ssh("p12", None));
        assert!(hops(&resolve_jump(&all, all[0].clone())).unwrap_err().contains("longer than"));
        assert_eq!(hops(&resolve_jump(&all, all[5].clone())).unwrap().len(), 7);
    }

    #[test]
    fn secret_purpose_covers_password_and_passphrase() {
        let pw = profile(serde_json::json!({ "kind": "password", "password": "" }));
        assert_eq!(secret_purpose(&pw).as_deref(), Some("profile-password:p1"));
        let key = profile(serde_json::json!({ "kind": "key", "path": "k" }));
        assert_eq!(secret_purpose(&key).as_deref(), Some("profile-passphrase:p1"));
        let agent = profile(serde_json::json!({ "kind": "agent" }));
        assert_eq!(secret_purpose(&agent), None);
    }

    /// The same move with this machine's real keychain. Run with
    /// `cargo test -p faro --lib profiles -- --ignored`.
    #[tokio::test]
    #[ignore = "touches the OS keychain"]
    async fn old_secrets_move_to_the_real_keychain() {
        let dir = old_install("real");
        let file = dir.join("profiles.json");
        let ids = [format!("kc-test-a-{}", std::process::id()), format!("kc-test-b-{}", std::process::id())];
        let mut old: Vec<ConnectionProfile> = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        old.iter_mut().zip(&ids).for_each(|(p, id)| p.id = id.clone());
        std::fs::write(&file, serde_json::to_vec(&old).unwrap()).unwrap();

        let db = Db::open_in_memory().unwrap();
        let store = ProfileStore::from_dir(&dir, &db).unwrap();
        let (left, first) = (readable(&dir), loaded(&store).await);
        let again = loaded(&ProfileStore::from_dir(&dir, &db).unwrap()).await;
        for (_, purpose) in db.list_keychain().unwrap() {
            credentials::delete_secret(&purpose);
        }
        assert!(left.is_empty(), "{left:?}");
        assert_eq!((first, again), (old_secrets(), old_secrets()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Switching a profile from password to key auth drops the old password
    /// entry instead of leaving it orphaned in the keychain.
    #[test]
    #[ignore = "touches the OS keychain"]
    fn keychain_auth_switch_drops_stale_entry() {
        let db = Db::open_in_memory().unwrap();
        let mut p = profile(serde_json::json!({ "kind": "password", "password": "pw-test-2" }));
        p.id = format!("kc-test-switch-{}", std::process::id());
        let [pw_purpose, pp_purpose] = all_secret_purposes(&p.id);

        sync_profile_secret(&p, &db, false).unwrap();
        assert_eq!(credentials::get_secret(&pw_purpose).unwrap().as_deref(), Some("pw-test-2"));

        p.auth = AuthMethod::Key { path: "k".into(), passphrase: Some("pp-test-2".into()), cert_path: None };
        sync_profile_secret(&p, &db, false).unwrap();
        assert_eq!(credentials::get_secret(&pw_purpose).unwrap(), None);
        assert_eq!(credentials::get_secret(&pp_purpose).unwrap().as_deref(), Some("pp-test-2"));
        assert_eq!(db.list_keychain().unwrap().len(), 1);

        credentials::delete_secret(&pp_purpose);
    }
}
