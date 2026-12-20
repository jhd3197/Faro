//! Shared OAuth 2.0 infrastructure for the consumer-cloud backends (Plan 5).
//!
//! Implements the loopback + PKCE authorization-code flow (RFC 8252 / 7636) with
//! no external OAuth crate: a fixed-port local HTTP listener catches the redirect,
//! the code is exchanged for tokens against a configurable token endpoint, and
//! refresh is a second form POST. Dropbox is the first consumer; OneDrive / Drive
//! / Box reuse the same helper by supplying a different `OAuthConfig`.
//!
//! Tokens live in the OS keychain (`keyring`), never in the plaintext profile
//! JSON — refresh tokens are long-lived bearer credentials.

use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

/// Fixed loopback redirect port. Deterministic so the maintainer registers
/// exactly `http://localhost:53682/` as the app's redirect URI (the same port
/// rclone uses, for the same reason). See the provider app-setup notes.
pub const REDIRECT_PORT: u16 = 53682;

/// Everything provider-specific about an OAuth flow. Endpoints are fields (not
/// constants) so tests can point them at a local mock.
#[derive(Clone)]
pub struct OAuthConfig {
    pub client_id: String,
    /// Only for a user's own app whose provider insists on one at the token
    /// endpoint (Google desktop clients, Box). Faro's built-in apps are
    /// public PKCE clients and never carry a secret.
    pub client_secret: Option<String>,
    pub auth_url: String,
    pub token_url: String,
    pub scopes: Vec<String>,
    /// Extra query params on the authorize URL (e.g. Dropbox's
    /// `token_access_type=offline` to get a refresh token).
    pub extra_auth_params: Vec<(String, String)>,
}

/// Tokens returned by an exchange/refresh. `expires_at` is an absolute Unix
/// timestamp (seconds); 0 means "unknown, treat as expired".
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TokenSet {
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    pub expires_at: i64,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// A PKCE `code_verifier` (unreserved chars) and its S256 `code_challenge`.
pub fn pkce_pair() -> (String, String) {
    // 96 hex chars of CSPRNG entropy (uuid v4 is getrandom-backed) — well within
    // the 43–128 unreserved-character verifier range.
    let verifier = format!(
        "{}{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let challenge = pkce_challenge(&verifier);
    (verifier, challenge)
}

/// S256 challenge: base64url-no-pad of SHA-256(verifier).
pub fn pkce_challenge(verifier: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

/// Keychain purpose holding the client secret of a profile's own OAuth app.
pub fn app_secret_purpose(profile_id: &str) -> String {
    format!("oauth-app-secret:{profile_id}")
}

/// Point a provider config at the profile's own registered app when it names
/// one, picking up that app's secret from the keychain. Without a custom id
/// the built-in app (or its env override) stays in place.
pub fn with_profile_app(
    mut config: OAuthConfig,
    profile_id: &str,
    client_id: Option<&str>,
) -> OAuthConfig {
    if let Some(id) = client_id.map(str::trim).filter(|s| !s.is_empty()) {
        config.client_id = id.to_string();
        config.client_secret = crate::credentials::get_secret(&app_secret_purpose(profile_id))
            .ok()
            .flatten()
            .filter(|s| !s.is_empty());
    }
    config
}

/// Token-endpoint form fields shared by exchange and refresh.
fn client_fields<'a>(config: &'a OAuthConfig, fields: &mut Vec<(&'a str, &'a str)>) {
    fields.push(("client_id", &config.client_id));
    if let Some(secret) = &config.client_secret {
        fields.push(("client_secret", secret));
    }
}

fn redirect_uri() -> String {
    format!("http://localhost:{REDIRECT_PORT}/")
}

/// Build the provider authorize URL for a given challenge.
pub fn authorize_url(config: &OAuthConfig, challenge: &str) -> Result<Url> {
    let mut url = Url::parse(&config.auth_url).context("parse auth_url")?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("client_id", &config.client_id);
        q.append_pair("response_type", "code");
        q.append_pair("redirect_uri", &redirect_uri());
        q.append_pair("code_challenge", challenge);
        q.append_pair("code_challenge_method", "S256");
        if !config.scopes.is_empty() {
            q.append_pair("scope", &config.scopes.join(" "));
        }
        for (k, v) in &config.extra_auth_params {
            q.append_pair(k, v);
        }
    }
    Ok(url)
}

/// Run the full interactive flow: start the loopback listener, open the browser,
/// wait for the redirect, and exchange the code. Returns the tokens plus the raw
/// token-endpoint JSON (providers stash extras there, e.g. Dropbox `account_id`).
pub async fn authorize_loopback(config: &OAuthConfig) -> Result<(TokenSet, serde_json::Value)> {
    if config.client_id.is_empty() {
        return Err(anyhow!(
            "this Faro build has no built-in app for this provider — register \
             your own app and enter its Client ID in the connection editor"
        ));
    }
    let (verifier, challenge) = pkce_pair();
    let auth_url = authorize_url(config, &challenge)?;

    // Bind the fixed loopback port *before* opening the browser so the redirect
    // can't race an unbound socket.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", REDIRECT_PORT))
        .await
        .with_context(|| format!("bind loopback :{REDIRECT_PORT} for OAuth redirect"))?;

    crate::proc::open_in_browser(auth_url.as_str())?;

    // Wait (bounded) for the browser redirect and pull the ?code= out of it.
    let code = tokio::time::timeout(Duration::from_secs(300), accept_code(&listener))
        .await
        .map_err(|_| anyhow!("timed out waiting for the authorization redirect"))??;

    let tokens_raw = exchange_code(config, &code, &verifier).await?;
    let tokens = token_set_from(&tokens_raw)?;
    Ok((tokens, tokens_raw))
}

/// Accept a single redirect request, answer with a friendly page, and return the
/// `code` (or surface the `error`).
async fn accept_code(listener: &tokio::net::TcpListener) -> Result<String> {
    loop {
        let (mut stream, _) = listener.accept().await.context("accept OAuth redirect")?;
        let mut buf = [0u8; 4096];
        let n = stream.read(&mut buf).await.unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]);
        // First line: `GET /?code=... HTTP/1.1`
        let path = req
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("/");
        let parsed = Url::parse(&format!("http://localhost{path}")).ok();
        let (code, error) = parsed
            .as_ref()
            .map(|u| {
                let mut code = None;
                let mut error = None;
                for (k, v) in u.query_pairs() {
                    match k.as_ref() {
                        "code" => code = Some(v.into_owned()),
                        "error" => error = Some(v.into_owned()),
                        _ => {}
                    }
                }
                (code, error)
            })
            .unwrap_or((None, None));

        // Ignore stray hits (favicon, etc.) that carry neither code nor error.
        if code.is_none() && error.is_none() {
            let _ = respond(&mut stream, "Waiting for authorization…").await;
            continue;
        }

        let body = if error.is_some() {
            "Authorization failed. You can close this window and return to Faro."
        } else {
            "Faro is now connected. You can close this window."
        };
        let _ = respond(&mut stream, body).await;

        if let Some(e) = error {
            return Err(anyhow!("authorization was denied: {e}"));
        }
        return code.ok_or_else(|| anyhow!("redirect carried no authorization code"));
    }
}

async fn respond(stream: &mut tokio::net::TcpStream, body: &str) -> Result<()> {
    let html = format!(
        "<!doctype html><html><head><meta charset=utf-8><title>Faro</title></head>\
         <body style=\"font-family:system-ui;padding:3rem;text-align:center\">\
         <h2>{body}</h2></body></html>"
    );
    let resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{}",
        html.len(),
        html
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await?;
    Ok(())
}

/// Exchange an authorization code + PKCE verifier for tokens. Returns the raw
/// JSON so provider-specific fields survive.
pub async fn exchange_code(
    config: &OAuthConfig,
    code: &str,
    verifier: &str,
) -> Result<serde_json::Value> {
    let client = reqwest::Client::new();
    let redirect = redirect_uri();
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("code_verifier", verifier),
        ("redirect_uri", redirect.as_str()),
    ];
    client_fields(config, &mut form);
    let resp = client
        .post(&config.token_url)
        .form(&form)
        .send()
        .await
        .context("token exchange request")?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!("token exchange failed ({}): {text}", status.as_u16()));
    }
    serde_json::from_str(&text).context("parse token response")
}

/// Refresh an access token from a refresh token. Providers usually return only a
/// new access token, so the caller keeps the existing refresh token.
pub async fn refresh(config: &OAuthConfig, refresh_token: &str) -> Result<TokenSet> {
    let client = reqwest::Client::new();
    let mut form = vec![("grant_type", "refresh_token"), ("refresh_token", refresh_token)];
    client_fields(config, &mut form);
    let resp = client
        .post(&config.token_url)
        .form(&form)
        .send()
        .await
        .context("token refresh request")?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!("token refresh failed ({}): {text}", status.as_u16()));
    }
    let raw: serde_json::Value = serde_json::from_str(&text).context("parse refresh response")?;
    let mut set = token_set_from(&raw)?;
    // Carry forward the refresh token if the response omitted one.
    if set.refresh_token.is_none() {
        set.refresh_token = Some(refresh_token.to_string());
    }
    Ok(set)
}

fn token_set_from(raw: &serde_json::Value) -> Result<TokenSet> {
    let parsed: TokenResponse =
        serde_json::from_value(raw.clone()).context("token response missing access_token")?;
    let expires_at = parsed
        .expires_in
        .map(|s| now_secs() + s.max(0))
        .unwrap_or(0);
    Ok(TokenSet {
        access_token: parsed.access_token,
        refresh_token: parsed.refresh_token,
        expires_at,
    })
}

/// True when a token is expired or within 60s of it (or its expiry is unknown).
pub fn is_expired(tokens: &TokenSet) -> bool {
    tokens.expires_at == 0 || tokens.expires_at <= now_secs() + 60
}

// ---- Token storage (OS keychain, private file where there is none) ----

/// Windows Credential Manager caps one secret at 2560 bytes of UTF-16 (1280
/// units), and a Microsoft token pair alone runs past that. Longer values are
/// split over numbered entries, with the count kept in the main one.
const CHUNK_UNITS: usize = 1200;
const CHUNK_MARK: &str = "faro-chunks:";

static FALLBACK_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// Where tokens go on a machine whose keychain stores nothing (a Linux box
/// with no Secret Service): `<dir>/oauth-tokens/`, readable by the user only.
/// Set once at startup; without it a failed keychain write is an error.
pub fn set_fallback_dir(dir: std::path::PathBuf) {
    let _ = FALLBACK_DIR.set(dir);
}

/// Split `s` into pieces of at most `max` UTF-16 units, on char boundaries.
fn split_units(s: &str, max: usize) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut start, mut units) = (0, 0);
    for (i, c) in s.char_indices() {
        if units + c.len_utf16() > max {
            parts.push(&s[start..i]);
            start = i;
            units = 0;
        }
        units += c.len_utf16();
    }
    parts.push(&s[start..]);
    parts
}

fn chunk_account(account: &str, i: usize) -> String {
    format!("{account}#{i}")
}

fn entry(service: &str, account: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(service, account).context("open keychain entry")
}

fn keychain_raw(service: &str, account: &str) -> Result<Option<String>> {
    match entry(service, account)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(anyhow!("read tokens from keychain: {e}")),
    }
}

/// How many numbered entries the value under `account` is split over.
fn chunk_count(service: &str, account: &str) -> usize {
    match keychain_raw(service, account) {
        Ok(Some(head)) => head.strip_prefix(CHUNK_MARK).and_then(|n| n.parse().ok()).unwrap_or(0),
        _ => 0,
    }
}

fn keychain_put(service: &str, account: &str, value: &str) -> Result<()> {
    let before = chunk_count(service, account);
    let parts = split_units(value, CHUNK_UNITS);
    let now = if parts.len() == 1 { 0 } else { parts.len() };
    if now == 0 {
        entry(service, account)?.set_password(value)?;
    } else {
        for (i, part) in parts.iter().enumerate() {
            entry(service, &chunk_account(account, i + 1))?.set_password(part)?;
        }
        entry(service, account)?.set_password(&format!("{CHUNK_MARK}{now}"))?;
    }
    for i in now + 1..=before {
        if let Ok(e) = entry(service, &chunk_account(account, i)) {
            let _ = e.delete_credential();
        }
    }
    Ok(())
}

fn keychain_get(service: &str, account: &str) -> Result<Option<String>> {
    let Some(head) = keychain_raw(service, account)? else {
        return Ok(None);
    };
    let Some(n) = head.strip_prefix(CHUNK_MARK).and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(Some(head));
    };
    let mut value = String::new();
    for i in 1..=n {
        let part = keychain_raw(service, &chunk_account(account, i))?
            .ok_or_else(|| anyhow!("stored tokens are incomplete; re-authorize this connection"))?;
        value.push_str(&part);
    }
    Ok(Some(value))
}

fn keychain_delete(service: &str, account: &str) {
    for i in 1..=chunk_count(service, account) {
        if let Ok(e) = entry(service, &chunk_account(account, i)) {
            let _ = e.delete_credential();
        }
    }
    if let Ok(e) = entry(service, account) {
        let _ = e.delete_credential();
    }
}

fn fallback_file(dir: &std::path::Path, service: &str, profile_id: &str) -> std::path::PathBuf {
    let safe = |s: &str| -> String {
        s.chars()
            .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
            .collect()
    };
    dir.join("oauth-tokens").join(format!("{}--{}.json", safe(service), safe(profile_id)))
}

fn write_fallback(path: &std::path::Path, json: &str) -> Result<()> {
    let dir = path.parent().context("token file has no folder")?;
    std::fs::create_dir_all(dir).context("create the token folder")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    crate::fsutil::write_atomic(path, json.as_bytes()).context("write the token file")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Persist a provider's tokens for a profile: in the OS keychain, or in a
/// private file when this machine's keychain stores nothing at all.
pub fn store_tokens(service: &str, profile_id: &str, tokens: &TokenSet) -> Result<()> {
    let json = serde_json::to_string(tokens).context("serialize tokens")?;
    let file = FALLBACK_DIR.get().map(|d| fallback_file(d, service, profile_id));
    match keychain_put(service, profile_id, &json) {
        Ok(()) => {
            if let Some(f) = file {
                let _ = std::fs::remove_file(f);
            }
            Ok(())
        }
        Err(e) => match file {
            Some(f) if !crate::credentials::keychain_works() => {
                tracing::warn!("no working keychain ({e:#}); keeping tokens in {}", f.display());
                write_fallback(&f, &json)
            }
            _ => Err(e.context("write tokens to keychain")),
        },
    }
}

/// Load a profile's tokens, or `None` if it was never authorized.
pub fn load_tokens(service: &str, profile_id: &str) -> Result<Option<TokenSet>> {
    let parse = |json: &str| serde_json::from_str(json).context("parse stored tokens");
    let kept = keychain_get(service, profile_id);
    if let Ok(Some(json)) = &kept {
        return Ok(Some(parse(json)?));
    }
    if let Some(dir) = FALLBACK_DIR.get() {
        if let Ok(json) = std::fs::read_to_string(fallback_file(dir, service, profile_id)) {
            return Ok(Some(parse(&json)?));
        }
    }
    kept.map(|_| None)
}

/// Remove a profile's tokens (best-effort — a missing entry is not an error).
pub fn delete_tokens(service: &str, profile_id: &str) {
    keychain_delete(service, profile_id);
    if let Some(dir) = FALLBACK_DIR.get() {
        let _ = std::fs::remove_file(fallback_file(dir, service, profile_id));
    }
}

/// Shared token holder for the OAuth cloud backends: hands out a valid access
/// token, refreshing (proactively on near-expiry, or on a forced 401 retry) and
/// re-persisting to the keychain. Each provider session embeds one so the
/// refresh logic lives in exactly one place.
pub struct RefreshingToken {
    storage: Option<(String, String)>,
    config: OAuthConfig,
    tokens: tokio::sync::Mutex<TokenSet>,
}

impl RefreshingToken {
    pub fn new(service: &str, profile_id: &str, config: OAuthConfig, tokens: TokenSet) -> Self {
        Self {
            storage: Some((service.to_string(), profile_id.to_string())),
            ..Self::temporary(config, tokens)
        }
    }

    /// A diagnostic may refresh its own copy but must leave saved tokens alone.
    pub(crate) fn temporary(config: OAuthConfig, tokens: TokenSet) -> Self {
        Self {
            storage: None,
            config,
            tokens: tokio::sync::Mutex::new(tokens),
        }
    }

    /// A valid access token, refreshing + persisting first if it's near expiry.
    pub async fn access_token(&self) -> Result<String> {
        let mut guard = self.tokens.lock().await;
        if is_expired(&guard) {
            self.refresh_locked(&mut guard).await?;
        }
        Ok(guard.access_token.clone())
    }

    /// Force a refresh (used after a 401 on a token we thought was still valid).
    pub async fn force_refresh(&self) -> Result<()> {
        let mut guard = self.tokens.lock().await;
        self.refresh_locked(&mut guard).await
    }

    async fn refresh_locked(&self, guard: &mut TokenSet) -> Result<()> {
        let rt = guard
            .refresh_token
            .clone()
            .ok_or_else(|| anyhow!("no refresh token — re-authorize this connection"))?;
        let fresh = refresh(&self.config, &rt).await?;
        *guard = fresh;
        if let Some((service, profile_id)) = &self.storage {
            store_tokens(service, profile_id, guard)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_is_s256_base64url() {
        // RFC 7636 Appendix B reference vector.
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            pkce_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn split_units_keeps_every_piece_under_the_cap() {
        assert_eq!(split_units("short", 1200), vec!["short"]);
        assert_eq!(split_units("", 4), vec![""]);
        assert_eq!(split_units("abcdefghij", 4), vec!["abcd", "efgh", "ij"]);
        // A surrogate pair is two units and never straddles a piece.
        let parts = split_units("ab😀cd", 3);
        assert_eq!(parts, vec!["ab", "😀c", "d"]);
        assert!(parts.iter().all(|p| p.encode_utf16().count() <= 3));
    }

    #[test]
    fn fallback_file_roundtrip_and_safe_name() {
        let dir = std::env::temp_dir().join(format!("faro-oauth-test-{}", uuid::Uuid::new_v4()));
        let path = fallback_file(&dir, "com.faro.one/drive", "../evil id");
        assert_eq!(path.parent().unwrap(), dir.join("oauth-tokens"));
        assert_eq!(path.file_name().unwrap().to_str().unwrap(), "com.faro.one_drive--.._evil_id.json");
        write_fallback(&path, r#"{"access_token":"a","expires_at":1}"#).unwrap();
        let back: TokenSet = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(back.access_token, "a");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A Microsoft-sized token pair survives the real OS keychain, shrinks
    /// back to one entry, and leaves nothing behind. `#[ignore]`d: touches
    /// the credential store. `cargo test -p faro -- --ignored long_tokens`.
    #[test]
    #[ignore = "touches the OS keychain"]
    fn long_tokens_roundtrip_through_the_keychain() {
        let service = "com.faro.oauth-test";
        let pid = format!("oauth-test-{}", uuid::Uuid::new_v4());
        let long = TokenSet {
            access_token: "a".repeat(2600),
            refresh_token: Some("r".repeat(1400)),
            expires_at: 42,
        };
        store_tokens(service, &pid, &long).unwrap();
        assert_eq!(chunk_count(service, &pid), 4);
        assert_eq!(load_tokens(service, &pid).unwrap().as_ref(), Some(&long));

        let short = TokenSet { access_token: "a".into(), refresh_token: None, expires_at: 7 };
        store_tokens(service, &pid, &short).unwrap();
        assert_eq!(chunk_count(service, &pid), 0);
        assert!(keychain_raw(service, &chunk_account(&pid, 1)).unwrap().is_none());
        assert_eq!(load_tokens(service, &pid).unwrap().as_ref(), Some(&short));

        store_tokens(service, &pid, &long).unwrap();
        delete_tokens(service, &pid);
        assert!(load_tokens(service, &pid).unwrap().is_none());
        assert!(keychain_raw(service, &chunk_account(&pid, 4)).unwrap().is_none());
    }

    #[test]
    fn pkce_pair_lengths() {
        let (v, c) = pkce_pair();
        assert_eq!(v.len(), 96);
        assert!(!c.is_empty());
        assert_eq!(pkce_challenge(&v), c);
    }

    #[test]
    fn profile_app_overrides_only_when_named() {
        let base = OAuthConfig {
            client_id: String::new(),
            client_secret: None,
            auth_url: "https://example.com/a".into(),
            token_url: "https://example.com/t".into(),
            scopes: vec![],
            extra_auth_params: vec![],
        };
        let pid = format!("oauth-test-{}", uuid::Uuid::new_v4());
        assert_eq!(with_profile_app(base.clone(), &pid, None).client_id, "");
        assert_eq!(with_profile_app(base.clone(), &pid, Some("  ")).client_id, "");
        let own = with_profile_app(base, &pid, Some(" my-app "));
        assert_eq!(own.client_id, "my-app");
        assert!(own.client_secret.is_none(), "no stored secret for a fresh profile");

        let mut with_secret = own.clone();
        with_secret.client_secret = Some("s3cret".into());
        let mut form = vec![];
        client_fields(&with_secret, &mut form);
        assert_eq!(form, [("client_id", "my-app"), ("client_secret", "s3cret")]);
        let mut form = vec![];
        client_fields(&own, &mut form);
        assert_eq!(form, [("client_id", "my-app")]);
    }

    /// Serve one token-endpoint request on a loopback port, returning the
    /// form body it received.
    async fn capture_token_request() -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/token", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            let body = loop {
                let n = sock.read(&mut chunk).await.unwrap();
                buf.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&buf).to_string();
                if let Some((head, body)) = text.split_once("\r\n\r\n") {
                    let len = head.lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:")
                            .map(|v| v.trim().parse::<usize>().unwrap()))
                        .unwrap_or(0);
                    if body.len() >= len { break body.to_string(); }
                }
            };
            let json = r#"{"access_token":"A","refresh_token":"R","expires_in":3600}"#;
            let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{json}", json.len());
            sock.write_all(resp.as_bytes()).await.unwrap();
            body
        });
        (url, task)
    }

    #[tokio::test]
    async fn diagnostic_token_refresh_stays_in_memory() {
        let (url, request) = capture_token_request().await;
        let mut config = crate::session::dynamics::dynamics_config("example.invalid");
        config.token_url = url;
        let tokens = TokenSet {
            access_token: "expired".into(),
            refresh_token: Some("R0".into()),
            expires_at: 0,
        };
        let temporary = RefreshingToken::temporary(config, tokens);
        assert!(temporary.storage.is_none());
        assert_eq!(temporary.access_token().await.unwrap(), "A");
        assert!(request.await.unwrap().contains("refresh_token=R0"));
        assert_eq!(temporary.tokens.lock().await.refresh_token.as_deref(), Some("R"));
    }

    #[tokio::test]
    async fn own_app_secret_reaches_the_token_endpoint() {
        let (url, task) = capture_token_request().await;
        let cfg = OAuthConfig {
            client_id: "own-app".into(),
            client_secret: Some("s3cret".into()),
            auth_url: "https://example.com/a".into(),
            token_url: url,
            scopes: vec![],
            extra_auth_params: vec![],
        };
        exchange_code(&cfg, "CODE", "VERIFIER").await.unwrap();
        let body = task.await.unwrap();
        assert!(body.contains("client_id=own-app"), "{body}");
        assert!(body.contains("client_secret=s3cret"), "{body}");
        assert!(body.contains("code_verifier=VERIFIER"), "{body}");

        // A public client (built-in app) never sends a secret on refresh.
        let (url, task) = capture_token_request().await;
        let public = OAuthConfig { client_secret: None, token_url: url, ..cfg };
        refresh(&public, "R0").await.unwrap();
        let body = task.await.unwrap();
        assert!(body.contains("refresh_token=R0") && body.contains("client_id=own-app"), "{body}");
        assert!(!body.contains("client_secret"), "{body}");
    }

    #[test]
    fn authorize_url_has_pkce_and_redirect() {
        let cfg = OAuthConfig {
            client_id: "abc123".into(),
            client_secret: None,
            auth_url: "https://example.com/oauth2/authorize".into(),
            token_url: "https://example.com/oauth2/token".into(),
            scopes: vec!["files.read".into(), "files.write".into()],
            extra_auth_params: vec![("token_access_type".into(), "offline".into())],
        };
        let url = authorize_url(&cfg, "CHAL").unwrap();
        let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(q["client_id"], "abc123");
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["code_challenge"], "CHAL");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["scope"], "files.read files.write");
        assert_eq!(q["token_access_type"], "offline");
        assert_eq!(q["redirect_uri"], "http://localhost:53682/");
    }

    #[test]
    fn token_set_computes_expiry() {
        let raw = serde_json::json!({
            "access_token": "at", "refresh_token": "rt", "expires_in": 3600
        });
        let set = token_set_from(&raw).unwrap();
        assert_eq!(set.access_token, "at");
        assert_eq!(set.refresh_token.as_deref(), Some("rt"));
        assert!(set.expires_at > now_secs() + 3000);
        assert!(!is_expired(&set));

        let no_exp = token_set_from(&serde_json::json!({"access_token":"x"})).unwrap();
        assert_eq!(no_exp.expires_at, 0);
        assert!(is_expired(&no_exp)); // unknown expiry ⇒ treat as expired
    }

    /// Round-trips tokens through the real OS keychain. `#[ignore]`d because it
    /// touches the credential store (unavailable on headless CI); run locally
    /// with `cargo test -p faro -- --ignored keychain`.
    #[test]
    #[ignore = "touches the OS keychain"]
    fn keychain_roundtrip() {
        let svc = "faro-oauth-test";
        let id = "roundtrip-profile";
        let tokens = TokenSet {
            access_token: "AT".into(),
            refresh_token: Some("RT".into()),
            expires_at: 1_234_567_890,
        };
        store_tokens(svc, id, &tokens).expect("store");
        let loaded = load_tokens(svc, id).expect("load").expect("present");
        assert_eq!(loaded, tokens);
        delete_tokens(svc, id);
        assert!(load_tokens(svc, id).expect("load after delete").is_none());
    }
}
