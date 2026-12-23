use super::{Capabilities, ChangeSignal, DirEntry, FileKind, RemoteFs};
use crate::session::gdrive::normalize;
use crate::session::hubspot::{
    page_file_name, page_id_from_name, FileEntry, HubDbTable, HubSpotSession, NodeMeta, PageEntry,
};
use anyhow::{anyhow, Context, Result};
use async_trait::async_trait;
use std::sync::Arc;

/// RemoteFs over four HubSpot surfaces sharing one session. The portal root
/// lists the virtual directories the private app's scopes unlock (probed at
/// connect): `design (draft)` and `design (published)` — labeled so the live
/// one is unmistakable — mapping to the CMS Source Code API v3's two
/// environments (`content` scope), plus `files` for the File Manager (Files
/// API v3, `files` scope), `hubdb` / `hubdb (published)` for HubDB tables as
/// virtual CSV files (`hubdb` scope), and `pages (draft)` / `pages
/// (published)` for website and landing pages as virtual JSON files
/// (`content` scope). Inside the design roots, folders come from the
/// metadata tree (`children` arrays); inside `files`, from the paged
/// folder/file listings (real folders). The HubDB roots are flat lists of
/// `{table}.csv` files; the pages roots hold `site/` and `landing/`, each a
/// flat list of `{slug}.{id}.json`. Both follow the design roots' rule: a
/// write to the draft root stays a draft, a write to the published root goes
/// live. Tables and pages themselves are created, renamed and deleted in
/// HubSpot. No chmod/symlinks; design rename is GET + PUT + DELETE
/// (the API has no atomic rename), File Manager rename is a PATCH (folders go
/// through the async update task). Everything carries size + updated
/// timestamps, so the change signal is `MtimeSize` (no etag exists).
pub struct HubSpotFs {
    session: Arc<HubSpotSession>,
}

impl HubSpotFs {
    pub fn new(session: Arc<HubSpotSession>) -> Self {
        Self { session }
    }

    /// Rename within the File Manager: files via `PATCH /files/v3/files/{id}`,
    /// folders via the async update task (`PATCH …/folders/{id}` + poll).
    async fn files_rename(&self, from_inner: &str, to_inner: &str) -> Result<()> {
        if from_inner.is_empty() || to_inner.is_empty() {
            return Err(anyhow!("the /files root can't be renamed from Faro"));
        }
        let from_parent = from_inner.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        let to_parent = to_inner.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        let to_name = to_inner.rsplit('/').next().unwrap_or(to_inner);
        if from_parent != to_parent {
            return Err(anyhow!(
                "moving across /files/ folders isn't supported — copy + delete instead"
            ));
        }
        let entry = self
            .session
            .files_stat(from_inner)
            .await
            .ok_or_else(|| anyhow!("hubspot /files/{from_inner}: not found"))?;
        if entry.folder {
            self.session.files_rename_folder(&entry.id, to_name).await
        } else {
            self.session.files_rename_file(&entry.id, to_name).await
        }
    }

    /// Delete within the File Manager. Recursive folder delete walks the tree
    /// with an explicit stack (the session's throttle keeps this inside the
    /// rate limit), deleting files, then folders bottom-up.
    async fn files_delete(&self, inner: &str, recursive: bool) -> Result<()> {
        if inner.is_empty() {
            return Err(anyhow!("the /files root can't be deleted from Faro"));
        }
        let entry = self
            .session
            .files_stat(inner)
            .await
            .ok_or_else(|| anyhow!("hubspot /files/{inner}: not found"))?;
        if !entry.folder {
            return self.session.files_delete_file(&entry.id).await;
        }
        if !recursive {
            return Err(anyhow!(
                "/files/{inner} is a directory — delete it recursively"
            ));
        }
        let mut stack = vec![(inner.to_string(), entry.id.clone())];
        let mut folders: Vec<String> = Vec::new();
        while let Some((path, id)) = stack.pop() {
            folders.push(id);
            for child in self.session.files_list(&path).await? {
                if child.folder {
                    stack.push((child.path.trim_matches('/').to_string(), child.id.clone()));
                } else {
                    self.session.files_delete_file(&child.id).await?;
                }
            }
        }
        for id in folders.iter().rev() {
            self.session.files_delete_folder(id).await?;
        }
        Ok(())
    }
}

/// Hidden placeholder that materializes "empty directories" — the Source Code
/// API has none; a folder exists only while a file sits under it. The `.txt`
/// extension keeps it inside the upload whitelist.
pub const KEEP_NAME: &str = ".faro-keep.txt";

/// Content written for the [`KEEP_NAME`] placeholder file.
const KEEP_CONTENT: &[u8] = b"# faro placeholder - keeps this directory on the portal\n";

/// The virtual root directory labels → Source Code API environments.
pub const DRAFT_DIR: &str = "design (draft)";
pub const PUBLISHED_DIR: &str = "design (published)";

/// The virtual root for the File Manager (Files API v3) — real folders, no
/// extension whitelist, uploads default to `PUBLIC_NOT_INDEXABLE`.
pub const FILES_DIR: &str = "files";

/// The virtual root for HubDB drafts (HubDB API v3): a flat list of
/// `{table-name}.csv` virtual files. Saving one writes the table's draft:
/// rows are matched on the `id` column, only changed cells are sent, rows
/// with an empty id are added and rows missing from the file are deleted.
pub const HUBDB_DIR: &str = "hubdb";

/// The published side of HubDB: reads return what the live site renders;
/// a write applies the CSV to the draft and then publishes the table.
pub const HUBDB_PUBLISHED_DIR: &str = "hubdb (published)";

/// The virtual roots for CMS pages (Pages API v3). Each holds one folder per
/// [`PAGE_KINDS`] entry with a flat list of `{slug}.{id}.json` files — the
/// page's full JSON, modules and their field values included. Saving under
/// the draft root updates the page's draft; saving under the published root
/// updates the draft and pushes it live.
pub const PAGES_DRAFT_DIR: &str = "pages (draft)";
pub const PAGES_PUBLISHED_DIR: &str = "pages (published)";

/// Folder name under a pages root → Pages API collection.
pub const PAGE_KINDS: [(&str, &str); 2] = [("site", "site-pages"), ("landing", "landing-pages")];

/// What a structural operation under the HubDB roots returns.
fn hubdb_structure(op: &str) -> anyhow::Error {
    anyhow!(
        "HubDB tables are created, renamed and deleted in HubSpot — Faro edits their rows \
         ({op} not supported)"
    )
}

/// What a structural operation under the pages roots returns.
fn pages_structure(op: &str) -> anyhow::Error {
    anyhow!(
        "pages are created, renamed and deleted in HubSpot — Faro edits their content \
         ({op} not supported)"
    )
}

/// Entering a root the private app's scopes don't cover. Connect hides these
/// roots, but a stale tree node or a deep link can still land here.
fn missing_scope(root: &str, scope: &str) -> anyhow::Error {
    anyhow!(
        "{root} needs the `{scope}` scope — enable it in HubSpot → Settings → Integrations → \
         Private Apps → your app → Scopes, then reconnect"
    )
}

/// The inner path under a virtual root ("" for the root itself), or `None`
/// when the path belongs to another root (`/hubdb2/x` is not under `hubdb`).
fn root_inner(norm_path: &str, root: &str) -> Option<String> {
    let t = norm_path.trim_start_matches('/');
    if t == root {
        return Some(String::new());
    }
    t.strip_prefix(root)?
        .strip_prefix('/')
        .map(|rest| rest.trim_matches('/').to_string())
}

/// The inner path under `/hubdb/` ("" for the hubdb root itself), or `None`
/// for other roots. The root is flat — a `/` in the inner path never
/// resolves to a table.
pub fn hubdb_inner(norm_path: &str) -> Option<String> {
    root_inner(norm_path, HUBDB_DIR)
}

/// A path under either HubDB root → (published?, inner path).
pub fn hubdb_target(norm_path: &str) -> Option<(bool, String)> {
    root_inner(norm_path, HUBDB_DIR)
        .map(|i| (false, i))
        .or_else(|| root_inner(norm_path, HUBDB_PUBLISHED_DIR).map(|i| (true, i)))
}

/// A path under either pages root → (published?, inner path).
pub fn pages_target(norm_path: &str) -> Option<(bool, String)> {
    root_inner(norm_path, PAGES_DRAFT_DIR)
        .map(|i| (false, i))
        .or_else(|| root_inner(norm_path, PAGES_PUBLISHED_DIR).map(|i| (true, i)))
}

/// The Pages API collection for a kind folder (`site` → `site-pages`).
fn page_collection(kind: &str) -> Option<&'static str> {
    PAGE_KINDS.iter().find(|(k, _)| *k == kind).map(|(_, c)| *c)
}

/// `site/pricing.123.json` → (`site-pages`, `123`). Errors name what the
/// path should look like, since a missing id is the common mistake.
fn page_ref(inner: &str) -> Result<(&'static str, &str)> {
    let (kind, file) = inner
        .split_once('/')
        .ok_or_else(|| anyhow!("{inner} is a directory, not a page"))?;
    let collection = page_collection(kind)
        .ok_or_else(|| anyhow!("unknown pages folder `{kind}` — expected `site` or `landing`"))?;
    let id = page_id_from_name(file).ok_or_else(|| {
        anyhow!(
            "`{file}` doesn't name an existing page — page files end in `.<page id>.json`, \
             and new pages are created in HubSpot"
        )
    })?;
    Ok((collection, id))
}

/// The inner path under `/files/` ("" for the files root itself), or `None`
/// when the path belongs to a design environment. This prefix check is the
/// split point: design-env paths go to the Source Code API, `/files/` paths
/// to the Files API.
pub fn files_inner(norm_path: &str) -> Option<String> {
    root_inner(norm_path, FILES_DIR)
}

/// Split a Faro path into (Source Code environment, path within it).
/// `/design (draft)/themes/x/main.css` → `("draft", "themes/x/main.css")`.
/// The inner path is empty for an environment root. Errors on anything
/// outside the two virtual roots.
pub fn split_path(faro_path: &str) -> Result<(&'static str, String)> {
    let norm = normalize(faro_path);
    let t = norm.trim_start_matches('/');
    let (root, rest) = match t.split_once('/') {
        Some((root, rest)) => (root, rest.trim_matches('/').to_string()),
        None => (t, String::new()),
    };
    let env = match root {
        DRAFT_DIR => "draft",
        PUBLISHED_DIR => "published",
        _ => {
            return Err(anyhow!(
                "{faro_path}: unknown HubSpot root — expected /{DRAFT_DIR}, /{PUBLISHED_DIR}, \
                 /{FILES_DIR}, /{HUBDB_DIR}, /{HUBDB_PUBLISHED_DIR}, /{PAGES_DRAFT_DIR} or \
                 /{PAGES_PUBLISHED_DIR}"
            ))
        }
    };
    Ok((env, rest))
}

/// Read one file's bytes, for the transfer + editor + preview arms.
pub async fn read_file(session: &HubSpotSession, faro_path: &str) -> Result<Vec<u8>> {
    let norm = normalize(faro_path);
    if let Some((published, inner)) = hubdb_target(&norm) {
        if inner.is_empty() {
            return Err(anyhow!("{faro_path} is a directory, not a file"));
        }
        return session.hubdb_read_csv(&inner, published).await;
    }
    if let Some((published, inner)) = pages_target(&norm) {
        let (collection, id) = page_ref(&inner)?;
        return session.page_read(collection, id, published).await;
    }
    if let Some(inner) = files_inner(&norm) {
        if inner.is_empty() {
            return Err(anyhow!("{faro_path} is a directory, not a file"));
        }
        return session.files_read(&inner).await;
    }
    let (env, path) = split_path(faro_path)?;
    if path.is_empty() {
        return Err(anyhow!("{faro_path} is a design environment, not a file"));
    }
    session.content_get(env, &path).await
}

/// Write one file's bytes, for the transfer + editor arms. `/files/` uploads
/// skip the Design Manager extension whitelist (the Files API accepts
/// arbitrary types) and default to `PUBLIC_NOT_INDEXABLE`. HubDB and page
/// writes go to the draft; under a `(published)` root they also go live.
pub async fn write_file(session: &HubSpotSession, faro_path: &str, data: &[u8]) -> Result<()> {
    let norm = normalize(faro_path);
    if let Some((publish, inner)) = hubdb_target(&norm) {
        if inner.is_empty() {
            return Err(anyhow!("cannot write {faro_path}: it is a directory"));
        }
        return session.hubdb_write_csv(&inner, data, publish).await;
    }
    if let Some((publish, inner)) = pages_target(&norm) {
        let (collection, id) = page_ref(&inner)?;
        return session.page_write(collection, id, data, publish).await;
    }
    if let Some(inner) = files_inner(&norm) {
        if inner.is_empty() {
            return Err(anyhow!("cannot write {faro_path}: it is a directory"));
        }
        return session.files_write(&inner, data).await;
    }
    let (env, path) = split_path(faro_path)?;
    if path.is_empty() {
        return Err(anyhow!(
            "cannot write {faro_path}: it is a design environment"
        ));
    }
    session.content_put(env, &path, data).await
}

/// Metadata size for transfer planning (0 when unknown).
pub async fn file_size(session: &HubSpotSession, faro_path: &str) -> u64 {
    let norm = normalize(faro_path);
    // Only the File Manager reports sizes. Design files, HubDB CSVs and page
    // JSON have none until their content is fetched.
    match files_inner(&norm) {
        Some(inner) if !inner.is_empty() => session
            .files_stat(&inner)
            .await
            .map(|e| if e.folder { 0 } else { e.size })
            .unwrap_or(0),
        _ => 0,
    }
}

/// Whether a path exists — as a file, or as a folder.
pub async fn file_exists(session: &HubSpotSession, faro_path: &str) -> bool {
    let norm = normalize(faro_path);
    if let Some((published, inner)) = hubdb_target(&norm) {
        return inner.is_empty()
            || session
                .hubdb_stat(&inner)
                .await
                .is_some_and(|t| t.published || !published);
    }
    if let Some((published, inner)) = pages_target(&norm) {
        if inner.is_empty() || page_collection(&inner).is_some() {
            return true;
        }
        let Ok((collection, id)) = page_ref(&inner) else {
            return false;
        };
        return session
            .pages_list(collection)
            .await
            .is_ok_and(|pages| pages.iter().any(|p| p.id == id && (p.published || !published)));
    }
    if let Some(inner) = files_inner(&norm) {
        return inner.is_empty() || session.files_stat(&inner).await.is_some();
    }
    match split_path(faro_path) {
        Ok((_, path)) if path.is_empty() => true, // a known environment
        Ok((env, path)) => session.stat(env, &path).await.is_some(),
        Err(_) => false,
    }
}

/// Every file path under a folder, recursively fetching subfolder metadata
/// (the session's throttle keeps this inside the rate limit).
async fn collect_files(session: &HubSpotSession, env: &str, root: &str) -> Result<Vec<String>> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_string()];
    while let Some(dir) = stack.pop() {
        for child in session.design_list(env, &dir).await? {
            let path = format!("{dir}/{}", child.name);
            if child.folder {
                stack.push(path);
            } else {
                out.push(path);
            }
        }
    }
    Ok(out)
}

#[async_trait]
impl RemoteFs for HubSpotFs {
    async fn list_dir(&self, path: &str) -> Result<Vec<DirEntry>> {
        let norm = normalize(path);
        if norm == "/" {
            // The portal root: one virtual directory per surface the app's
            // scopes unlock (detected at connect).
            let s = self.session.surfaces;
            let mut dirs = Vec::new();
            if s.design {
                dirs.push(DRAFT_DIR);
                dirs.push(PUBLISHED_DIR);
            }
            if s.files {
                dirs.push(FILES_DIR);
            }
            if s.hubdb {
                dirs.push(HUBDB_DIR);
                dirs.push(HUBDB_PUBLISHED_DIR);
            }
            if s.pages {
                dirs.push(PAGES_DRAFT_DIR);
                dirs.push(PAGES_PUBLISHED_DIR);
            }
            return Ok(dirs
                .into_iter()
                .map(|d| DirEntry {
                    link_dir: false,
                    name: d.to_string(),
                    path: format!("/{d}"),
                    kind: FileKind::Directory,
                    size: 0,
                    modified: None,
                    mode: None,
                    etag: None,
                })
                .collect());
        }
        if let Some((published, inner)) = hubdb_target(&norm) {
            if !self.session.surfaces.hubdb {
                return Err(missing_scope("the HubDB roots", "hubdb"));
            }
            if !inner.is_empty() {
                // Flat root: anything deeper is a .csv file, not a directory.
                return Err(anyhow!("{path} is a file, not a directory"));
            }
            let mut tables = self.session.hubdb_list().await?;
            tables.retain(|t| t.published || !published);
            return Ok(hubdb_entries(norm.trim_end_matches('/'), &tables));
        }
        if let Some((published, inner)) = pages_target(&norm) {
            if !self.session.surfaces.pages {
                return Err(missing_scope("the pages roots", "content"));
            }
            let base = norm.trim_end_matches('/');
            if inner.is_empty() {
                return Ok(PAGE_KINDS
                    .iter()
                    .map(|(kind, _)| DirEntry {
                        link_dir: false,
                        name: kind.to_string(),
                        path: format!("{base}/{kind}"),
                        kind: FileKind::Directory,
                        size: 0,
                        modified: None,
                        mode: None,
                        etag: None,
                    })
                    .collect());
            }
            let Some(collection) = page_collection(&inner) else {
                return Err(anyhow!("{path} is not a pages folder"));
            };
            let mut pages = self.session.pages_list(collection).await?;
            pages.retain(|p| p.published || !published);
            return Ok(page_entries(base, &pages));
        }
        if let Some(inner) = files_inner(&norm) {
            if !self.session.surfaces.files {
                return Err(missing_scope("/files/", "files"));
            }
            let entries = self.session.files_list(&inner).await?;
            return Ok(file_entries(norm.trim_end_matches('/'), &entries));
        }
        let (env, inner) = split_path(&norm)?;
        if !self.session.surfaces.design {
            return Err(missing_scope("the design roots", "content"));
        }
        let nodes = self.session.design_list(env, &inner).await?;
        Ok(children(norm.trim_end_matches('/'), &nodes))
    }

    async fn rename(&self, from: &str, to: &str) -> Result<()> {
        let (from_norm, to_norm) = (normalize(from), normalize(to));
        if hubdb_target(&from_norm).is_some() || hubdb_target(&to_norm).is_some() {
            return Err(hubdb_structure("rename"));
        }
        if pages_target(&from_norm).is_some() || pages_target(&to_norm).is_some() {
            return Err(pages_structure("rename"));
        }
        let from_files = files_inner(&normalize(from));
        let to_files = files_inner(&normalize(to));
        match (from_files, to_files) {
            (Some(from_inner), Some(to_inner)) => {
                return self.files_rename(&from_inner, &to_inner).await;
            }
            (None, None) => {}
            _ => {
                return Err(anyhow!(
                    "HubSpot files can't move between the File Manager and the design roots"
                ))
            }
        }
        let (env, from_path) = split_path(from)?;
        let (to_env, to_path) = split_path(to)?;
        if env != to_env {
            return Err(anyhow!(
                "HubSpot files can't move across draft/published — copy + delete instead"
            ));
        }
        if from_path.is_empty() || to_path.is_empty() {
            return Err(anyhow!("design environments can't be renamed from Faro"));
        }
        let node = self.session.metadata(env, &from_path).await?;
        if !node.folder {
            // No atomic rename in the Source Code API: PUT the new path,
            // DELETE the old one (best-effort — a crash between the two
            // leaves a copy).
            let data = self.session.content_get(env, &from_path).await?;
            self.session.content_put(env, &to_path, &data).await?;
            self.session
                .content_delete(env, &from_path)
                .await
                .with_context(|| {
                    format!("rename {from}: new path written, old path delete failed")
                })?;
            return Ok(());
        }
        // Directory rename: every file under the folder, recursively. All of
        // them are copied before any is deleted, so a refused file leaves the
        // original folder whole.
        let files = collect_files(&self.session, env, &from_path).await?;
        for f in &files {
            let data = self.session.content_get(env, f).await?;
            let new_path = format!("{to_path}/{}", &f[from_path.len() + 1..]);
            self.session.content_put(env, &new_path, &data).await?;
        }
        for f in &files {
            self.session.content_delete(env, f).await?;
        }
        Ok(())
    }

    async fn delete(&self, path: &str, recursive: bool) -> Result<()> {
        if hubdb_target(&normalize(path)).is_some() {
            return Err(hubdb_structure("delete"));
        }
        if pages_target(&normalize(path)).is_some() {
            return Err(pages_structure("delete"));
        }
        if let Some(inner) = files_inner(&normalize(path)) {
            return self.files_delete(&inner, recursive).await;
        }
        let (env, inner) = split_path(path)?;
        if inner.is_empty() {
            return Err(anyhow!("design environments can't be deleted from Faro"));
        }
        let node = self.session.metadata(env, &inner).await?;
        if !node.folder {
            return self.session.content_delete(env, &inner).await;
        }
        if !recursive {
            return Err(anyhow!("{path} is a directory — delete it recursively"));
        }
        // Walk the metadata tree, deleting every file (the session's throttle
        // keeps this inside the rate limit).
        for f in collect_files(&self.session, env, &inner).await? {
            self.session.content_delete(env, &f).await?;
        }
        Ok(())
    }

    async fn create_dir(&self, path: &str) -> Result<()> {
        if hubdb_target(&normalize(path)).is_some() {
            return Err(hubdb_structure("create dir"));
        }
        if pages_target(&normalize(path)).is_some() {
            return Err(pages_structure("create dir"));
        }
        if let Some(inner) = files_inner(&normalize(path)) {
            // Real folders — no `.faro-keep` placeholder needed under /files/.
            return self.session.files_create_folder(&inner).await;
        }
        let (env, inner) = split_path(path)?;
        if inner.is_empty() {
            return Err(anyhow!(
                "design environments are created by HubSpot, not here"
            ));
        }
        // Materialize the folder with a hidden placeholder file.
        self.session
            .content_put(env, &format!("{inner}/{KEEP_NAME}"), KEEP_CONTENT)
            .await
    }

    async fn chmod(&self, _path: &str, _mode: u32) -> Result<()> {
        Err(anyhow!("not supported"))
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            can_chmod: false,
            can_symlink: false,
            can_rename: true,
            has_directories: true,
            has_shell: false,
            has_commands: false,
            read_only: false,
            // Design files carry a content hash but no size, and files inside
            // a module no time either. The other roots have no token and fall
            // back to size + time.
            change_signal: ChangeSignal::Etag,
        }
    }
}

/// Direct children of a folder as DirEntries. The [`KEEP_NAME`] placeholder
/// is hidden from listings.
fn children(base: &str, nodes: &[NodeMeta]) -> Vec<DirEntry> {
    nodes
        .iter()
        .filter(|n| n.folder || n.name != KEEP_NAME)
        .map(|n| DirEntry {
            link_dir: false,
            name: n.name.clone(),
            path: format!("{base}/{}", n.name),
            kind: if n.folder {
                FileKind::Directory
            } else {
                FileKind::File
            },
            size: 0,
            modified: n.updated_at,
            mode: None,
            etag: n.hash.clone().filter(|_| !n.folder),
        })
        .collect()
}

/// A Files API listing as DirEntries (`/files/` root contents — real
/// folders, no placeholder filtering).
fn file_entries(base: &str, entries: &[FileEntry]) -> Vec<DirEntry> {
    entries
        .iter()
        .map(|e| DirEntry {
            link_dir: false,
            name: e.name.clone(),
            path: format!("{base}/{}", e.name),
            kind: if e.folder {
                FileKind::Directory
            } else {
                FileKind::File
            },
            size: if e.folder { 0 } else { e.size },
            modified: e.updated_at,
            mode: None,
            etag: None,
        })
        .collect()
}

/// The HubDB table listing as DirEntries: one virtual `{name}.csv` file per
/// table (the table `name`, not the label — already lowercase/underscore
/// safe). Size is 0 because the CSV byte size is unknowable without fetching
/// every row (the honest answer — a row count would masquerade as bytes);
/// `modified` carries the table's `updatedAt` for the `MtimeSize` signal.
fn hubdb_entries(base: &str, tables: &[HubDbTable]) -> Vec<DirEntry> {
    tables
        .iter()
        .map(|t| DirEntry {
            link_dir: false,
            name: format!("{}.csv", t.name),
            path: format!("{base}/{}.csv", t.name),
            kind: FileKind::File,
            size: 0,
            modified: t.updated_at,
            mode: None,
            etag: None,
        })
        .collect()
}

/// A page listing as DirEntries: one virtual `{slug}.{id}.json` per page.
/// Size is 0 (unknown until the page is fetched); `modified` carries the
/// page's `updatedAt` for the `MtimeSize` signal.
fn page_entries(base: &str, pages: &[PageEntry]) -> Vec<DirEntry> {
    pages
        .iter()
        .map(|p| {
            let name = page_file_name(p);
            DirEntry {
                link_dir: false,
                path: format!("{base}/{name}"),
                name,
                kind: FileKind::File,
                size: 0,
                modified: p.updated_at,
                mode: None,
                etag: None,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::hubspot::{
        file_entry_from_json, files_name_stem, node_from_json, parse_timestamp, upload_allowed,
    };

    #[test]
    fn path_mapping() {
        assert_eq!(
            split_path("/design (draft)").expect("env root"),
            ("draft", String::new())
        );
        assert_eq!(
            split_path("/design (draft)/themes/x/main.css").expect("file"),
            ("draft", "themes/x/main.css".to_string())
        );
        assert_eq!(
            split_path("/design (published)/templates/").expect("trailing slash"),
            ("published", "templates".to_string())
        );
        assert!(split_path("/").is_err());
        assert!(split_path("/files/library").is_err()); // design-only split
    }

    #[test]
    fn files_root_split() {
        assert_eq!(files_inner("/files"), Some(String::new()));
        assert_eq!(
            files_inner("/files/library/logo.png"),
            Some("library/logo.png".to_string())
        );
        assert_eq!(files_inner("/files/"), Some(String::new()));
        assert_eq!(files_inner("/design (draft)/x"), None);
        assert_eq!(files_inner("/files2/x"), None); // prefix boundary
        assert_eq!(files_inner("/"), None);
    }

    #[test]
    fn hubdb_root_split() {
        assert_eq!(hubdb_inner("/hubdb"), Some(String::new()));
        assert_eq!(
            hubdb_inner("/hubdb/pricing.csv"),
            Some("pricing.csv".to_string())
        );
        assert_eq!(
            hubdb_inner("/hubdb/sub/pricing.csv"),
            Some("sub/pricing.csv".to_string()) // rejected downstream: flat root
        );
        assert_eq!(hubdb_inner("/hubdb/"), Some(String::new()));
        assert_eq!(hubdb_inner("/design (draft)/x"), None);
        assert_eq!(hubdb_inner("/hubdb2/x"), None); // prefix boundary
        assert_eq!(hubdb_inner("/"), None);
    }

    #[test]
    fn published_and_pages_roots_split() {
        assert_eq!(hubdb_target("/hubdb/pricing.csv"), Some((false, "pricing.csv".into())));
        assert_eq!(
            hubdb_target("/hubdb (published)/pricing.csv"),
            Some((true, "pricing.csv".into()))
        );
        assert_eq!(hubdb_target("/hubdb (published)"), Some((true, String::new())));
        assert_eq!(hubdb_target("/hubdb (published)2/x"), None);
        assert_eq!(pages_target("/pages (draft)"), Some((false, String::new())));
        assert_eq!(
            pages_target("/pages (published)/site/home.5001.json"),
            Some((true, "site/home.5001.json".into()))
        );
        assert_eq!(pages_target("/hubdb/x.csv"), None);

        assert_eq!(page_ref("site/pricing.123.json").expect("site"), ("site-pages", "123"));
        assert_eq!(page_ref("landing/77.json").expect("bare id"), ("landing-pages", "77"));
        assert!(page_ref("site").is_err()); // a folder
        assert!(page_ref("blog/x.1.json").is_err()); // unknown kind
        let err = page_ref("site/new-page.json").unwrap_err().to_string();
        assert!(err.contains("created in HubSpot"), "{err}");
    }

    #[test]
    fn page_names_round_trip_the_id() {
        use crate::session::hubspot::{page_entry_from_json, page_patch};
        let page = |slug: &str| {
            page_entry_from_json(&serde_json::json!({
                "id": 5002, "slug": slug, "currentState": "PUBLISHED",
                "updatedAt": "2024-07-15T09:30:00Z"
            }))
            .expect("page")
        };
        assert_eq!(page_file_name(&page("products/widget")), "products--widget.5002.json");
        assert_eq!(page_file_name(&page("")), "home.5002.json");
        assert_eq!(page_file_name(&page("a:b?c")), "a_b_c.5002.json");
        assert!(page("x").published);
        assert_eq!(page_id_from_name("products--widget.5002.json"), Some("5002"));
        assert_eq!(page_id_from_name("v1.2.5002.json"), Some("5002"));
        assert_eq!(page_id_from_name("5002.json"), Some("5002"));
        assert_eq!(page_id_from_name("widget.json"), None);
        assert_eq!(page_id_from_name("widget.5002.txt"), None);
        let draft = page_entry_from_json(&serde_json::json!({"id": "1", "state": "DRAFT"}))
            .expect("draft");
        assert!(!draft.published);

        // Only changed top-level properties are sent, whole; HubSpot-owned
        // ones never are; properties absent from the file are left alone.
        let current = serde_json::json!({
            "id": "1", "name": "Old", "slug": "s", "url": "https://x/s",
            "layoutSections": {"dnd_area": {"rows": [{"0": {"name": "m1"}}]}}
        });
        let edited = serde_json::json!({
            "id": "999", "name": "New", "url": "https://other",
            "layoutSections": {"dnd_area": {"rows": [{"0": {"name": "m1"}}, {"0": {"name": "m2"}}]}}
        });
        let patch = page_patch(&current, &edited).expect("patch");
        assert_eq!(patch.keys().collect::<Vec<_>>(), vec!["layoutSections", "name"]);
        assert_eq!(patch["layoutSections"], edited["layoutSections"]);
        assert!(page_patch(&current, &current).expect("same").is_empty());
        assert!(page_patch(&current, &serde_json::json!([1])).is_err());
    }

    #[test]
    fn hubdb_csv_write_plan() {
        use crate::session::hubspot::{
            hubdb_plan_write, hubdb_row_from_json, hubdb_table_from_json, parse_csv,
        };
        let records = parse_csv("\u{feff}id,a\r\n1,\"x, \"\"y\"\"\nz\"\n\n2,\n").expect("csv");
        assert_eq!(
            records,
            vec![
                vec!["id".to_string(), "a".to_string()],
                vec!["1".to_string(), "x, \"y\"\nz".to_string()],
                vec!["2".to_string(), String::new()],
            ]
        );
        assert!(parse_csv("id\n\"open").is_err());

        let table = hubdb_table_from_json(&serde_json::json!({
            "id": "7", "name": "t", "published": true,
            "columns": [
                {"name": "plan", "type": "TEXT"},
                {"name": "price", "type": "NUMBER"},
                {"name": "tags", "type": "MULTISELECT"}
            ]
        }))
        .expect("table");
        assert!(table.published);
        let rows: Vec<_> = [
            serde_json::json!({"id": "1", "values": {"plan": "A", "price": 1}}),
            serde_json::json!({"id": "2", "values": {"plan": "007", "price": 2.5,
                "tags": [{"name": "x", "type": "option"}]}}),
            serde_json::json!({"id": "3", "values": {"plan": "C"}}),
        ]
        .iter()
        .filter_map(hubdb_row_from_json)
        .collect();

        // Row 1: price changes (a number, not a string). Row 2: untouched —
        // its text "007" and JSON cell compare equal as rendered. Row 3 is
        // gone from the file. The id-less row is new; its empty cell is
        // not sent. `tags` is absent from the header, so it is left alone.
        let csv = b"id,plan,price\r\n1,A,10\r\n2,007,2.5\r\n,D,\r\n";
        let plan = hubdb_plan_write(&table, &rows, csv).expect("plan");
        assert_eq!(plan.updates.len(), 1);
        assert_eq!(plan.updates[0].0, "1");
        assert_eq!(serde_json::Value::Object(plan.updates[0].1.clone()), serde_json::json!({"price": 10}));
        assert_eq!(plan.creates.len(), 1);
        assert_eq!(serde_json::Value::Object(plan.creates[0].clone()), serde_json::json!({"plan": "D"}));
        assert_eq!(plan.deletes, vec!["3"]);

        // Clearing a cell sends null; text columns stay text; structured
        // cells parse as JSON.
        let csv = b"id,plan,price,tags\n1,42,,\"[{\"\"name\"\":\"\"y\"\"}]\"\n2,007,2.5,\"[{\"\"name\"\":\"\"x\"\",\"\"type\"\":\"\"option\"\"}]\"\n3,C,,\n";
        let plan = hubdb_plan_write(&table, &rows, csv).expect("plan");
        assert_eq!(plan.updates.len(), 1);
        assert_eq!(
            serde_json::Value::Object(plan.updates[0].1.clone()),
            serde_json::json!({"plan": "42", "price": null, "tags": [{"name": "y"}]})
        );
        assert!(plan.creates.is_empty() && plan.deletes.is_empty());

        // Whole-file validation: nothing is planned from a bad file.
        for (csv, needle) in [
            (&b"plan,price\nA,1\n"[..], "must be `id`"),
            (&b"id,nope\n1,x\n"[..], "isn't in the table"),
            (&b"id,plan,plan\n1,x,y\n"[..], "twice"),
            (&b"id,plan\n99,x\n"[..], "id 99 isn't in the table"),
            (&b"id,plan\n1,x\n1,y\n"[..], "appears twice"),
            (&b"id,plan\n1,x,extra\n"[..], "cells"),
            (&b"id,plan,price\n"[..], "refusing"),
            (&b""[..], "empty"),
        ] {
            let err = hubdb_plan_write(&table, &rows, csv).unwrap_err().to_string();
            assert!(err.contains(needle), "{needle}: {err}");
        }
        // A header-only file is fine for a table that is already empty.
        assert_eq!(hubdb_plan_write(&table, &[], b"id,plan\n").expect("empty"), Default::default());
    }

    #[test]
    fn hubdb_csv_serialization() {
        use crate::session::hubspot::{hubdb_to_csv, HubDbRow};
        let columns: Vec<String> = ["plan", "price", "notes"].iter().map(|s| s.to_string()).collect();
        let row = |id: &str, values: serde_json::Map<String, serde_json::Value>| HubDbRow {
            id: id.to_string(),
            values,
        };

        // Quoting: commas, double quotes and embedded newlines; nulls empty.
        let mut values = serde_json::Map::new();
        values.insert("plan".into(), serde_json::Value::from("Pro, \"annual\"\nplan"));
        values.insert("price".into(), serde_json::json!(49.5));
        values.insert("notes".into(), serde_json::Value::Null);
        // A row with missing keys renders empty cells.
        let rows = vec![row("102", values), row("103", serde_json::Map::new())];
        let csv = String::from_utf8(hubdb_to_csv(&columns, &rows)).expect("utf-8");
        assert_eq!(
            csv,
            "id,plan,price,notes\r\n102,\"Pro, \"\"annual\"\"\nplan\",49.5,\r\n103,,,\r\n"
        );

        // Unicode passes through unquoted; booleans render plain.
        let mut values = serde_json::Map::new();
        values.insert("plan".into(), serde_json::Value::from("café ☕"));
        values.insert("price".into(), serde_json::json!(true));
        let csv = String::from_utf8(hubdb_to_csv(&columns, &[row("9", values)])).expect("utf-8");
        assert_eq!(csv, "id,plan,price,notes\r\n9,café ☕,true,\r\n");

        // Structured values (multi-select arrays) render as compact JSON,
        // quoted because of the commas/quotes inside.
        let mut values = serde_json::Map::new();
        values.insert("notes".into(), serde_json::json!(["a", "b"]));
        let csv = String::from_utf8(hubdb_to_csv(&columns, &[row("7", values)])).expect("utf-8");
        assert_eq!(csv, "id,plan,price,notes\r\n7,,,\"[\"\"a\"\",\"\"b\"\"]\"\r\n");

        // An empty table is header-only.
        let csv = String::from_utf8(hubdb_to_csv(&columns, &[])).expect("utf-8");
        assert_eq!(csv, "id,plan,price,notes\r\n");
    }

    #[test]
    fn hubdb_table_json_to_dir_entry() {
        use crate::session::hubspot::{hubdb_row_from_json, hubdb_table_from_json};
        let table = hubdb_table_from_json(&serde_json::json!({
            "id": 7001,
            "name": "pricing",
            "label": "Pricing",
            "updatedAt": "2024-07-15T09:30:00Z",
            "columns": [{"name": "plan", "type": "TEXT"}, {"name": "price", "type": "NUMBER"}]
        }))
        .expect("table");
        assert_eq!(table.id, "7001");
        assert_eq!(table.name, "pricing");
        assert_eq!(table.columns, vec!["plan", "price"]);
        assert_eq!(table.updated_at, Some(1_721_035_800));

        // Summaries carry no columns; malformed entries are skipped.
        let summary = hubdb_table_from_json(&serde_json::json!({
            "id": "7002", "name": "team", "updatedAt": 1721035800000i64
        }))
        .expect("summary");
        assert!(summary.columns.is_empty());
        assert_eq!(summary.updated_at, Some(1_721_035_800));
        assert!(hubdb_table_from_json(&serde_json::json!({"id": 1})).is_none());

        // Rows tolerate numeric ids and missing values maps.
        let row = hubdb_row_from_json(&serde_json::json!({"id": 101, "values": {"plan": "Pro"}}))
            .expect("row");
        assert_eq!(row.id, "101");
        assert_eq!(row.values.len(), 1);
        assert!(hubdb_row_from_json(&serde_json::json!({"values": {}})).is_none());

        let entries = hubdb_entries("/hubdb", &[table, summary]);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "pricing.csv");
        assert_eq!(entries[0].path, "/hubdb/pricing.csv");
        assert_eq!(entries[0].kind, FileKind::File);
        assert_eq!(entries[0].size, 0); // unknown until rows are fetched
        assert_eq!(entries[0].modified, Some(1_721_035_800));
        assert_eq!(entries[1].name, "team.csv");
    }

    #[test]
    fn files_api_json_to_entry() {
        // A folder result (v3 shape: ISO-8601 timestamps, string id).
        let folder = file_entry_from_json(
            &serde_json::json!({
                "id": "100",
                "name": "library",
                "path": "/library",
                "createdAt": "2024-07-15T09:30:00Z",
                "updatedAt": "2024-07-15T09:30:00Z"
            }),
            true,
        )
        .expect("folder");
        assert!(folder.folder);
        assert_eq!(folder.name, "library");
        assert_eq!(folder.updated_at, Some(1_721_035_800));

        // A file result: `name` excludes the extension — the display name
        // comes from `path`; numeric ids are tolerated.
        let file = file_entry_from_json(
            &serde_json::json!({
                "id": 200,
                "name": "logo",
                "path": "/library/logo.png",
                "size": 24574,
                "access": "PRIVATE",
                "defaultHostingUrl": "https://cdn.example/library/logo.png",
                "updatedAt": "2024-07-15T09:30:00Z"
            }),
            false,
        )
        .expect("file");
        assert!(!file.folder);
        assert_eq!(file.id, "200");
        assert_eq!(file.name, "logo.png");
        assert_eq!(file.size, 24574);
        assert_eq!(file.access, "PRIVATE");
        assert_eq!(
            file.url.as_deref(),
            Some("https://cdn.example/library/logo.png")
        );

        // Malformed entries are skipped, not fatal.
        assert!(file_entry_from_json(&serde_json::json!({"name": "x"}), false).is_none());

        let root = file_entries("/files", std::slice::from_ref(&folder));
        assert_eq!(root.len(), 1);
        assert_eq!(root[0].kind, FileKind::Directory);
        assert_eq!(root[0].path, "/files/library");
        let library = file_entries("/files/library", std::slice::from_ref(&file));
        assert_eq!(library[0].kind, FileKind::File);
        assert_eq!(library[0].size, 24574);
        assert_eq!(library[0].path, "/files/library/logo.png");
    }

    #[test]
    fn rename_sends_name_stem() {
        assert_eq!(files_name_stem("logo.png"), "logo");
        assert_eq!(files_name_stem("archive.tar.gz"), "archive.tar");
        assert_eq!(files_name_stem("Makefile"), "Makefile");
        assert_eq!(files_name_stem(".gitkeep"), ".gitkeep");
    }

    #[test]
    fn upload_extension_whitelist() {
        assert!(upload_allowed("themes/x/main.css"));
        assert!(upload_allowed("themes/x/module.module/module.html"));
        assert!(upload_allowed("assets/font.WOFF2")); // case-insensitive
        assert!(upload_allowed(&format!("dir/{KEEP_NAME}")));
        assert!(!upload_allowed("evil.exe"));
        assert!(!upload_allowed("archive.tar.gz"));
        assert!(!upload_allowed("Makefile"));
    }

    #[test]
    fn metadata_json_to_dir_entry() {
        let v = serde_json::json!({
            "name": "themes",
            "folder": true,
            "createdAt": 1721035800000i64,
            "updatedAt": 1721035800000i64,
            "children": ["example", "main.css"]
        });
        let node = node_from_json(&v).expect("parse");
        assert!(node.folder);
        assert_eq!(node.name, "themes");
        assert_eq!(node.children, ["example", "main.css"]);
        // A shape Faro can't read is an error, never an empty folder.
        assert!(node_from_json(&serde_json::json!({
            "name": "themes", "folder": true, "children": [{"name": "main.css"}]
        }))
        .is_none());

        let file = |name: &str, ms: i64| {
            node_from_json(&serde_json::json!({
                "name": name, "folder": false, "children": null, "updatedAt": ms, "hash": "abc"
            }))
            .expect("file")
        };
        // Files inside a module report no time.
        assert_eq!(file("module.html", 0).updated_at, None);

        let folder = NodeMeta { name: "example".into(), children: Vec::new(), ..node };
        let entries = children("/design (draft)", &[folder, file("main.css", 1_721_035_800_000)]);
        assert_eq!(entries.len(), 2);
        let dir = entries.iter().find(|e| e.name == "example").expect("dir");
        assert_eq!(dir.kind, FileKind::Directory);
        assert_eq!(dir.path, "/design (draft)/example");
        let css = entries.iter().find(|e| e.name == "main.css").expect("css");
        assert_eq!(css.kind, FileKind::File);
        assert_eq!(css.etag.as_deref(), Some("abc"));
        assert_eq!(css.path, "/design (draft)/main.css");
        // Epoch-millis timestamps land in seconds.
        assert_eq!(css.modified, Some(1_721_035_800));
        assert_eq!(
            parse_timestamp(&serde_json::json!(1_721_035_800_000i64)),
            Some(1_721_035_800)
        );
        assert_eq!(
            parse_timestamp(&serde_json::json!("2024-07-15T09:30:00Z")),
            Some(1_721_035_800)
        );
    }

    #[test]
    fn keep_placeholder_filtered() {
        let nodes = [KEEP_NAME, "real.css"].map(|name| {
            node_from_json(&serde_json::json!({ "name": name, "folder": false })).expect("parse")
        });
        let entries = children("/design (draft)/newdir", &nodes);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "real.css");
    }

    /// End-to-end against the HubSpot mock (`tests/hubspot_mock.py`). Skipped
    /// unless FARO_HUBSPOT_MOCK_URL is set; run with
    /// `cargo test -p faro -- --ignored hubspot_roundtrip` after starting it.
    /// Exercises connect (token probe + portal label), both design
    /// environments, the metadata walk, upload through the 429 retry hook,
    /// read-back, rename (GET+PUT+DELETE), placeholder mkdir, recursive
    /// delete, and the extension whitelist — plus the `/files/` root: paged
    /// listing, mkdir, upload (no whitelist), public CDN read, private
    /// signed-url read, file PATCH rename, async folder rename, and
    /// recursive delete — plus the HubDB roots: paged table listing, CSV
    /// reads (header order, escaping, nulls, empty tables), sparse CSV
    /// write-back to the draft, publish through the published root, and the
    /// refusals — plus the pages roots: listing, JSON read, a sparse draft
    /// write that adds a module, and push-live through the published root.
    #[tokio::test]
    #[ignore = "requires the HubSpot mock (FARO_HUBSPOT_MOCK_URL)"]
    async fn live_hubspot_roundtrip() {
        use crate::profiles::{AuthMethod, ConnectionProfile};
        use crate::session::hubspot::{credential_key, hubspot_connect};

        let Ok(mock) = std::env::var("FARO_HUBSPOT_MOCK_URL") else {
            eprintln!("skip: FARO_HUBSPOT_MOCK_URL unset");
            return;
        };
        std::env::set_var("FARO_HUBSPOT_API_BASE", &mock);
        // Restore the mock's HubDB + pages state so the run can repeat.
        reqwest::Client::new()
            .post(format!("{mock}/__reset"))
            .send()
            .await
            .expect("reset mock");

        let profile = ConnectionProfile {
            icon: None,
            id: "hubspot-mock-test".into(),
            name: "portal".into(),
            protocol: "hubspot".into(),
            host: String::new(),
            port: 443,
            username: String::new(),
            auth: AuthMethod::Password {
                password: String::new(),
            },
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

        let pid = profile.id.clone();
        crate::credentials::set_secret(&credential_key(&pid), "pat-test").expect("seed secret");
        let session = Arc::new(hubspot_connect(&profile).await.expect("connect"));
        assert_eq!(
            session.account_label().await.expect("label"),
            "HubSpot portal 987654321"
        );

        let fs = HubSpotFs::new(session.clone());
        let roots = fs.list_dir("/").await.expect("roots");
        assert_eq!(
            roots.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            vec![
                DRAFT_DIR,
                PUBLISHED_DIR,
                FILES_DIR,
                HUBDB_DIR,
                HUBDB_PUBLISHED_DIR,
                PAGES_DRAFT_DIR,
                PAGES_PUBLISHED_DIR
            ]
        );

        // Walk the draft tree.
        let env_root = fs.list_dir("/design (draft)").await.expect("draft root");
        assert!(env_root
            .iter()
            .any(|e| e.name == "themes" && e.kind == FileKind::Directory));
        let theme = fs
            .list_dir("/design (draft)/themes/example")
            .await
            .expect("theme");
        assert!(theme
            .iter()
            .any(|e| e.name == "main.css" && e.kind == FileKind::File));

        // Children arrive as bare names: what each one is comes from the name
        // or its own metadata, along with the content hash and time.
        let kind = |entries: &[DirEntry], name: &str| {
            entries.iter().find(|e| e.name == name).unwrap_or_else(|| panic!("{name}")).kind
        };
        assert_eq!(kind(&theme, "hero.module"), FileKind::Directory);
        assert_eq!(kind(&theme, "v1.2"), FileKind::Directory);
        let css = theme.iter().find(|e| e.name == "main.css").expect("main.css");
        assert!(css.etag.is_some() && css.modified == Some(1_721_035_800));
        let module = fs
            .list_dir("/design (draft)/themes/example/hero.module")
            .await
            .expect("module");
        assert_eq!(module.len(), 1);
        assert!(module[0].kind == FileKind::File && module[0].modified.is_none());
        // Listed but gone: still shown, so a mirror sync can't read it as deleted.
        let stale = fs.list_dir("/design (draft)/stale").await.expect("stale");
        assert_eq!(kind(&stale, "gone.css"), FileKind::File);
        // The published root only has what was published.
        let live = fs.list_dir("/design (published)").await.expect("published root");
        assert_eq!(live.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["themes"]);

        // A folder rename moves every file under it.
        let (old, new) = ("/design (draft)/move me", "/design (draft)/moved");
        write_file(&session, &format!("{old}/a.css"), b"a").await.expect("a");
        write_file(&session, &format!("{old}/sub/b.js"), b"b").await.expect("b");
        fs.rename(old, new).await.expect("rename folder");
        assert_eq!(read_file(&session, &format!("{new}/sub/b.js")).await.expect("b"), b"b");
        assert!(!file_exists(&session, &format!("{old}/a.css")).await);
        fs.delete(new, true).await.expect("delete folder");
        assert!(!file_exists(&session, &format!("{new}/a.css")).await);

        // Upload through the 429-injection hook (first PUT 429s, retry wins).
        let js = "/design (draft)/themes/example/assets/rl429.js";
        write_file(&session, js, b"console.log(1);")
            .await
            .expect("put");
        let data = read_file(&session, js).await.expect("get");
        assert_eq!(data, b"console.log(1);");
        // HubSpot reports no size for design files.
        assert_eq!(file_size(&session, js).await, 0);

        // The extension whitelist rejects client-side before any PUT.
        assert!(write_file(&session, "/design (draft)/evil.exe", b"x")
            .await
            .is_err());

        // Rename = GET + PUT new path + DELETE old path.
        let moved = "/design (draft)/themes/example/assets/moved.js";
        fs.rename(js, moved).await.expect("rename");
        assert!(file_exists(&session, moved).await);
        assert!(!file_exists(&session, js).await);

        fs.delete(moved, false).await.expect("delete");
        assert!(!file_exists(&session, moved).await);

        // mkdir materializes a hidden placeholder; recursive delete walks it.
        fs.create_dir("/design (draft)/themes/example/faro-dir")
            .await
            .expect("mkdir");
        let theme2 = fs
            .list_dir("/design (draft)/themes/example")
            .await
            .expect("relist");
        assert!(theme2.iter().any(|e| e.name == "faro-dir"));
        let empty = fs
            .list_dir("/design (draft)/themes/example/faro-dir")
            .await
            .expect("list placeholder dir");
        assert!(empty.is_empty(), "placeholder hidden from listing");
        fs.delete("/design (draft)/themes/example/faro-dir", true)
            .await
            .expect("rmdir");
        assert!(!file_exists(&session, "/design (draft)/themes/example/faro-dir").await);

        // ---- /files/ root (Files API v3) ----

        // Paged listing (the mock pages at 2 entries, forcing cursor loops):
        // root folders + files, then a nested folder.
        let files_root = fs.list_dir("/files").await.expect("files root");
        assert!(files_root
            .iter()
            .any(|e| e.name == "library" && e.kind == FileKind::Directory));
        assert!(files_root
            .iter()
            .any(|e| e.name == "root-note.txt" && e.kind == FileKind::File));
        let library = fs.list_dir("/files/library").await.expect("library");
        assert!(library
            .iter()
            .any(|e| e.name == "logo.png" && e.kind == FileKind::File));
        assert!(library
            .iter()
            .any(|e| e.name == "docs" && e.kind == FileKind::Directory));

        // Public file reads straight off its CDN URL; the PRIVATE one goes
        // through the signed-url flow.
        let logo = read_file(&session, "/files/library/logo.png")
            .await
            .expect("public read");
        assert_eq!(logo, b"png-bytes");
        let secret = read_file(&session, "/files/library/docs/secret.pdf")
            .await
            .expect("signed-url read");
        assert_eq!(secret, b"pdf-bytes");

        // mkdir is a real folder (no placeholder) — listed back immediately.
        fs.create_dir("/files/faro-qa").await.expect("mkdir");
        let files_root2 = fs.list_dir("/files").await.expect("relist root");
        assert!(files_root2
            .iter()
            .any(|e| e.name == "faro-qa" && e.kind == FileKind::Directory));

        // Upload any file type (no Design Manager whitelist under /files/).
        let report = "/files/faro-qa/report.exe";
        write_file(&session, report, b"quarterly numbers")
            .await
            .expect("upload");
        assert_eq!(read_file(&session, report).await.expect("read back"),
            b"quarterly numbers");
        assert_eq!(file_size(&session, report).await, 17);
        assert!(file_exists(&session, report).await);

        // File rename = PATCH name (same folder only).
        let renamed = "/files/faro-qa/report-final.exe";
        fs.rename(report, renamed).await.expect("file rename");
        assert!(file_exists(&session, renamed).await);
        assert!(!file_exists(&session, report).await);
        assert!(fs.rename(renamed, "/files/library/x.exe").await.is_err());

        // Folder rename = PATCH folder + async task poll; the tree refresh
        // sees the moved file under the new folder name.
        fs.rename("/files/faro-qa", "/files/faro-qa2")
            .await
            .expect("folder rename");
        assert!(file_exists(&session, "/files/faro-qa2/report-final.exe").await);
        assert!(!file_exists(&session, "/files/faro-qa").await);

        // Recursive delete walks files, then folders bottom-up.
        fs.delete("/files/faro-qa2", true)
            .await
            .expect("recursive delete");
        assert!(!file_exists(&session, "/files/faro-qa2").await);

        // ---- /hubdb/ root (HubDB API v3, read-only virtual CSVs) ----

        // Paged table listing (the mock pages at 2 entries, forcing the
        // cursor loop across all 3 tables): one .csv file per table, size 0
        // (unknowable without fetching rows), modified from updatedAt.
        let hubdb_root = fs.list_dir("/hubdb").await.expect("hubdb root");
        assert_eq!(hubdb_root.len(), 3);
        let pricing = hubdb_root
            .iter()
            .find(|e| e.name == "pricing.csv")
            .expect("pricing.csv");
        assert_eq!(pricing.kind, FileKind::File);
        assert_eq!(pricing.path, "/hubdb/pricing.csv");
        assert_eq!(pricing.size, 0);
        assert_eq!(pricing.modified, Some(1_721_035_800));
        assert!(hubdb_root.iter().any(|e| e.name == "team.csv"));
        assert!(hubdb_root.iter().any(|e| e.name == "archive.csv"));
        assert!(fs.list_dir("/hubdb/pricing.csv").await.is_err()); // not a dir
        assert!(file_exists(&session, "/hubdb").await);
        assert!(file_exists(&session, "/hubdb/pricing.csv").await);
        assert!(!file_exists(&session, "/hubdb/nope.csv").await);

        // CSV read: `id` first, then columns in schema order; RFC-4180
        // quoting (comma, quotes, embedded newline), null + missing values
        // empty, unicode unquoted, `\r\n` line endings. Rows page at 2.
        let csv = read_file(&session, "/hubdb/pricing.csv")
            .await
            .expect("pricing csv");
        let text = String::from_utf8(csv).expect("utf-8");
        assert_eq!(
            text,
            "id,plan,price,notes\r\n\
             101,Starter,0,\r\n\
             102,\"Pro, annual\",49.5,\"said \"\"hi\"\"\nthen left\"\r\n\
             103,Café plan ☕,500,\r\n"
        );
        assert_eq!(file_size(&session, "/hubdb/pricing.csv").await, 0);

        // An empty table is header-only; unknown tables 404.
        let csv = read_file(&session, "/hubdb/archive.csv")
            .await
            .expect("empty table");
        assert_eq!(String::from_utf8(csv).expect("utf-8"), "id,archived\r\n");
        assert!(read_file(&session, "/hubdb/nope.csv").await.is_err());

        // The published root lists only published tables and reads what
        // is live (`pricing` is published one edit behind its draft).
        let live_root = fs.list_dir("/hubdb (published)").await.expect("published root");
        assert_eq!(live_root.len(), 2);
        assert!(!live_root.iter().any(|e| e.name == "archive.csv"));
        assert!(file_exists(&session, "/hubdb (published)/pricing.csv").await);
        assert!(!file_exists(&session, "/hubdb (published)/archive.csv").await);
        let live_before = "id,plan,price,notes\r\n101,Starter,0,\r\n";
        let read_text = |path: &'static str| {
            let session = session.clone();
            async move {
                String::from_utf8(read_file(&session, path).await.expect(path)).expect("utf-8")
            }
        };
        assert_eq!(read_text("/hubdb (published)/pricing.csv").await, live_before);

        // Write-back to the draft: 101's price changes, 102 is untouched,
        // 103 is gone from the file (deleted), the id-less row is added.
        let edited = "id,plan,price,notes\r\n\
             101,Starter,5,\r\n\
             102,\"Pro, annual\",49.5,\"said \"\"hi\"\"\nthen left\"\r\n\
             ,Team,99,new\r\n";
        write_file(&session, "/hubdb/pricing.csv", edited.as_bytes())
            .await
            .expect("hubdb write");
        let draft_after = "id,plan,price,notes\r\n\
             101,Starter,5,\r\n\
             102,\"Pro, annual\",49.5,\"said \"\"hi\"\"\nthen left\"\r\n\
             900,Team,99,new\r\n";
        assert_eq!(read_text("/hubdb/pricing.csv").await, draft_after);
        // Nothing went live.
        assert_eq!(read_text("/hubdb (published)/pricing.csv").await, live_before);

        // The requests were sparse: one changed cell, one new row, one purge.
        let calls = |key: &'static str| {
            let url = format!("{mock}/__calls");
            async move {
                let v: serde_json::Value = reqwest::get(url).await.expect("calls").json().await.expect("json");
                v[key].clone()
            }
        };
        assert_eq!(
            calls("hubdb").await,
            serde_json::json!([
                {"table": "pricing", "op": "update",
                 "inputs": [{"id": "101", "values": {"price": 5}}]},
                {"table": "pricing", "op": "create",
                 "inputs": [{"values": {"plan": "Team", "price": 99, "notes": "new"}}]},
                {"table": "pricing", "op": "purge", "inputs": ["103"]}
            ])
        );

        // Saving the same rows under the published root changes no rows and
        // publishes the draft.
        write_file(&session, "/hubdb (published)/pricing.csv", draft_after.as_bytes())
            .await
            .expect("hubdb publish");
        assert_eq!(read_text("/hubdb (published)/pricing.csv").await, draft_after);
        assert_eq!(calls("hubdb").await.as_array().expect("calls").len(), 3);
        // Publishing a never-published table makes it appear as published.
        write_file(&session, "/hubdb (published)/archive.csv", b"id,archived\r\n,true\r\n")
            .await
            .expect("first publish");
        assert_eq!(fs.list_dir("/hubdb (published)").await.expect("relist").len(), 3);
        assert_eq!(
            read_text("/hubdb (published)/archive.csv").await,
            "id,archived\r\n901,true\r\n"
        );

        // A bad file changes nothing; tables themselves are HubSpot's.
        for (path, body, needle) in [
            ("/hubdb/pricing.csv", "id,nope\n101,x\n", "isn't in the table"),
            ("/hubdb/pricing.csv", "id,plan\n555,x\n", "id 555"),
            ("/hubdb/pricing.csv", "id,plan\n", "refusing"),
            ("/hubdb/brand-new.csv", "id,plan\n,x\n", "created in HubSpot"),
        ] {
            let err = write_file(&session, path, body.as_bytes()).await.unwrap_err();
            assert!(format!("{err:#}").contains(needle), "{needle}: {err:#}");
        }
        assert_eq!(read_text("/hubdb/pricing.csv").await, draft_after);
        for err in [
            fs.rename("/hubdb/pricing.csv", "/hubdb/x.csv")
                .await
                .unwrap_err(),
            fs.delete("/hubdb (published)/pricing.csv", false).await.unwrap_err(),
            fs.create_dir("/hubdb/sub").await.unwrap_err(),
        ] {
            assert!(err.to_string().contains("in HubSpot"), "{err}");
        }

        // ---- pages roots (CMS Pages API v3, virtual JSON files) ----

        let kinds = fs.list_dir("/pages (draft)").await.expect("pages root");
        assert_eq!(
            kinds.iter().map(|e| (e.name.as_str(), e.kind)).collect::<Vec<_>>(),
            vec![("site", FileKind::Directory), ("landing", FileKind::Directory)]
        );
        // Paged at 2 by the mock; the homepage's empty slug becomes `home`.
        let site = fs.list_dir("/pages (draft)/site").await.expect("site pages");
        assert_eq!(
            site.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            vec!["home.5001.json", "products--widget.5002.json", "coming-soon.5003.json"]
        );
        assert_eq!(site[1].path, "/pages (draft)/site/products--widget.5002.json");
        assert_eq!(site[1].modified, Some(1_721_035_800));
        // The published root leaves out the page that was never published.
        assert_eq!(fs.list_dir("/pages (published)/site").await.expect("live").len(), 2);
        assert_eq!(fs.list_dir("/pages (draft)/landing").await.expect("landing").len(), 1);
        assert!(fs.list_dir("/pages (draft)/blog").await.is_err());
        let widget = "/pages (draft)/site/products--widget.5002.json";
        let widget_live = "/pages (published)/site/products--widget.5002.json";
        assert!(file_exists(&session, widget).await);
        assert!(file_exists(&session, "/pages (draft)/site").await);
        assert!(file_exists(&session, "/pages (draft)/site/coming-soon.5003.json").await);
        assert!(!file_exists(&session, "/pages (published)/site/coming-soon.5003.json").await);
        assert!(!file_exists(&session, "/pages (draft)/site/gone.4040.json").await);

        // Read the page, add a second module with its field values, and
        // touch properties HubSpot owns (which must not be sent).
        let read_page = |path: &'static str| {
            let session = session.clone();
            async move {
                let bytes = read_file(&session, path).await.expect(path);
                serde_json::from_slice::<serde_json::Value>(&bytes).expect("page json")
            }
        };
        let mut page = read_page(widget).await;
        assert_eq!(page["name"], "Widget");
        let rows = page["layoutSections"]["dnd_area"]["rows"]
            .as_array_mut()
            .expect("rows");
        assert_eq!(rows.len(), 1);
        rows.push(serde_json::json!({"0": {
            "name": "dnd_area-module-2", "type": "custom_widget", "w": 12, "x": 0,
            "params": {"path": "../modules/cta", "button_text": "Book a demo"}
        }}));
        page["id"] = serde_json::json!("999");
        page["url"] = serde_json::json!("https://elsewhere.example");
        let edited_page = serde_json::to_vec_pretty(&page).expect("serialize");
        write_file(&session, widget, &edited_page).await.expect("page write");

        let draft = read_page(widget).await;
        assert_eq!(draft["id"], "5002");
        assert_eq!(draft["layoutSections"]["dnd_area"]["rows"].as_array().expect("rows").len(), 2);
        assert_eq!(
            draft["layoutSections"]["dnd_area"]["rows"][1]["0"]["params"]["button_text"],
            "Book a demo"
        );
        // One PATCH, carrying only the property that changed.
        let patches = calls("pages").await;
        assert_eq!(patches.as_array().expect("patches").len(), 1);
        assert_eq!(
            patches[0].as_object().expect("patch").keys().collect::<Vec<_>>(),
            vec!["layoutSections"]
        );
        // The live page still has one module until the draft is pushed.
        let live = read_page(widget_live).await;
        assert_eq!(live["layoutSections"]["dnd_area"]["rows"].as_array().expect("rows").len(), 1);

        // Saving under the published root pushes the draft live (no second
        // PATCH — the content already matches the draft).
        write_file(&session, widget_live, &edited_page).await.expect("push live");
        let live = read_page(widget_live).await;
        assert_eq!(live["layoutSections"]["dnd_area"]["rows"].as_array().expect("rows").len(), 2);
        assert_eq!(calls("pages").await.as_array().expect("patches").len(), 1);
        // A bare `{id}.json` name reaches the same page.
        assert_eq!(read_page("/pages (draft)/site/5002.json").await["id"], "5002");

        // Refusals: a page that was never published can't be pushed live,
        // bad JSON changes nothing, and pages are created in HubSpot.
        assert!(write_file(
            &session,
            "/pages (published)/site/coming-soon.5003.json",
            b"{}"
        )
        .await
        .is_err());
        let err = write_file(&session, widget, b"{not json").await.unwrap_err();
        assert!(err.to_string().contains("valid JSON"), "{err}");
        let err = write_file(&session, "/pages (draft)/site/new-page.json", b"{}")
            .await
            .unwrap_err();
        assert!(err.to_string().contains("created in HubSpot"), "{err}");
        for err in [
            fs.rename(widget, "/pages (draft)/site/x.5002.json").await.unwrap_err(),
            fs.delete(widget, false).await.unwrap_err(),
            fs.create_dir("/pages (draft)/site/sub").await.unwrap_err(),
        ] {
            assert!(err.to_string().contains("in HubSpot"), "{err}");
        }

        // The design roots are untouched by all of the above.
        let live = read_file(
            &session,
            "/design (published)/themes/example/templates/index.html",
        )
        .await
        .expect("published read");
        assert_eq!(live, b"<html>live</html>");

        crate::credentials::delete_secret(&credential_key(&pid));
        eprintln!("live_hubspot_roundtrip: OK");
    }

    /// A token whose app lacks the `content` scope still connects: the
    /// design roots drop out of the portal root, entering one names the
    /// missing scope, and the remaining surfaces work. Same mock run as
    /// `live_hubspot_roundtrip` (`FARO_HUBSPOT_MOCK_URL`).
    #[tokio::test]
    #[ignore = "requires the HubSpot mock (FARO_HUBSPOT_MOCK_URL)"]
    async fn hubspot_missing_scope_degrades() {
        use crate::profiles::{AuthMethod, ConnectionProfile};
        use crate::session::hubspot::{credential_key, hubspot_connect};

        let Ok(mock) = std::env::var("FARO_HUBSPOT_MOCK_URL") else {
            eprintln!("skip: FARO_HUBSPOT_MOCK_URL unset");
            return;
        };
        std::env::set_var("FARO_HUBSPOT_API_BASE", &mock);

        let profile = ConnectionProfile {
            icon: None,
            id: "hubspot-no-content-test".into(),
            name: "portal".into(),
            protocol: "hubspot".into(),
            host: String::new(),
            port: 443,
            username: String::new(),
            auth: AuthMethod::Password {
                password: String::new(),
            },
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

        let pid = profile.id.clone();
        crate::credentials::set_secret(&credential_key(&pid), "pat-no-content")
            .expect("seed secret");
        let session = Arc::new(hubspot_connect(&profile).await.expect("connect"));
        assert!(!session.surfaces.design);
        assert!(session.surfaces.files);
        assert!(session.surfaces.hubdb);
        // Pages ride the same `content` scope as the design roots.
        assert!(!session.surfaces.pages);

        let fs = HubSpotFs::new(session);
        let roots = fs.list_dir("/").await.expect("roots");
        assert_eq!(roots.len(), 3);
        assert!(roots.iter().any(|e| e.name == HUBDB_PUBLISHED_DIR));
        assert!(!roots.iter().any(|e| e.name == PAGES_DRAFT_DIR));
        assert!(!roots.iter().any(|e| e.name == DRAFT_DIR));
        assert!(!roots.iter().any(|e| e.name == PUBLISHED_DIR));
        assert!(roots.iter().any(|e| e.name == FILES_DIR));
        assert!(roots.iter().any(|e| e.name == HUBDB_DIR));

        let err = fs
            .list_dir("/design (draft)")
            .await
            .expect_err("design root without content scope");
        assert!(err.to_string().contains("`content`"), "{err}");
        let err = fs
            .list_dir("/pages (draft)")
            .await
            .expect_err("pages root without content scope");
        assert!(err.to_string().contains("`content`"), "{err}");

        // The remaining surfaces are unaffected.
        let files_root = fs.list_dir("/files").await.expect("files root");
        assert!(files_root.iter().any(|e| e.name == "library"));
        assert!(fs.list_dir("/hubdb").await.expect("hubdb root").len() == 3);

        crate::credentials::delete_secret(&credential_key(&pid));
        eprintln!("hubspot_missing_scope_degrades: OK");
    }

    /// A personal access key (what `hs account auth` asks for) connects
    /// through the key exchange, survives its access token being revoked, and
    /// a key HubSpot refuses fails with a message naming both credentials.
    /// Same mock run as `live_hubspot_roundtrip` (`FARO_HUBSPOT_MOCK_URL`).
    #[tokio::test]
    #[ignore = "requires the HubSpot mock (FARO_HUBSPOT_MOCK_URL)"]
    async fn hubspot_personal_access_key() {
        use crate::profiles::ConnectionProfile;
        use crate::session::hubspot::connect_with_secret;

        let Ok(mock) = std::env::var("FARO_HUBSPOT_MOCK_URL") else {
            eprintln!("skip: FARO_HUBSPOT_MOCK_URL unset");
            return;
        };
        std::env::set_var("FARO_HUBSPOT_API_BASE", &mock);
        let profile: ConnectionProfile = serde_json::from_value(serde_json::json!({
            "id": "hubspot-personal-key-test", "name": "portal", "protocol": "hubspot",
            "host": "", "port": 443, "username": "", "auth": { "kind": "password", "password": "" }
        }))
        .expect("profile");

        // Pasted with a stray newline, as copied from a terminal.
        let session = connect_with_secret(&profile, Some("personal-key\n".into()))
            .await
            .expect("connect");
        let session = Arc::new(session);
        assert_eq!(session.account_label().await.expect("label"), "HubSpot portal 987654321");
        assert!(session.surfaces.files && session.surfaces.hubdb && session.surfaces.pages);

        // Revoked mid-session: a read and an upload each get a fresh token.
        let expire = || reqwest::Client::new().post(format!("{mock}/__expire")).send();
        expire().await.expect("expire");
        let fs = HubSpotFs::new(session.clone());
        assert!(!fs.list_dir("/hubdb").await.expect("list after revoke").is_empty());
        expire().await.expect("expire");
        let css = "/design (draft)/themes/example/personal-key.css";
        write_file(&session, css, b"a{}").await.expect("upload after revoke");
        fs.delete(css, false).await.expect("clean up");

        let Err(err) = connect_with_secret(&profile, Some("not-a-key".into())).await else {
            panic!("a refused key must not connect");
        };
        assert!(err.to_string().contains("personal access key"), "{err}");
        assert!(!err.to_string().contains("not-a-key"), "{err}");
    }
}
