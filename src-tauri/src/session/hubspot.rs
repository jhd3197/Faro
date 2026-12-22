use crate::profiles::ConnectionProfile;
use crate::session::http_throttle::{send_retried, HttpThrottle};
use anyhow::{anyhow, Context, Result};
use futures::{StreamExt, TryStreamExt};
use reqwest::{Client, Method, StatusCode};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

/// Keychain purpose prefix for a profile's HubSpot credential
/// (`hubspot:{profile_id}` via `credentials.rs`) — a private-app access token
/// (`pat-…`) or a personal access key (what `hs account auth` asks for). Never
/// stored in `profiles.json`.
pub const HUBSPOT_SERVICE: &str = "hubspot";

/// The fixed HubSpot API base (no `host` field on the profile — the portal
/// follows from the token). The mock overrides it via env.
const API_BASE: &str = "https://api.hubapi.com";

/// Pacing for the portal-wide quota (private apps get ~100 req / 10 s burst —
/// and every HubSpot surface shares that one quota, so one session paces
/// everything at ≈10 req/s).
const MIN_INTERVAL: Duration = Duration::from_millis(100);

/// How long one path's metadata stays fresh.
const METADATA_TTL: Duration = Duration::from_secs(30);

/// Where a personal access key is traded for an access token — the call the
/// `hs` CLI makes. The key itself is not a bearer token: HubSpot 401s it.
const KEY_EXCHANGE_PATH: &str = "/localdevauth/v1/auth/refresh";

/// Exchanged tokens last ~30 minutes; replace one this long before it expires.
const TOKEN_MARGIN: Duration = Duration::from_secs(300);
const TOKEN_MAX_LIFE: Duration = Duration::from_secs(30 * 60);

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key)
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.to_string())
}

/// Keychain purpose under which a profile's HubSpot token is stored. The
/// profile editor only ever `set`/`has` this — the value never crosses IPC.
pub fn credential_key(profile_id: &str) -> String {
    format!("{HUBSPOT_SERVICE}:{profile_id}")
}

/// Extensions the Design Manager accepts on upload. Anything else is rejected
/// client-side, before the PUT (HubSpot answers 400 anyway — we fail earlier
/// and clearer).
const UPLOAD_EXTENSIONS: &[&str] = &[
    "css", "js", "json", "html", "txt", "md", "jpg", "jpeg", "png", "gif", "map", "svg", "ttf",
    "woff", "woff2", "zip",
];

/// Client-side upload whitelist check on a path's extension.
pub fn upload_allowed(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((_, ext)) => UPLOAD_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()),
        None => false,
    }
}

/// The user-actionable version of [`upload_allowed`], called before every PUT.
fn check_upload(path: &str) -> Result<()> {
    if upload_allowed(path) {
        return Ok(());
    }
    let name = path.rsplit('/').next().unwrap_or(path);
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| format!(".{e}"))
        .unwrap_or_else(|| "extensionless".to_string());
    Err(anyhow!(
        "HubSpot doesn't allow {ext} files in the Design Manager. Allowed: {}",
        UPLOAD_EXTENSIONS.join(" ")
    ))
}

/// One file/folder in the Design Manager tree, from
/// `GET /cms/v3/source-code/{env}/metadata/{path}`. HubSpot reports no size.
#[derive(Debug, Clone)]
pub struct NodeMeta {
    pub name: String,
    pub folder: bool,
    pub updated_at: Option<i64>,
    /// Content hash, on files.
    pub hash: Option<String>,
    /// Names of the immediate children when `folder` — names only, so
    /// [`HubSpotSession::design_list`] finds out what each one is.
    pub children: Vec<String>,
}

/// Whether a child is a folder going by its name alone: the Design Manager
/// takes no extensionless files, and `.module` / `.functions` are folders.
/// `None` when only its metadata can tell (`main.css`, but also `v1.2`).
fn folder_by_name(name: &str) -> Option<bool> {
    match name.rsplit_once('.') {
        None | Some((_, "module" | "functions")) => Some(true),
        Some(_) => None,
    }
}

/// Where to read a design environment's root, in order. The Source Code API
/// takes it as "%252F", the double-encoded "/" (a single-encoded %2F or an
/// empty segment gets a bare 404 at HubSpot's edge), but 404s that too on some
/// portals. The File Mapper API the `hs` CLI lists with answers there.
fn design_root_paths(env: &str) -> [String; 2] {
    let draft = env == "draft";
    [
        format!("/cms/v3/source-code/{env}/metadata/%252F"),
        format!("/content/filemapper/v1/meta/%2F?environmentId=1&buffer={draft}"),
    ]
}

/// Child lookups in flight at once while listing a folder; the session's
/// throttle still spaces them out.
const LOOKUPS: usize = 8;

/// The default access level for File Manager uploads. Hardcoded: the profile
/// has no per-connection settings hook yet. `PUBLIC_NOT_INDEXABLE` serves the
/// asset to anyone with the URL but keeps it out of search indexes — the
/// safe middle ground for an agency pushing client assets in bulk.
pub const FILES_UPLOAD_ACCESS: &str = "PUBLIC_NOT_INDEXABLE";

/// One file or folder in the HubSpot File Manager (Files API v3), from the
/// `GET /files/v3/files/search` / `GET /files/v3/folders/search` paged
/// listings. Note the API's `name` field excludes the file extension — the
/// display name is derived from `path`, which always carries it.
#[derive(Debug, Clone)]
pub struct FileEntry {
    pub id: String,
    pub name: String,
    /// The File Manager path (`/library/cat.png`), `/`-prefixed.
    pub path: String,
    pub folder: bool,
    pub size: u64,
    /// `PUBLIC_INDEXABLE` / `PUBLIC_NOT_INDEXABLE` / `PRIVATE` (files only).
    pub access: String,
    /// CDN URL for public files (`defaultHostingUrl`).
    pub url: Option<String>,
    pub updated_at: Option<i64>,
}

/// One HubDB table, from `GET /cms/v3/hubdb/tables` (summary) or
/// `GET /cms/v3/hubdb/tables/{idOrName}/draft` (detail, with columns).
/// Surfaced as a virtual `{name}.csv` file under the `/hubdb/` root.
#[derive(Debug, Clone)]
pub struct HubDbTable {
    pub id: String,
    pub name: String,
    pub updated_at: Option<i64>,
    /// Column names in schema order (only the detail response carries them).
    pub columns: Vec<String>,
    /// Column types (`TEXT`, `NUMBER`, `SELECT`, …), parallel to `columns`;
    /// empty when the API omits one. Drives CSV cell → JSON value on write.
    pub column_types: Vec<String>,
    /// Whether a published version exists (the `hubdb (published)` root lists
    /// only these).
    pub published: bool,
}

/// One HubDB row: the stable row id plus its `values` map. The id rides the
/// synthesized CSV as the first column so write-back can match rows: a row
/// keeps its id, a row with an empty id is new, and a row missing from the
/// file is deleted (see [`hubdb_plan_write`]).
#[derive(Debug, Clone)]
pub struct HubDbRow {
    pub id: String,
    pub values: serde_json::Map<String, Value>,
}

/// Folder metadata cache: (environment, path) → (fetched at, listing).
type MetadataCache = StdMutex<HashMap<(String, String), (Instant, Arc<NodeMeta>)>>;

/// Files API listing cache: folder path ("" = root) → (fetched at, entries).
type FilesListingCache = StdMutex<HashMap<String, (Instant, Arc<Vec<FileEntry>>)>>;

/// HubDB table listing cache — the whole `/hubdb/` dir in one entry.
type HubDbCache = StdMutex<Option<(Instant, Arc<Vec<HubDbTable>>)>>;

/// One CMS page from `GET /cms/v3/pages/{site-pages|landing-pages}`,
/// surfaced as a virtual `{slug}.{id}.json` file under the pages roots.
#[derive(Debug, Clone)]
pub struct PageEntry {
    pub id: String,
    /// URL slug ("" for the homepage); only used to build a readable name.
    pub slug: String,
    /// Whether a live version exists (the `pages (published)` root lists
    /// only these).
    pub published: bool,
    pub updated_at: Option<i64>,
}

/// Page listing cache: API collection (`site-pages`) → (fetched at, pages).
type PagesCache = StdMutex<HashMap<String, (Instant, Arc<Vec<PageEntry>>)>>;

/// Cursor-paged listings stop after this many pages of 100.
const MAX_PAGES: usize = 500;

/// HubDB batch endpoints take at most 100 rows per call.
const HUBDB_BATCH: usize = 100;

/// Page properties HubSpot owns. Present in every page's JSON, never sent
/// back — so pasting one page's JSON over another's copies content, not
/// identity.
const PAGE_READ_ONLY: &[&str] = &[
    "id",
    "createdAt",
    "updatedAt",
    "createdById",
    "updatedById",
    "archivedAt",
    "archivedInDashboard",
    "currentState",
    "currentlyPublished",
    "url",
];

/// Which HubSpot surfaces the private app's scopes unlock, detected at
/// connect: `content` → the two design roots and the pages roots, `files` →
/// `/files/`, `hubdb` → the HubDB roots. A missing scope hides that root
/// instead of failing connect.
#[derive(Clone, Copy, Default)]
pub struct Surfaces {
    pub design: bool,
    pub files: bool,
    pub hubdb: bool,
    pub pages: bool,
}

/// How a session gets its bearer token.
enum Auth {
    /// A private-app access token (`pat-…`), sent as is.
    Token(String),
    /// A personal access key, traded for a short-lived access token. The lock
    /// is held across the exchange so parallel requests share one.
    PersonalKey {
        key: String,
        cache: tokio::sync::Mutex<Option<(String, Instant)>>,
    },
}

/// An exchange response's access token and how long to keep it. The lifetime
/// is bounded both ways, so a wrong local clock can neither keep a dead token
/// nor force an exchange per request.
fn exchanged_token(v: &Value, now_ms: i64) -> Option<(String, Duration)> {
    let token = v.get("oauthAccessToken")?.as_str()?.to_string();
    let left = v
        .get("expiresAtMillis")
        .and_then(|e| e.as_i64())
        .map(|e| Duration::from_millis(e.saturating_sub(now_ms).max(0) as u64))
        .unwrap_or(TOKEN_MAX_LIFE);
    let life = left.clamp(TOKEN_MARGIN + Duration::from_secs(60), TOKEN_MAX_LIFE);
    Some((token, life))
}

/// A live HubSpot connection. Stateless HTTP like the other cloud backends —
/// every op is an independent request carrying a bearer token, paced by
/// a tiny throttle because HubSpot rate-limits hard (429 + `Retry-After`).
pub struct HubSpotSession {
    pub id: String,
    pub profile: ConnectionProfile,
    pub client: Client,
    pub api_base: String,
    auth: Auth,
    /// Pacing: a token bucket of one refilled every 100 ms.
    throttle: HttpThrottle,
    /// The connection label, resolved at connect (portal id when fetchable).
    label: String,
    /// Roots the app's scopes unlock, probed at connect.
    pub surfaces: Surfaces,
    /// Metadata per (environment, path), cached briefly.
    metadata: MetadataCache,
    /// File Manager folder listings, cached briefly (path ↔ id resolution
    /// rides these: a folder's listing carries its children's ids).
    files_listings: FilesListingCache,
    /// The HubDB table listing, cached briefly.
    hubdb_tables: HubDbCache,
    /// Page listings per collection, cached briefly.
    pages_listings: PagesCache,
}

impl HubSpotSession {
    /// The bearer token for one request.
    async fn token(&self) -> Result<String> {
        let (key, cache) = match &self.auth {
            Auth::Token(t) => return Ok(t.clone()),
            Auth::PersonalKey { key, cache } => (key, cache),
        };
        let mut cached = cache.lock().await;
        if let Some((token, expires)) = cached.as_ref() {
            if Instant::now() + TOKEN_MARGIN < *expires {
                return Ok(token.clone());
            }
        }
        let (token, life) = self.exchange_key(key).await?.ok_or_else(|| {
            anyhow!(
                "HubSpot no longer accepts this personal access key. Generate a new one at \
                 app.hubspot.com/l/personal-access-key and paste it in the connection editor."
            )
        })?;
        *cached = Some((token.clone(), Instant::now() + life));
        Ok(token)
    }

    /// Trade a personal access key for an access token; `None` when HubSpot
    /// refuses the key.
    async fn exchange_key(&self, key: &str) -> Result<Option<(String, Duration)>> {
        let url = format!("{}{KEY_EXCHANGE_PATH}", self.api_base);
        let body = serde_json::json!({ "encodedOAuthRefreshToken": key });
        let resp = send_retried(&self.throttle, "hubspot key exchange", || {
            let request = self.client.post(&url).json(&body);
            async move { Ok(request) }
        })
        .await?;
        let status = resp.status();
        if matches!(status.as_u16(), 400 | 401 | 403) {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(anyhow!("hubspot key exchange failed ({})", status.as_u16()));
        }
        let v: Value = resp.json().await.context("parse hubspot key exchange")?;
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        exchanged_token(&v, now_ms)
            .map(Some)
            .ok_or_else(|| anyhow!("hubspot key exchange returned no access token"))
    }

    /// After a 401: drop an exchanged token so the next request gets a fresh
    /// one. False for a static token, where a retry can't help.
    async fn drop_token(&self) -> bool {
        match &self.auth {
            Auth::Token(_) => false,
            Auth::PersonalKey { cache, .. } => cache.lock().await.take().is_some(),
        }
    }

    /// Send a HubSpot API request (`Authorization: Bearer` auth), pacing every
    /// call, honoring `Retry-After` on 429, and backing off on 5xx. An
    /// exchanged token that 401s is replaced once. `path` may be an API path
    /// (`/cms/v3/…`) or an absolute URL.
    pub async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<reqwest::Response> {
        let resp = self.send_once(method.clone(), path, body).await?;
        if resp.status() == StatusCode::UNAUTHORIZED && self.drop_token().await {
            return self.send_once(method, path, body).await;
        }
        Ok(resp)
    }

    async fn send_once(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<reqwest::Response> {
        let url = if path.starts_with("http") {
            path.to_string()
        } else {
            format!("{}{path}", self.api_base)
        };
        let body = body.cloned();
        send_retried(&self.throttle, &format!("hubspot {path}"), move || {
            let url = url.clone();
            let method = method.clone();
            let body = body.clone();
            async move {
                let token = self.token().await?;
                let mut rb = self.client.request(method, &url).bearer_auth(token);
                if let Some(b) = &body {
                    rb = rb.json(b);
                }
                Ok(rb)
            }
        })
        .await
    }

    /// Send one file's bytes as a multipart/form-data PUT/POST (Source Code
    /// API writes take a single `file` field). The form is rebuilt per attempt
    /// because reqwest forms aren't cloneable.
    async fn send_file(
        &self,
        method: Method,
        path: &str,
        file_name: &str,
        data: &[u8],
    ) -> Result<reqwest::Response> {
        self.send_multipart(method, path, Vec::new(), file_name, data)
            .await
    }

    /// Multipart/form-data request with a `file` field plus extra text fields
    /// (Files API uploads take `fileName` / `folderPath` / `options`).
    async fn send_multipart(
        &self,
        method: Method,
        path: &str,
        fields: Vec<(String, String)>,
        file_name: &str,
        data: &[u8],
    ) -> Result<reqwest::Response> {
        let resp = self
            .send_multipart_once(method.clone(), path, fields.clone(), file_name, data)
            .await?;
        if resp.status() == StatusCode::UNAUTHORIZED && self.drop_token().await {
            return self
                .send_multipart_once(method, path, fields, file_name, data)
                .await;
        }
        Ok(resp)
    }

    async fn send_multipart_once(
        &self,
        method: Method,
        path: &str,
        fields: Vec<(String, String)>,
        file_name: &str,
        data: &[u8],
    ) -> Result<reqwest::Response> {
        let url = format!("{}{path}", self.api_base);
        let file_name = file_name.to_string();
        let data = Arc::new(data.to_vec());
        send_retried(&self.throttle, &format!("hubspot {path}"), move || {
            let url = url.clone();
            let method = method.clone();
            let fields = fields.clone();
            let file_name = file_name.clone();
            let data = data.clone();
            async move {
                let token = self.token().await?;
                let part =
                    reqwest::multipart::Part::bytes(data.as_ref().clone()).file_name(file_name);
                let mut form = reqwest::multipart::Form::new().part("file", part);
                for (k, v) in fields {
                    form = form.text(k, v);
                }
                Ok(self
                    .client
                    .request(method, &url)
                    .bearer_auth(token)
                    .multipart(form))
            }
        })
        .await
    }

    /// The connection label: the portal id when the account-details probe
    /// worked at connect, else a plain "HubSpot".
    pub async fn account_label(&self) -> Result<String> {
        Ok(self.label.clone())
    }

    /// Metadata for `{env}:{path}` (file or folder), cached for ~30s.
    pub async fn metadata(&self, env: &str, path: &str) -> Result<NodeMeta> {
        self.find(env, path)
            .await?
            .ok_or_else(|| anyhow!("hubspot {env}/{path}: not found"))
    }

    /// A design folder's children with their type, time and hash. Any failed
    /// lookup fails the listing: a partial one would make a mirror sync delete
    /// the files it is missing.
    pub async fn design_list(&self, env: &str, path: &str) -> Result<Vec<NodeMeta>> {
        let node = self.metadata(env, path).await?;
        if !node.folder {
            return Err(anyhow!("hubspot {env}/{path} is a file, not a directory"));
        }
        let lookups = node.children.into_iter().map(|name| {
            let child = if path.is_empty() {
                name.clone()
            } else {
                format!("{path}/{name}")
            };
            async move {
                let by_name = folder_by_name(&name);
                // Listed but gone (404): keep the entry, going by its name.
                let found = match by_name {
                    Some(_) => None,
                    None => self.find(env, &child).await?,
                };
                Ok::<_, anyhow::Error>(NodeMeta {
                    folder: found.as_ref().map_or(by_name == Some(true), |n| n.folder),
                    updated_at: found.as_ref().and_then(|n| n.updated_at),
                    hash: found.and_then(|n| n.hash),
                    children: Vec::new(),
                    name,
                })
            }
        });
        futures::stream::iter(lookups)
            .buffered(LOOKUPS)
            .try_collect()
            .await
    }

    /// [`Self::metadata`], with `None` for a path HubSpot 404s.
    async fn find(&self, env: &str, path: &str) -> Result<Option<NodeMeta>> {
        let key = (env.to_string(), path.to_string());
        {
            if let Some((fetched, node)) = self.metadata.lock().unwrap().get(&key) {
                if fetched.elapsed() < METADATA_TTL {
                    return Ok(Some(node.as_ref().clone()));
                }
            }
        }
        let api_paths = if path.is_empty() {
            design_root_paths(env).to_vec()
        } else {
            vec![format!(
                "/cms/v3/source-code/{env}/metadata/{}",
                urlenc_path(path)
            )]
        };
        for api_path in api_paths {
            let resp = self.send(Method::GET, &api_path, None).await?;
            let status = resp.status();
            if status == StatusCode::NOT_FOUND {
                continue;
            }
            let text = resp.text().await.unwrap_or_default();
            if !status.is_success() {
                return Err(anyhow!(
                    "hubspot {api_path} failed ({}): {text}",
                    status.as_u16()
                ));
            }
            let v: Value =
                serde_json::from_str(&text).with_context(|| format!("parse hubspot {api_path}"))?;
            let node = node_from_json(&v)
                .ok_or_else(|| anyhow!("hubspot {env}/{path}: malformed metadata"))?;
            self.metadata
                .lock()
                .unwrap()
                .insert(key, (Instant::now(), Arc::new(node.clone())));
            return Ok(Some(node));
        }
        Ok(None)
    }

    /// Drop cached metadata for an environment after a mutation so the next
    /// list re-fetches.
    pub fn invalidate_metadata(&self, env: &str) {
        self.metadata.lock().unwrap().retain(|(e, _), _| e != env);
    }

    /// Metadata stat for one path, or `None` when the portal 404s — the
    /// `exists()` primitive for transfer overwrite policies.
    pub async fn stat(&self, env: &str, path: &str) -> Option<NodeMeta> {
        self.metadata(env, path).await.ok()
    }

    /// Read one file's bytes (`Accept: application/octet-stream`).
    pub async fn content_get(&self, env: &str, path: &str) -> Result<Vec<u8>> {
        let api_path = format!("/cms/v3/source-code/{env}/content/{}", urlenc_path(path));
        let resp = self.send(Method::GET, &api_path, None).await?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Err(anyhow!("hubspot {env}/{path}: not found"));
        }
        if !status.is_success() {
            let code = status.as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(anyhow!("hubspot {api_path} failed ({code}): {text}"));
        }
        Ok(resp
            .bytes()
            .await
            .with_context(|| format!("read hubspot {env}/{path}"))?
            .to_vec())
    }

    /// Write one file (create and update are the same multipart PUT), after
    /// the client-side extension whitelist check.
    pub async fn content_put(&self, env: &str, path: &str, data: &[u8]) -> Result<()> {
        check_upload(path)?;
        let api_path = format!("/cms/v3/source-code/{env}/content/{}", urlenc_path(path));
        let name = path.rsplit('/').next().unwrap_or(path);
        let resp = self.send_file(Method::PUT, &api_path, name, data).await?;
        let status = resp.status();
        if !status.is_success() {
            let code = status.as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(anyhow!(
                "hubspot upload {env}/{path} failed ({code}): {text}"
            ));
        }
        self.invalidate_metadata(env);
        Ok(())
    }

    /// Delete one file. A 404 is not an error (idempotent cleanup after a
    /// best-effort rename).
    pub async fn content_delete(&self, env: &str, path: &str) -> Result<()> {
        let api_path = format!("/cms/v3/source-code/{env}/content/{}", urlenc_path(path));
        let resp = self.send(Method::DELETE, &api_path, None).await?;
        let status = resp.status();
        if !status.is_success() && status != StatusCode::NOT_FOUND {
            let code = status.as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(anyhow!(
                "hubspot delete {env}/{path} failed ({code}): {text}"
            ));
        }
        self.invalidate_metadata(env);
        Ok(())
    }

    // ---- Files API v3 (the File Manager, `/files/` root) ----

    /// List one File Manager folder's immediate children (subfolders first,
    /// then files; all pages), cached for ~30s. `folder_path` is relative to
    /// the `/files/` root ("" = root). Errors when the folder doesn't exist.
    pub async fn files_list(&self, folder_path: &str) -> Result<Vec<FileEntry>> {
        let folder_path = folder_path.trim_matches('/');
        let id = self.files_resolve_folder_id(folder_path).await?;
        self.files_listing(folder_path, id.as_deref()).await
    }

    /// The id of a File Manager folder (None for the root, which has none),
    /// resolving segment-by-segment from the root so every ancestor's listing
    /// lands in the cache along the way.
    async fn files_resolve_folder_id(&self, folder_path: &str) -> Result<Option<String>> {
        if folder_path.is_empty() {
            return Ok(None);
        }
        let mut cur = String::new();
        let mut id: Option<String> = None;
        for seg in folder_path.split('/') {
            let entries = self.files_listing(&cur, id.as_deref()).await?;
            let child = entries
                .iter()
                .find(|e| e.folder && e.name == seg)
                .ok_or_else(|| anyhow!("hubspot /files/{folder_path}: folder not found"))?;
            id = Some(child.id.clone());
            cur = if cur.is_empty() {
                seg.to_string()
            } else {
                format!("{cur}/{seg}")
            };
        }
        Ok(id)
    }

    /// One folder's listing, from the cache when fresh, else paged API calls.
    /// The root (no folder id) lists with `parentFolderId` omitted — the real
    /// API then returns *every* file/folder in the portal, so root children
    /// are filtered client-side to depth-1 paths (documented in the plan:
    /// there is no root-scoped list parameter in v3).
    async fn files_listing(
        &self,
        folder_path: &str,
        folder_id: Option<&str>,
    ) -> Result<Vec<FileEntry>> {
        {
            if let Some((fetched, entries)) = self.files_listings.lock().unwrap().get(folder_path)
            {
                if fetched.elapsed() < METADATA_TTL {
                    return Ok(entries.as_ref().clone());
                }
            }
        }
        let mut entries = self.files_list_kind("folders", folder_id, true).await?;
        entries.extend(self.files_list_kind("files", folder_id, false).await?);
        if folder_path.is_empty() {
            entries.retain(|e| e.path.trim_matches('/').matches('/').count() == 0);
        }
        self.files_listings.lock().unwrap().insert(
            folder_path.to_string(),
            (Instant::now(), Arc::new(entries.clone())),
        );
        Ok(entries)
    }

    /// Page through one Files API search endpoint (`files` or `folders`),
    /// following the `paging.next.after` cursor.
    async fn files_list_kind(
        &self,
        kind: &str,
        parent_id: Option<&str>,
        folder: bool,
    ) -> Result<Vec<FileEntry>> {
        let mut out = Vec::new();
        let mut after: Option<String> = None;
        loop {
            // The plain list URLs 405 at HubSpot's edge — listing goes
            // through the GET search endpoints (same params + response).
            let mut api_path = format!("/files/v3/{kind}/search?limit=100");
            if let Some(id) = parent_id {
                api_path += &format!("&parentFolderId={id}");
            }
            if let Some(a) = &after {
                api_path += &format!("&after={}", urlenc_path(a));
            }
            let resp = self.send(Method::GET, &api_path, None).await?;
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if !status.is_success() {
                return Err(anyhow!(
                    "hubspot {api_path} failed ({}): {text}",
                    status.as_u16()
                ));
            }
            let v: Value =
                serde_json::from_str(&text).with_context(|| format!("parse hubspot {api_path}"))?;
            if let Some(results) = v.get("results").and_then(|r| r.as_array()) {
                out.extend(results.iter().filter_map(|r| file_entry_from_json(r, folder)));
            }
            match v
                .get("paging")
                .and_then(|p| p.get("next"))
                .and_then(|n| n.get("after"))
                .and_then(|a| a.as_str())
            {
                Some(a) => after = Some(a.to_string()),
                None => break,
            }
        }
        Ok(out)
    }

    /// Stat one File Manager path (file or folder), or `None` — the
    /// `exists()` primitive for the transfer overwrite policies.
    pub async fn files_stat(&self, path: &str) -> Option<FileEntry> {
        let path = path.trim_matches('/');
        if path.is_empty() {
            return None; // the files root — handled by the caller
        }
        let (parent, name) = match path.rsplit_once('/') {
            Some((p, n)) => (p, n),
            None => ("", path),
        };
        self.files_list(parent)
            .await
            .ok()?
            .into_iter()
            .find(|e| e.name == name)
    }

    /// Read one File Manager file's bytes. Public files come straight off
    /// their CDN URL (no bearer — a different host must not see the token,
    /// and CDN traffic doesn't touch the API quota); `PRIVATE` files go
    /// through `GET /files/v3/files/{id}/signed-url` first.
    pub async fn files_read(&self, path: &str) -> Result<Vec<u8>> {
        let entry = self
            .files_stat(path)
            .await
            .ok_or_else(|| anyhow!("hubspot /files/{path}: not found"))?;
        if entry.folder {
            return Err(anyhow!("hubspot /files/{path} is a folder, not a file"));
        }
        let url = if entry.access == "PRIVATE" {
            let api_path = format!("/files/v3/files/{}/signed-url", entry.id);
            let resp = self.send(Method::GET, &api_path, None).await?;
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if !status.is_success() {
                return Err(anyhow!(
                    "hubspot {api_path} failed ({}): {text}",
                    status.as_u16()
                ));
            }
            let v: Value =
                serde_json::from_str(&text).with_context(|| format!("parse hubspot {api_path}"))?;
            v.get("url")
                .and_then(|u| u.as_str())
                .map(str::to_string)
                .ok_or_else(|| anyhow!("hubspot {api_path}: no signed url in response"))?
        } else {
            entry
                .url
                .clone()
                .ok_or_else(|| anyhow!("hubspot /files/{path}: no hosting url"))?
        };
        let resp = self
            .client
            .get(&url)
            .send()
            .await
            .with_context(|| format!("download hubspot /files/{path}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(anyhow!(
                "hubspot cdn download /files/{path} failed ({})",
                status.as_u16()
            ));
        }
        Ok(resp
            .bytes()
            .await
            .with_context(|| format!("read hubspot /files/{path}"))?
            .to_vec())
    }

    /// Write one File Manager file: replace in place (`PUT …/{id}`) when the
    /// path already exists so references keep working, else upload
    /// (`POST /files/v3/files`). No extension whitelist here — unlike the
    /// Design Manager, the Files API accepts arbitrary types.
    pub async fn files_write(&self, path: &str, data: &[u8]) -> Result<()> {
        let path = path.trim_matches('/');
        let (parent, name) = match path.rsplit_once('/') {
            Some((p, n)) => (p, n),
            None => ("", path),
        };
        if name.is_empty() {
            return Err(anyhow!("hubspot /files/{path} is a folder, not a file"));
        }
        match self.files_stat(path).await {
            Some(e) if e.folder => {
                return Err(anyhow!("hubspot /files/{path} is a folder, not a file"))
            }
            Some(e) => {
                let api_path = format!("/files/v3/files/{}", e.id);
                let resp = self
                    .send_multipart(Method::PUT, &api_path, Vec::new(), name, data)
                    .await?;
                let status = resp.status();
                if !status.is_success() {
                    let code = status.as_u16();
                    let text = resp.text().await.unwrap_or_default();
                    return Err(anyhow!(
                        "hubspot replace /files/{path} failed ({code}): {text}"
                    ));
                }
            }
            None => {
                let options = serde_json::json!({"access": FILES_UPLOAD_ACCESS}).to_string();
                let fields = vec![
                    ("fileName".to_string(), name.to_string()),
                    (
                        "folderPath".to_string(),
                        format!("/{}", parent.trim_matches('/')),
                    ),
                    ("options".to_string(), options),
                ];
                let resp = self
                    .send_multipart(Method::POST, "/files/v3/files", fields, name, data)
                    .await?;
                let status = resp.status();
                if !status.is_success() {
                    let code = status.as_u16();
                    let text = resp.text().await.unwrap_or_default();
                    return Err(anyhow!(
                        "hubspot upload /files/{path} failed ({code}): {text}"
                    ));
                }
            }
        }
        self.invalidate_files();
        Ok(())
    }

    /// Rename a File Manager file in place (`PATCH …/files/{id}`). The API's
    /// `name` property excludes the extension, so the PATCH sends the stem.
    pub async fn files_rename_file(&self, id: &str, new_name: &str) -> Result<()> {
        let body = serde_json::json!({"name": files_name_stem(new_name)});
        let resp = self
            .send(Method::PATCH, &format!("/files/v3/files/{id}"), Some(&body))
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let code = status.as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(anyhow!("hubspot rename file {id} failed ({code}): {text}"));
        }
        self.invalidate_files();
        Ok(())
    }

    /// Rename a File Manager folder (`PATCH …/folders/{id}`). v3 folder
    /// updates are ASYNC: the response carries a task token whose status link
    /// we poll briefly, then give up and let the next listing refresh catch
    /// the result (documented best-effort).
    pub async fn files_rename_folder(&self, id: &str, new_name: &str) -> Result<()> {
        let body = serde_json::json!({"name": new_name});
        let resp = self
            .send(Method::PATCH, &format!("/files/v3/folders/{id}"), Some(&body))
            .await?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(anyhow!(
                "hubspot rename folder {id} failed ({}): {text}",
                status.as_u16()
            ));
        }
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(link) = v
                .get("links")
                .and_then(|l| l.get("status"))
                .and_then(|s| s.as_str())
            {
                self.poll_folder_task(link).await?;
            }
        }
        self.invalidate_files();
        Ok(())
    }

    /// Poll a folder-update task for ~2.5s. Still-pending is not an error —
    /// the listing cache is dropped either way, so the next list re-fetches.
    async fn poll_folder_task(&self, status_link: &str) -> Result<()> {
        for _ in 0..10 {
            let resp = self.send(Method::GET, status_link, None).await?;
            let v: Value = resp.json().await.unwrap_or_default();
            match v.get("status").and_then(|s| s.as_str()) {
                Some("COMPLETE") => return Ok(()),
                Some(s) if s == "FAILED" || s == "CANCELED" => {
                    return Err(anyhow!("hubspot folder update task {s}"))
                }
                _ => tokio::time::sleep(Duration::from_millis(250)).await,
            }
        }
        Ok(())
    }

    /// Create a File Manager folder (real folders here — the Files API has
    /// them, so no `.faro-keep` placeholder is needed under `/files/`).
    pub async fn files_create_folder(&self, path: &str) -> Result<()> {
        let path = path.trim_matches('/');
        let (parent, name) = match path.rsplit_once('/') {
            Some((p, n)) => (p, n),
            None => ("", path),
        };
        if name.is_empty() {
            return Err(anyhow!("the /files root already exists"));
        }
        let body = serde_json::json!({
            "name": name,
            "parentFolderPath": format!("/{}", parent.trim_matches('/')),
        });
        let resp = self
            .send(Method::POST, "/files/v3/folders", Some(&body))
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let code = status.as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(anyhow!(
                "hubspot create folder /files/{path} failed ({code}): {text}"
            ));
        }
        self.invalidate_files();
        Ok(())
    }

    /// Delete one File Manager file. A 404 is not an error (idempotent
    /// cleanup, mirroring `content_delete`).
    pub async fn files_delete_file(&self, id: &str) -> Result<()> {
        let resp = self
            .send(Method::DELETE, &format!("/files/v3/files/{id}"), None)
            .await?;
        let status = resp.status();
        if !status.is_success() && status != StatusCode::NOT_FOUND {
            let code = status.as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(anyhow!("hubspot delete file {id} failed ({code}): {text}"));
        }
        self.invalidate_files();
        Ok(())
    }

    /// Delete one (already empty) File Manager folder.
    pub async fn files_delete_folder(&self, id: &str) -> Result<()> {
        let resp = self
            .send(Method::DELETE, &format!("/files/v3/folders/{id}"), None)
            .await?;
        let status = resp.status();
        if !status.is_success() && status != StatusCode::NOT_FOUND {
            let code = status.as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(anyhow!(
                "hubspot delete folder {id} failed ({code}): {text}"
            ));
        }
        self.invalidate_files();
        Ok(())
    }

    /// Drop cached File Manager listings after a mutation so the next list
    /// re-fetches.
    pub fn invalidate_files(&self) {
        self.files_listings.lock().unwrap().clear();
    }

    // ---- HubDB API v3 (the `hubdb` + `hubdb (published)` roots) ----

    /// GET a JSON API path with the standard status/error handling.
    async fn get_json(&self, api_path: &str) -> Result<Value> {
        let resp = self.send(Method::GET, api_path, None).await?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(anyhow!(
                "hubspot {api_path} failed ({}): {text}",
                status.as_u16()
            ));
        }
        serde_json::from_str(&text).with_context(|| format!("parse hubspot {api_path}"))
    }

    /// Send a mutation and return its JSON body (`Null` when empty). A 207
    /// from a batch endpoint means some inputs failed, so it is an error.
    async fn send_json(&self, method: Method, api_path: &str, body: Option<&Value>) -> Result<Value> {
        let resp = self.send(method, api_path, body).await?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() || status == StatusCode::MULTI_STATUS {
            return Err(anyhow!(
                "hubspot {api_path} failed ({}): {text}",
                status.as_u16()
            ));
        }
        Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    /// Every `results` item of a cursor-paged listing (`paging.next.after`).
    async fn get_paged(&self, api_path: &str) -> Result<Vec<Value>> {
        let mut out = Vec::new();
        let mut after: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut p = api_path.to_string();
            if let Some(a) = &after {
                p.push(if p.contains('?') { '&' } else { '?' });
                p += &format!("after={}", urlenc_path(a));
            }
            let v = self.get_json(&p).await?;
            if let Some(results) = v.get("results").and_then(|r| r.as_array()) {
                out.extend(results.iter().cloned());
            }
            match v
                .get("paging")
                .and_then(|p| p.get("next"))
                .and_then(|n| n.get("after"))
                .and_then(|a| a.as_str())
            {
                Some(a) => after = Some(a.to_string()),
                None => return Ok(out),
            }
        }
        Err(anyhow!(
            "hubspot {api_path}: more than {MAX_PAGES} pages of results"
        ))
    }

    /// List all HubDB tables (paged), cached briefly.
    pub async fn hubdb_list(&self) -> Result<Vec<HubDbTable>> {
        {
            if let Some((fetched, tables)) = self.hubdb_tables.lock().unwrap().as_ref() {
                if fetched.elapsed() < METADATA_TTL {
                    return Ok(tables.as_ref().clone());
                }
            }
        }
        let out: Vec<HubDbTable> = self
            .get_paged("/cms/v3/hubdb/tables?limit=100")
            .await?
            .iter()
            .filter_map(hubdb_table_from_json)
            .collect();
        *self.hubdb_tables.lock().unwrap() = Some((Instant::now(), Arc::new(out.clone())));
        Ok(out)
    }

    /// Drop the cached table listing after a write or publish.
    pub fn invalidate_hubdb(&self) {
        *self.hubdb_tables.lock().unwrap() = None;
    }

    /// Stat one table by its virtual file name (`pricing.csv`), or `None`.
    pub async fn hubdb_stat(&self, file_name: &str) -> Option<HubDbTable> {
        let name = file_name.strip_suffix(".csv")?;
        self.hubdb_list()
            .await
            .ok()?
            .into_iter()
            .find(|t| t.name == name)
    }

    /// Table metadata with columns: the draft, or the published version.
    async fn hubdb_detail(&self, name: &str, published: bool) -> Result<HubDbTable> {
        let suffix = if published { "" } else { "/draft" };
        let detail = self
            .get_json(&format!(
                "/cms/v3/hubdb/tables/{}{suffix}",
                urlenc_path(name)
            ))
            .await
            .with_context(|| format!("hubspot hubdb table {name}: metadata"))?;
        hubdb_table_from_json(&detail)
            .ok_or_else(|| anyhow!("hubspot hubdb table {name}: malformed table metadata"))
    }

    /// Every row of a table: the draft, or the published version.
    async fn hubdb_rows(&self, name: &str, published: bool) -> Result<Vec<HubDbRow>> {
        let suffix = if published { "" } else { "/draft" };
        Ok(self
            .get_paged(&format!(
                "/cms/v3/hubdb/tables/{}/rows{suffix}?limit=100",
                urlenc_path(name)
            ))
            .await?
            .iter()
            .filter_map(hubdb_row_from_json)
            .collect())
    }

    /// Read one HubDB table as CSV bytes (see [`hubdb_to_csv`]). The draft is
    /// the latest state of the table, including unpublished edits; the
    /// published version is what the live site renders.
    pub async fn hubdb_read_csv(&self, file_name: &str, published: bool) -> Result<Vec<u8>> {
        let name = hubdb_table_name(file_name)?;
        let table = self.hubdb_detail(name, published).await?;
        let rows = self.hubdb_rows(name, published).await?;
        Ok(hubdb_to_csv(&table.columns, &rows))
    }

    /// Write a CSV back to a table's draft: rows are matched by the `id`
    /// column, only changed cells are sent, rows with an empty id are added
    /// and rows missing from the file are deleted (see [`hubdb_plan_write`],
    /// which validates the whole file before any request goes out). With
    /// `publish`, the draft is then published — which also publishes any
    /// other pending draft change on that table.
    pub async fn hubdb_write_csv(&self, file_name: &str, data: &[u8], publish: bool) -> Result<()> {
        let name = hubdb_table_name(file_name)?;
        if self.hubdb_stat(file_name).await.is_none() {
            return Err(anyhow!(
                "no HubDB table named `{name}` — tables and their columns are created in HubSpot; \
                 Faro edits the rows of existing tables"
            ));
        }
        let table = self.hubdb_detail(name, false).await?;
        let current = self.hubdb_rows(name, false).await?;
        let plan = hubdb_plan_write(&table, &current, data)
            .with_context(|| format!("hubdb table `{name}` was not changed"))?;
        let base = format!("/cms/v3/hubdb/tables/{}", urlenc_path(name));

        for chunk in plan.updates.chunks(HUBDB_BATCH) {
            let inputs: Vec<Value> = chunk
                .iter()
                .map(|(id, values)| serde_json::json!({ "id": id, "values": values }))
                .collect();
            self.send_json(
                Method::POST,
                &format!("{base}/rows/draft/batch/update"),
                Some(&serde_json::json!({ "inputs": inputs })),
            )
            .await?;
        }
        for chunk in plan.creates.chunks(HUBDB_BATCH) {
            let inputs: Vec<Value> = chunk
                .iter()
                .map(|values| serde_json::json!({ "values": values }))
                .collect();
            self.send_json(
                Method::POST,
                &format!("{base}/rows/draft/batch/create"),
                Some(&serde_json::json!({ "inputs": inputs })),
            )
            .await?;
        }
        for chunk in plan.deletes.chunks(HUBDB_BATCH) {
            self.send_json(
                Method::POST,
                &format!("{base}/rows/draft/batch/purge"),
                Some(&serde_json::json!({ "inputs": chunk })),
            )
            .await?;
        }
        if publish {
            self.send_json(Method::POST, &format!("{base}/draft/publish"), None)
                .await?;
        }
        self.invalidate_hubdb();
        Ok(())
    }

    // ---- CMS Pages API v3 (the `pages (draft)` + `pages (published)` roots) ----

    /// List a page collection (`site-pages` or `landing-pages`), cached
    /// briefly.
    pub async fn pages_list(&self, collection: &str) -> Result<Vec<PageEntry>> {
        {
            if let Some((fetched, pages)) = self.pages_listings.lock().unwrap().get(collection) {
                if fetched.elapsed() < METADATA_TTL {
                    return Ok(pages.as_ref().clone());
                }
            }
        }
        let out: Vec<PageEntry> = self
            .get_paged(&format!("/cms/v3/pages/{collection}?limit=100"))
            .await?
            .iter()
            .filter_map(page_entry_from_json)
            .collect();
        self.pages_listings
            .lock()
            .unwrap()
            .insert(collection.to_string(), (Instant::now(), Arc::new(out.clone())));
        Ok(out)
    }

    /// Drop cached page listings after a write or publish.
    pub fn invalidate_pages(&self) {
        self.pages_listings.lock().unwrap().clear();
    }

    /// One page's full JSON: its draft, or the live version.
    async fn page_json(&self, collection: &str, id: &str, published: bool) -> Result<Value> {
        let suffix = if published { "" } else { "/draft" };
        self.get_json(&format!("/cms/v3/pages/{collection}/{id}{suffix}"))
            .await
    }

    /// Read one page as pretty-printed JSON bytes — every module on the page
    /// and its field values sit under `layoutSections` / `widgets` /
    /// `widgetContainers`.
    pub async fn page_read(&self, collection: &str, id: &str, published: bool) -> Result<Vec<u8>> {
        let v = self.page_json(collection, id, published).await?;
        let mut out = serde_json::to_vec_pretty(&v).context("serialize page JSON")?;
        out.push(b'\n');
        Ok(out)
    }

    /// Write an edited page JSON back to the page's draft. Only top-level
    /// properties whose value differs from the current draft are sent, each
    /// as its complete value (HubSpot replaces nested objects such as
    /// `layoutSections` wholesale, so a partial one would drop modules).
    /// Properties left out of the file are untouched. With `publish`, the
    /// draft is then pushed live — HubSpot only allows that for a page that
    /// is already published.
    pub async fn page_write(
        &self,
        collection: &str,
        id: &str,
        data: &[u8],
        publish: bool,
    ) -> Result<()> {
        let edited: Value = serde_json::from_slice(data)
            .map_err(|e| anyhow!("page {id} was not changed: the file isn't valid JSON ({e})"))?;
        let current = self.page_json(collection, id, false).await?;
        let patch = page_patch(&current, &edited)
            .with_context(|| format!("page {id} was not changed"))?;
        let base = format!("/cms/v3/pages/{collection}/{id}/draft");
        if !patch.is_empty() {
            self.send_json(Method::PATCH, &base, Some(&Value::Object(patch)))
                .await?;
        }
        if publish {
            self.send_json(Method::POST, &format!("{base}/push-live"), None)
                .await?;
        }
        self.invalidate_pages();
        Ok(())
    }
}

/// Open a HubSpot session from a profile whose private-app token is in the OS
/// keychain (`hubspot:{profile_id}`). Validates the token against account
/// details (the one endpoint every private-app token can read, so 401 means a
/// bad token — not a missing scope), then detects which roots the app's
/// scopes unlock: a scope the app lacks hides that root instead of failing
/// connect. Connect only fails when *no* surface is usable.
pub async fn hubspot_connect(profile: &ConnectionProfile) -> Result<HubSpotSession> {
    let token = crate::credentials::get_secret(&credential_key(&profile.id))?;
    connect_with_secret(profile, token).await
}

pub(crate) async fn connect_with_secret(
    profile: &ConnectionProfile,
    token: Option<String>,
) -> Result<HubSpotSession> {
    let token = token
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            anyhow!(
                "This HubSpot connection has no saved credential. Open it in the connection \
                 editor and paste a private-app token (pat-…) or a personal access key."
            )
        })?;

    let client = crate::proxy::http_client_builder(profile)?
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(300))
        .user_agent(concat!("Faro/", env!("CARGO_PKG_VERSION")))
        .build()
        .context("building HubSpot HTTP client")?;

    let mut session = HubSpotSession {
        id: Uuid::new_v4().to_string(),
        profile: profile.clone(),
        client,
        api_base: env_or("FARO_HUBSPOT_API_BASE", API_BASE),
        auth: Auth::Token(token.clone()),
        throttle: HttpThrottle::new(MIN_INTERVAL),
        label: "HubSpot".to_string(),
        surfaces: Surfaces::default(),
        metadata: StdMutex::new(HashMap::new()),
        files_listings: StdMutex::new(HashMap::new()),
        hubdb_tables: StdMutex::new(None),
        pages_listings: StdMutex::new(HashMap::new()),
    };

    // Anything but a `pat-…` token should be a personal access key. One that
    // HubSpot refuses to exchange stays a plain bearer token, and the probe
    // below reports it.
    if !token.starts_with("pat-") {
        if let Some((access, life)) = session.exchange_key(&token).await? {
            session.auth = Auth::PersonalKey {
                key: token,
                cache: tokio::sync::Mutex::new(Some((access, Instant::now() + life))),
            };
        }
    }

    // Token validity + label in one call.
    let resp = session
        .send(Method::GET, "/account-info/v3/details", None)
        .await?;
    let status = resp.status();
    if status == StatusCode::UNAUTHORIZED {
        return Err(anyhow!(
            "HubSpot rejected the credential (401). Paste a private-app token (pat-…, from \
             Settings → Integrations → Private Apps → your app → Show token) or a personal \
             access key (from app.hubspot.com/l/personal-access-key)."
        ));
    }
    if status.is_success() {
        if let Ok(v) = resp.json::<Value>().await {
            if let Some(pid) = v.get("portalId").and_then(|p| p.as_i64()) {
                session.label = format!("HubSpot portal {pid}");
            }
        }
    }

    // Surface detection: one scope per root.
    let mut design = false;
    for path in design_root_paths("draft") {
        design = design || probe_surface(&session, &path).await?;
    }
    session.surfaces = Surfaces {
        design,
        files: probe_surface(&session, "/files/v3/files/search?limit=1").await?,
        hubdb: probe_surface(&session, "/cms/v3/hubdb/tables?limit=1").await?,
        pages: probe_surface(&session, "/cms/v3/pages/site-pages?limit=1").await?,
    };
    let s = session.surfaces;
    if !s.design && !s.files && !s.hubdb && !s.pages {
        return Err(anyhow!(
            "The credential is valid, but it has none of the scopes Faro uses. Enable at least \
             one on the private app or personal access key — `content` (Design Manager files \
             and pages), `files` (File Manager), or `hubdb` (HubDB tables) — then reconnect."
        ));
    }
    Ok(session)
}

/// One surface probe at connect: available on 2xx, hidden on 403 (missing
/// scope) or any other non-success, fatal on 401 (bad token — the surface
/// probes run after account details, so this shouldn't happen).
async fn probe_surface(session: &HubSpotSession, path: &str) -> Result<bool> {
    let resp = session.send(Method::GET, path, None).await?;
    let status = resp.status();
    if status == StatusCode::UNAUTHORIZED {
        return Err(anyhow!(
            "HubSpot rejected the credential (401). Check the private-app token or personal \
             access key."
        ));
    }
    Ok(status.is_success())
}

/// Parse one metadata object from the Source Code API's JSON. A folder's
/// children come as an array of names; a file inside a module has no times (0).
pub fn node_from_json(v: &Value) -> Option<NodeMeta> {
    let name = v.get("name").and_then(|x| x.as_str())?.to_string();
    let folder = v.get("folder").and_then(|x| x.as_bool()).unwrap_or(false);
    // Anything but names would list as an empty folder: refuse it instead.
    let children = match v.get("children").and_then(|c| c.as_array()) {
        Some(names) => names
            .iter()
            .map(|c| c.as_str().map(str::to_string))
            .collect::<Option<Vec<_>>>()?,
        None => Vec::new(),
    };
    Some(NodeMeta {
        name,
        folder,
        updated_at: v
            .get("updatedAt")
            .and_then(parse_timestamp)
            .filter(|t| *t > 0),
        hash: v.get("hash").and_then(|h| h.as_str()).map(str::to_string),
        children,
    })
}

/// Parse one entry from the Files API's paged `results` arrays (files or
/// folders). v3 ids may come back as numbers or strings; `createdAt` /
/// `updatedAt` are ISO-8601 strings (handled by [`parse_timestamp`]). The
/// display name is the basename of `path` because a file's `name` field
/// excludes its extension.
pub fn file_entry_from_json(v: &Value, folder: bool) -> Option<FileEntry> {
    let id = v
        .get("id")
        .and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_i64().map(|n| n.to_string())))?;
    let path = v.get("path").and_then(|p| p.as_str())?.to_string();
    let name = path.trim_matches('/').rsplit('/').next()?.to_string();
    Some(FileEntry {
        id,
        name,
        path,
        folder,
        size: v.get("size").and_then(|s| s.as_u64()).unwrap_or(0),
        access: v
            .get("access")
            .and_then(|a| a.as_str())
            .unwrap_or("PUBLIC_INDEXABLE")
            .to_string(),
        url: v.get("defaultHostingUrl")
            .and_then(|u| u.as_str())
            .or_else(|| v.get("url").and_then(|u| u.as_str()))
            .map(str::to_string),
        updated_at: v.get("updatedAt").and_then(parse_timestamp),
    })
}

/// The Files API's `name` property excludes the extension (the `path` keeps
/// it), so a rename PATCH sends the stem and the portal keeps the current
/// extension.
pub fn files_name_stem(name: &str) -> &str {
    match name.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem,
        _ => name,
    }
}

/// HubSpot timestamps are epoch milliseconds; tolerate ISO-8601 strings too
/// (riding Shopify's parser).
pub fn parse_timestamp(v: &Value) -> Option<i64> {
    if let Some(ms) = v.as_i64() {
        // Values past ~year 5138 in seconds must be milliseconds.
        return Some(if ms.abs() > 100_000_000_000 {
            ms / 1000
        } else {
            ms
        });
    }
    v.as_str().and_then(crate::session::shopify::parse_time)
}

/// Parse one HubDB table summary/detail. v3 ids may come back as numbers or
/// strings; `columns` (schema order) only appears on the detail response.
pub fn hubdb_table_from_json(v: &Value) -> Option<HubDbTable> {
    let id = v
        .get("id")
        .and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_i64().map(|n| n.to_string())))?;
    let name = v.get("name").and_then(|n| n.as_str())?.to_string();
    let mut columns = Vec::new();
    let mut column_types = Vec::new();
    for c in v.get("columns").and_then(|c| c.as_array()).into_iter().flatten() {
        if let Some(n) = c.get("name").and_then(|n| n.as_str()) {
            columns.push(n.to_string());
            column_types.push(
                c.get("type")
                    .and_then(|t| t.as_str())
                    .unwrap_or("")
                    .to_ascii_uppercase(),
            );
        }
    }
    let published = match v.get("published").and_then(|p| p.as_bool()) {
        Some(p) => p,
        None => v.get("publishedAt").is_some_and(|p| !p.is_null()),
    };
    Some(HubDbTable {
        id,
        name,
        updated_at: v.get("updatedAt").and_then(parse_timestamp),
        columns,
        column_types,
        published,
    })
}

/// The table name behind a virtual `{name}.csv` file (the roots are flat).
fn hubdb_table_name(file_name: &str) -> Result<&str> {
    file_name
        .strip_suffix(".csv")
        .filter(|n| !n.is_empty() && !n.contains('/'))
        .ok_or_else(|| anyhow!("hubspot hubdb {file_name}: not a table (flat .csv list)"))
}

/// Parse one HubDB row (`{id, values}`), tolerating numeric ids.
pub fn hubdb_row_from_json(v: &Value) -> Option<HubDbRow> {
    let id = v
        .get("id")
        .and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_i64().map(|n| n.to_string())))?;
    let values = v
        .get("values")
        .and_then(|x| x.as_object())
        .cloned()
        .unwrap_or_default();
    Some(HubDbRow { id, values })
}

/// Serialize a HubDB table to CSV bytes: an `id` column first (the stable
/// HubDB row id — required for any safe future write-back), then one column
/// per table column in schema order, values from each row's `values` map.
/// RFC-4180 quoting (a cell is quoted when it contains `,`, `"`, `\n` or
/// `\r`; embedded quotes double), `\r\n` line endings, UTF-8. `null`/missing
/// values render empty; numbers and booleans render plain; structured values
/// (arrays/objects — e.g. multi-select columns) render as compact JSON.
pub fn hubdb_to_csv(columns: &[String], rows: &[HubDbRow]) -> Vec<u8> {
    let mut out = String::new();
    let mut header: Vec<&str> = Vec::with_capacity(columns.len() + 1);
    header.push("id");
    header.extend(columns.iter().map(String::as_str));
    csv_row(&mut out, &header);
    for row in rows {
        let mut cells: Vec<String> = Vec::with_capacity(columns.len() + 1);
        cells.push(row.id.clone());
        for col in columns {
            cells.push(hubdb_cell_text(row.values.get(col)));
        }
        csv_row(&mut out, &cells);
    }
    out.into_bytes()
}

/// One value as CSV cell text: `null`/missing empty, strings as-is, numbers
/// and booleans plain, structured values as compact JSON.
fn hubdb_cell_text(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(v) => v.to_string(),
    }
}

/// CSV cell text back to a HubDB value. Empty clears the cell. Text columns
/// stay strings (so "007" is not turned into a number); every other type
/// takes the cell as JSON when it parses — numbers, booleans, and the
/// objects/arrays that select, image and foreign-id columns use.
pub fn hubdb_cell_to_value(cell: &str, column_type: &str) -> Value {
    if cell.is_empty() {
        return Value::Null;
    }
    if matches!(column_type, "TEXT" | "RICHTEXT" | "URL" | "") {
        return Value::String(cell.to_string());
    }
    match serde_json::from_str::<Value>(cell.trim()) {
        Ok(v) if !v.is_string() && !v.is_null() => v,
        _ => Value::String(cell.to_string()),
    }
}

/// Parse RFC-4180 CSV text into records: quoted cells may hold commas,
/// doubled quotes and line breaks; `\r\n` and `\n` both end a record; a
/// leading BOM and blank lines are skipped.
pub fn parse_csv(text: &str) -> Result<Vec<Vec<String>>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut records = Vec::new();
    let mut rec: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut in_quotes = false;
    let mut any = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c != '"' {
                cell.push(c);
            } else if chars.peek() == Some(&'"') {
                chars.next();
                cell.push('"');
            } else {
                in_quotes = false;
            }
            continue;
        }
        match c {
            '"' if cell.is_empty() => {
                in_quotes = true;
                any = true;
            }
            ',' => {
                rec.push(std::mem::take(&mut cell));
                any = true;
            }
            '\r' | '\n' => {
                if c == '\r' && chars.peek() == Some(&'\n') {
                    chars.next();
                }
                if any {
                    rec.push(std::mem::take(&mut cell));
                    records.push(std::mem::take(&mut rec));
                }
                any = false;
            }
            _ => {
                cell.push(c);
                any = true;
            }
        }
    }
    if in_quotes {
        return Err(anyhow!("the CSV ends inside a quoted cell"));
    }
    if any {
        rec.push(cell);
        records.push(rec);
    }
    Ok(records)
}

/// What a CSV write does to a table's draft rows.
#[derive(Debug, Default, PartialEq)]
pub struct HubDbPlan {
    /// Row id → only the cells that changed.
    pub updates: Vec<(String, serde_json::Map<String, Value>)>,
    /// New rows (CSV rows with an empty `id`).
    pub creates: Vec<serde_json::Map<String, Value>>,
    /// Ids of rows that are in the table but not in the file.
    pub deletes: Vec<String>,
}

/// Diff an edited CSV against a table's current draft rows. The file is
/// validated as a whole before anything is returned, so a bad file changes
/// nothing: the first column must be `id`, every other header must be an
/// existing column (columns absent from the file are left alone), an id must
/// exist in the table and appear once. A file with no rows at all is refused
/// instead of emptying the table.
pub fn hubdb_plan_write(table: &HubDbTable, current: &[HubDbRow], csv: &[u8]) -> Result<HubDbPlan> {
    let text = std::str::from_utf8(csv).map_err(|_| anyhow!("the CSV isn't valid UTF-8"))?;
    let mut records = parse_csv(text)?;
    if records.is_empty() {
        return Err(anyhow!(
            "the CSV is empty — it needs a header row: `id`, then column names"
        ));
    }
    let header = records.remove(0);
    if !header
        .first()
        .is_some_and(|h| h.trim().eq_ignore_ascii_case("id"))
    {
        return Err(anyhow!(
            "the first CSV column must be `id` (leave the cell empty to add a row)"
        ));
    }
    // (CSV cell index, column name, column type)
    let mut cols: Vec<(usize, &str, &str)> = Vec::new();
    for (i, h) in header.iter().enumerate().skip(1) {
        let h = h.trim();
        let Some(pos) = table.columns.iter().position(|c| c == h) else {
            return Err(anyhow!(
                "column `{h}` isn't in the table (it has: {}) — columns are added in HubSpot",
                table.columns.join(", ")
            ));
        };
        if cols.iter().any(|c| c.1 == h) {
            return Err(anyhow!("column `{h}` appears twice in the CSV header"));
        }
        let ty = table.column_types.get(pos).map(String::as_str).unwrap_or("");
        cols.push((i, h, ty));
    }

    let by_id: HashMap<&str, &HubDbRow> = current.iter().map(|r| (r.id.as_str(), r)).collect();
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut plan = HubDbPlan::default();
    for (n, rec) in records.iter().enumerate() {
        let row_no = n + 1;
        if rec.iter().all(|c| c.trim().is_empty()) {
            continue;
        }
        if rec.len() > header.len() {
            return Err(anyhow!(
                "row {row_no} has {} cells but the header has {}",
                rec.len(),
                header.len()
            ));
        }
        let cell = |i: usize| rec.get(i).map(String::as_str).unwrap_or("");
        let id = cell(0).trim();
        if id.is_empty() {
            plan.creates.push(
                cols.iter()
                    .filter(|(i, _, _)| !cell(*i).is_empty())
                    .map(|(i, name, ty)| (name.to_string(), hubdb_cell_to_value(cell(*i), ty)))
                    .collect(),
            );
            continue;
        }
        let Some(row) = by_id.get(id) else {
            return Err(anyhow!(
                "row {row_no}: id {id} isn't in the table — clear the id cell to add it as a new row"
            ));
        };
        if !seen.insert(id) {
            return Err(anyhow!("row {row_no}: id {id} appears twice in the CSV"));
        }
        let mut changed = serde_json::Map::new();
        for (i, name, ty) in &cols {
            let now = hubdb_cell_text(row.values.get(*name)).replace("\r\n", "\n");
            if now != cell(*i).replace("\r\n", "\n") {
                changed.insert(name.to_string(), hubdb_cell_to_value(cell(*i), ty));
            }
        }
        if !changed.is_empty() {
            plan.updates.push((id.to_string(), changed));
        }
    }
    plan.deletes = current
        .iter()
        .filter(|r| !seen.contains(r.id.as_str()))
        .map(|r| r.id.clone())
        .collect();
    if !plan.deletes.is_empty() && seen.is_empty() && plan.creates.is_empty() {
        return Err(anyhow!(
            "the CSV has no rows, which would delete all {} rows of the table — refusing. \
             Empty a table from HubSpot instead",
            plan.deletes.len()
        ));
    }
    Ok(plan)
}

/// Parse one page from a pages listing (numeric ids tolerated).
pub fn page_entry_from_json(v: &Value) -> Option<PageEntry> {
    let id = v
        .get("id")
        .and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_i64().map(|n| n.to_string())))?;
    let state = |key: &str| {
        v.get(key)
            .and_then(|s| s.as_str())
            .is_some_and(|s| s.starts_with("PUBLISHED"))
    };
    let published = match v.get("currentlyPublished").and_then(|p| p.as_bool()) {
        Some(p) => p,
        None => state("currentState") || state("state"),
    };
    Some(PageEntry {
        id,
        slug: v
            .get("slug")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string(),
        published,
        updated_at: v.get("updatedAt").and_then(parse_timestamp),
    })
}

/// The virtual file name of a page: `{slug}.{id}.json`, the slug flattened
/// (`/` → `--`, characters Windows forbids → `_`, empty → `home`). Only the
/// id is load-bearing — see [`page_id_from_name`].
pub fn page_file_name(page: &PageEntry) -> String {
    let mut stem: String = page
        .slug
        .trim_matches('/')
        .replace('/', "--")
        .chars()
        .map(|c| {
            if c.is_control() || "\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    if stem.is_empty() {
        stem = "home".to_string();
    }
    format!("{stem}.{}.json", page.id)
}

/// The page id in a virtual file name: the digits before `.json`
/// (`pricing.123.json` and plain `123.json` both give `123`).
pub fn page_id_from_name(name: &str) -> Option<&str> {
    let id = name.strip_suffix(".json")?.rsplit('.').next()?;
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

/// The top-level properties of an edited page that differ from the current
/// draft, minus the ones HubSpot owns ([`PAGE_READ_ONLY`]). Each is the
/// complete edited value.
pub fn page_patch(current: &Value, edited: &Value) -> Result<serde_json::Map<String, Value>> {
    let edited = edited
        .as_object()
        .ok_or_else(|| anyhow!("the file must be one JSON object (the page)"))?;
    Ok(edited
        .iter()
        .filter(|(k, _)| !PAGE_READ_ONLY.contains(&k.as_str()))
        .filter(|(k, v)| current.get(k.as_str()) != Some(*v))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect())
}

/// One CSV record: cells joined with commas, RFC-4180 quoted, `\r\n` end.
fn csv_row<S: AsRef<str>>(out: &mut String, cells: &[S]) {
    for (i, cell) in cells.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let v = cell.as_ref();
        if v.contains([',', '"', '\n', '\r']) {
            out.push('"');
            out.push_str(&v.replace('"', "\"\""));
            out.push('"');
        } else {
            out.push_str(v);
        }
    }
    out.push_str("\r\n");
}

/// Percent-encode each path segment (HubSpot paths may carry spaces and
/// unicode), preserving the `/` separators.
fn urlenc_path(path: &str) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    path.split('/')
        .map(|seg| utf8_percent_encode(seg, NON_ALPHANUMERIC).to_string())
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_that_settle_the_type() {
        for folder in ["templates", "P7 2019 - Global", "hero.module", "api.functions"] {
            assert_eq!(folder_by_name(folder), Some(true), "{folder}");
        }
        for unsure in ["main.css", "EP Modular.template.json", "v1.2"] {
            assert_eq!(folder_by_name(unsure), None, "{unsure}");
        }
    }

    #[test]
    fn exchanged_token_lifetime_is_bounded() {
        let at = |ms: i64| serde_json::json!({ "oauthAccessToken": "t", "expiresAtMillis": ms });
        let now = 1_700_000_000_000;
        let life = |ms: i64| exchanged_token(&at(ms), now).expect("token").1;

        assert_eq!(life(now + 20 * 60_000), Duration::from_secs(20 * 60));
        // A local clock hours off, either way, still leaves a usable token.
        assert_eq!(life(now - 3_600_000), TOKEN_MARGIN + Duration::from_secs(60));
        assert_eq!(life(now + 36_000_000), TOKEN_MAX_LIFE);
        assert!(exchanged_token(&serde_json::json!({ "hubId": 1 }), now).is_none());
    }
}
