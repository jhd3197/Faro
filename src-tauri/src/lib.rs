// The MCP tool list in bridge.rs is one large `json!` literal.
#![recursion_limit = "256"]
// `#[async_trait]` marks its boxed futures `#[must_use]` on top of the
// future type itself; newer clippy flags every trait method for that.
#![allow(clippy::double_must_use)]

use std::sync::Arc;
use tauri::Manager;

// The CLI crate (faro-cli/src/main.rs) imports from these via the `faro_lib`
// crate, so they need to be `pub` rather than `mod`. None of them expose
// secrets directly — credentials live in profiles::ConnectionProfile, which
// the CLI deliberately redacts in `profiles show`.
pub mod applog;
pub mod trash;
#[cfg(test)]
mod test_support;
pub mod env_path;
pub mod backup;
pub mod diagnostics;
pub mod credential_refs;
pub mod faro_file;
pub mod bridge;
mod builtin_editor;
pub mod commands;
mod agent_host;
mod cache;
pub mod copyto;
mod app_updater;
mod archive_ops;
pub mod cli_integrations;
pub mod cli_updater;
pub mod cloudflared;
pub mod cloudflare_api;
pub mod cf_forward;
pub mod cf_setup;
pub mod cf_login;
pub mod credentials;
pub mod db;
mod deeplink;
pub mod dedupe;
pub mod diff;
pub mod error;
pub mod fsutil;
mod xml_text;
pub mod fileindex;
mod diskscan;
mod docker;
mod editor;
mod foldersync;
pub mod grant;
pub mod importers;
pub mod keys;
pub mod managed_tools;
mod known_hosts;
mod local_agents;
mod local_shell;
pub mod oauth;
pub mod password_managers;
mod path_integration;
mod preview;
mod proc;
pub mod profiles;
pub mod proxy;
pub mod proxy_command;
pub mod remotefs;
pub mod rules;
pub mod scan;
pub mod scp;
pub mod search;
pub mod session;
pub mod ssh_agents;
pub mod ssh_cert;
pub mod sync;
mod logfollow;
mod stream_exec;
mod sysmon;
mod term_paste;
mod term_persist;
mod terminal;
mod tls_trust;
mod transfer;
mod vela;
mod virtualfs;
mod window_state;

pub struct AppState {
    pub sessions: Arc<session::SessionManager>,
    pub ptys: Arc<terminal::PtyManager>,
    pub profiles: Arc<profiles::ProfileStore>,
    pub transfers: Arc<transfer::TransferManager>,
    pub editors: Arc<editor::EditManager>,
    pub bridge: Arc<bridge::BridgeState>,
    pub agent_host: Arc<agent_host::AgentHost>,
    /// CLI version-drift watcher (Plan 10 Phase 0c/0d) — keeps `faro-cli` in step
    /// with the app per the user's `cliUpdate` preference.
    pub cli_updater: Arc<cli_updater::CliUpdater>,
    /// Which cloudflared Faro runs, and its managed copy (Plan 29).
    pub cloudflared: Arc<cloudflared::Manager>,
    /// Faro-managed copies of cloudflared and the password-manager CLIs.
    pub tools: Arc<managed_tools::Tools>,
    /// Cloud and platform CLIs: account checks, discovery, sign-in (Plan 35).
    pub clis: Arc<cli_integrations::Integrations>,
    /// Access TCP forwards (`cloudflared access tcp`) started with a session.
    pub cf_forwards: Arc<cf_forward::Manager>,
    pub foldersync: Arc<foldersync::FolderSync>,
    /// On-demand virtual folders (Plan 9) — OneDrive-style placeholders. Owns
    /// the OS sync-root registrations; inert on non-Windows / non-`virtualfs`
    /// builds.
    pub virtualfs: Arc<virtualfs::VirtualFs>,
    /// Copy to… runs between connections (Plan 34). Ephemeral.
    pub copyjobs: Arc<copyto::CopyJobs>,
    /// File index runs (Plan 34); the index itself lives in `faro.db`.
    pub fileindex: Arc<fileindex::IndexManager>,
    /// Running disk-usage scans (Plan 4). Ephemeral — not persisted.
    pub diskscan: Arc<diskscan::ScanManager>,
    /// Long-lived streamed execs (Plan 30) — the Server view's metrics sampler.
    pub streams: Arc<stream_exec::StreamManager>,
    /// Running directory diffs (Plan 6). Ephemeral — not persisted.
    pub diff: Arc<diff::DiffManager>,
    /// Running duplicate scans. Ephemeral — not persisted.
    pub dedupe: Arc<dedupe::DedupeManager>,
    /// Running fleet searches (Plan 7). Ephemeral — not persisted.
    pub search: Arc<search::SearchManager>,
    /// Shared `faro.db` — the per-connection index (sync_state today; scan/search
    /// caches later). See `db.rs`.
    pub db: Arc<db::Db>,
    /// Remote image thumbnail previews (Plan 13 Phase 1) — bounded reads, a
    /// per-connection concurrency cap, and an LRU disk cache. See `preview.rs`.
    pub preview: Arc<preview::PreviewManager>,
}

/// Build the pre-paint JS injected into the main window (Plan 12 Phase 2). It
/// reads every setting from `faro.db`, exposes them on `window.__FARO_SETTINGS__`
/// for the frontend store to seed from, and sets `data-theme` on `<html>` before
/// the first paint so there's no theme flash on reload.
fn build_settings_init_script(db: &db::Db) -> String {
    let mut map = db.settings_get_all().unwrap_or_default();
    // A fresh install follows the OS light/dark setting. Written once, so an
    // install that predates modes (it has rows) keeps the theme it had.
    if map.is_empty() {
        let _ = db.settings_set("themeMode", "\"system\"");
        map.insert("themeMode".to_string(), "\"system\"".to_string());
    }
    // Default the theme so the window still paints dark (matching the
    // frontend DEFAULTS), not the bare CSS default.
    map.entry("appTheme".to_string())
        .or_insert_with(|| "\"dark\"".to_string());

    // Build a JS object literal `{ "key": <rawJson>, ... }`. Each stored value is
    // already a JSON string; skip any that don't parse so one bad row can't break
    // the whole injection (which would leave the window unthemed).
    let mut pairs: Vec<String> = Vec::new();
    for (k, v) in &map {
        if serde_json::from_str::<serde_json::Value>(v).is_ok() {
            if let Ok(key) = serde_json::to_string(k) {
                pairs.push(format!("{key}:{v}"));
            }
        }
    }
    let obj = format!("{{{}}}", pairs.join(","));

    format!(
        "(function(){{try{{\
           var s={obj};\
           window.__FARO_SETTINGS__=s;\
           var el=document.documentElement;\
           if(s.themeMode==='system'&&window.matchMedia){{\
             s.appTheme=window.matchMedia('(prefers-color-scheme: dark)').matches\
               ?(s.darkTheme||'dark'):(s.lightTheme||'light');\
           }}\
           if(el&&typeof s.appTheme==='string'){{el.setAttribute('data-theme',s.appTheme);}}\
         }}catch(e){{}}}})();"
    )
}

/// The saved UI zoom as a webview scale factor (`uiZoom` is stored in percent),
/// or `None` when unset / at actual size. Clamped to the frontend's 80–200%.
fn saved_ui_zoom(db: &db::Db) -> Option<f64> {
    let raw = db.settings_get_all().ok()?.remove("uiZoom")?;
    let pct = serde_json::from_str::<f64>(&raw).ok()?;
    if !pct.is_finite() || (pct - 100.0).abs() < f64::EPSILON {
        return None;
    }
    Some(pct.clamp(80.0, 200.0) / 100.0)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Console as before, plus the local crash log (applog) once setup opens it.
    {
        use tracing_subscriber::prelude::*;
        tracing_subscriber::registry()
            .with(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| "faro_lib=info,frontend=info,warn".into()),
            )
            .with(tracing_subscriber::fmt::layer())
            .with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(applog::FileWriter))
            .init();
    }
    applog::install_panic_hook();

    tauri::Builder::default()
        // single-instance MUST be the first plugin: on Windows/Linux a
        // `faro://` link launches a second process, and this forwards its argv
        // (which carries the URL) to the running instance and focuses it,
        // instead of opening a duplicate window. The `deep-link` feature makes
        // the forwarded URL fire the same on_open_url handler below.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            use tauri::Manager;
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            let handle = app.handle().clone();

            // Local crash log: <app data>/logs/faro.log (+ two older sessions).
            match app.path().app_data_dir() {
                Ok(dir) => {
                    match applog::open(&dir) {
                        Ok(path) => tracing::info!("logging to {}", path.display()),
                        Err(e) => tracing::warn!("couldn't open the log file: {e}"),
                    }
                    oauth::set_fallback_dir(dir);
                }
                Err(e) => tracing::warn!("no app data dir for the log file: {e}"),
            }

            // A Cloudflare Access sign-in opened by a silent reconnect (sync,
            // Agent Bridge, a long transfer) still reaches the UI.
            let notices = handle.clone();
            proxy_command::set_notice_hook(move |message, url| {
                use tauri::Emitter;
                let _ = notices.emit("auth://notice", serde_json::json!({ "message": message, "url": url }));
            });

            // Apply a pending encrypted-backup restore (Plan 12 Phase 4) before
            // anything opens profiles.json / faro.db, so a restore staged by a
            // previous run swaps in atomically on this launch.
            if let Ok(data_dir) = handle.path().app_data_dir() {
                std::fs::create_dir_all(&data_dir).ok();
                backup::apply_pending_restore(&data_dir);
            }

            let db = {
                let dir = handle
                    .path()
                    .app_data_dir()
                    .expect("resolving app_data_dir for faro.db");
                std::fs::create_dir_all(&dir).ok();
                Arc::new(db::Db::open(&dir.join("faro.db")).expect("failed to open faro.db"))
            };
            let keychain = {
                let dir = handle
                    .path()
                    .app_data_dir()
                    .expect("resolving app_data_dir for keychain setting");
                profiles::resolve_keychain_setting(&db, &dir)
            };
            let profile_store = Arc::new(
                profiles::ProfileStore::load_or_create(&handle, keychain)
                    .expect("failed to initialise profile store"),
            );
            // Linux builds before 1.3.48 kept keychain entries in keyutils
            // only, which a reboot clears. Copy the survivors into Secret
            // Service once; retried each launch until every entry made it.
            #[cfg(target_os = "linux")]
            {
                const PERSISTED: &str = "linuxKeychainPersisted";
                if db.settings_get(PERSISTED).ok().flatten().is_none() {
                    let db = db.clone();
                    let profiles = profile_store.clone();
                    tauri::async_runtime::spawn(async move {
                        let mut entries = db.list_keychain().unwrap_or_default();
                        // OAuth tokens aren't in the manifest: one entry per
                        // cloud profile under its provider's service.
                        for p in profiles.list().await.unwrap_or_default() {
                            let Some(service) = session::oauth_token_service(&p.protocol) else {
                                continue;
                            };
                            entries.push((service.to_string(), p.id.clone()));
                        }
                        let done = tauri::async_runtime::spawn_blocking(move || {
                            credentials::persist_keyutils_entries(&entries)
                        })
                        .await
                        .unwrap_or(false);
                        if done {
                            let _ = db.settings_set(PERSISTED, "true");
                        }
                    });
                }
            }
            // Remote thumbnail cache lives under the app data dir alongside faro.db
            // (the codebase keeps everything under app_data_dir; there's no
            // app_cache_dir convention here).
            let preview = {
                let dir = handle
                    .path()
                    .app_data_dir()
                    .expect("resolving app_data_dir for thumbnail cache");
                Arc::new(preview::PreviewManager::new(dir.join("thumbnails")))
            };

            // Create the main window ourselves (it's no longer in
            // tauri.conf.json) so we can inject a pre-paint script that reads the
            // theme from faro.db and sets `data-theme` on <html> before the first
            // paint — killing the dark→light flash structurally, not by timing
            // luck (Plan 12 Phase 2). The script also stashes the full settings
            // snapshot on `window.__FARO_SETTINGS__` so the frontend store seeds
            // itself synchronously instead of an async round-trip.
            {
                let init_script = build_settings_init_script(&db);
                // Built hidden so the saved size/position (and maximized state)
                // apply before the first frame; painted in the last theme's
                // background so there's no white flash while the page loads.
                let mut builder = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                    .title("Faro")
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(900.0, 600.0)
                    .decorations(false)
                    .resizable(true)
                    .shadow(true)
                    .visible(false)
                    .initialization_script(&init_script);
                if let Some(color) = window_state::saved_background(&db) {
                    builder = builder.background_color(color);
                }
                let main = builder.build().expect("failed to create main window");
                window_state::restore_and_track(&main, db.clone());
                // Settings → Appearance → UI zoom, applied before the frontend
                // loads so a zoomed UI doesn't paint at 100% first.
                if let Some(scale) = saved_ui_zoom(&db) {
                    let _ = main.set_zoom(scale);
                }
            }

            let tools = Arc::new(managed_tools::Tools::load(&handle).expect("failed to initialise managed tools"));
            let state = AppState {
                sessions: Arc::new(session::SessionManager::new()),
                ptys: Arc::new(terminal::PtyManager::new()),
                profiles: profile_store,
                transfers: Arc::new(transfer::TransferManager::new()),
                editors: Arc::new(editor::EditManager::new()),
                bridge: Arc::new(
                    bridge::BridgeState::load_or_create(&handle).unwrap_or_default(),
                ),
                agent_host: Arc::new(
                    agent_host::AgentHost::load(&handle)
                        .expect("failed to initialise agent host settings"),
                ),
                cli_updater: Arc::new(
                    cli_updater::CliUpdater::load(&handle)
                        .expect("failed to initialise CLI updater settings"),
                ),
                cloudflared: Arc::new(cloudflared::Manager::new(
                    tools.get(cloudflared::SPEC.id).expect("cloudflared is a managed tool"),
                )),
                tools,
                clis: Arc::new(cli_integrations::Integrations::load(&handle).expect("failed to initialise CLI integrations")),
                cf_forwards: Arc::new(cf_forward::Manager::new(
                    handle.path().app_data_dir().expect("resolving app_data_dir for Access forwards"),
                )),
                foldersync: Arc::new(
                    foldersync::FolderSync::load(&handle)
                        .expect("failed to initialise folder sync settings"),
                ),
                virtualfs: Arc::new(
                    virtualfs::VirtualFs::load(&handle)
                        .expect("failed to initialise virtualfs settings"),
                ),
                copyjobs: Arc::new(copyto::CopyJobs::new()),
                fileindex: Arc::new(fileindex::IndexManager::new()),
                diskscan: Arc::new(diskscan::ScanManager::new()),
                streams: Arc::new(stream_exec::StreamManager::new()),
                diff: Arc::new(diff::DiffManager::new()),
                dedupe: Arc::new(dedupe::DedupeManager::new()),
                search: Arc::new(search::SearchManager::new()),
                db,
                preview,
            };
            app.manage(state);
            // Keep indexed folders fresh (Plan 34 Phase 3).
            fileindex::spawn_background(app.handle().clone());

            // Apply persisted transfer-queue settings (Plan 17, Plan 23). The
            // frontend writes `transferConcurrency`/`transferThrottleKbps`/
            // `deltaSync` via the settings table; the manager starts from
            // those values.
            {
                let st = app.state::<AppState>();
                st.transfers.set_app(app.handle());
                st.transfers.set_db(st.db.clone());
                st.transfers.start_ticker();
                // Unfinished transfers from the last run come back as Paused
                // rows with a Resume action (Plan 24 Phase 4).
                let transfers = st.transfers.clone();
                tauri::async_runtime::block_on(transfers.restore());
                if let Ok(Some(raw)) = st.db.settings_get("transferConcurrency") {
                    if let Ok(n) = serde_json::from_str::<usize>(&raw) {
                        st.transfers.set_concurrency(n);
                    }
                }
                // Plan 37: `transferTarFolders` ("auto" by default, or "off").
                if let Ok(Some(raw)) = st.db.settings_get("transferTarFolders") {
                    st.transfers.set_tar_folders(raw.trim_matches('"') != "off");
                }
                if let Ok(Some(raw)) = st.db.settings_get("transferThrottleKbps") {
                    if let Ok(kbps) = serde_json::from_str::<u64>(&raw) {
                        st.transfers.set_throttle_kbps(kbps);
                    }
                }
                // Plan 23: the `deltaSync` toggle (default on). Absent row →
                // the manager's own default already has it enabled.
                if let Ok(Some(raw)) = st.db.settings_get("deltaSync") {
                    if let Ok(on) = serde_json::from_str::<bool>(&raw) {
                        st.transfers.set_delta_enabled(on);
                    }
                }
                // Plan 24: `transferSegments` ("auto" or 1–16) and
                // `transferVerify`. Absent rows keep the defaults (auto, off).
                if let Ok(Some(raw)) = st.db.settings_get("transferSegments") {
                    if let Ok(n) = serde_json::from_str::<usize>(&raw) {
                        st.transfers.set_segments(Some(n));
                    }
                }
                if let Ok(Some(raw)) = st.db.settings_get("transferVerify") {
                    if let Ok(on) = serde_json::from_str::<bool>(&raw) {
                        st.transfers.set_verify(on);
                    }
                }
            }

            // Bring the Agent Bridge back up if the user left its master switch
            // on, so the `faro-cli agent …` path keeps working across restarts.
            // Spawned off the async runtime so the sync setup() returns at once.
            let bridge = app.state::<AppState>().bridge.clone();
            let bridge_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                bridge.auto_start_if_enabled(bridge_handle).await;
            });

            // Likewise the Remote-control host (this machine as a Faro Agent).
            let host = app.state::<AppState>().agent_host.clone();
            let host_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                host.auto_start_if_enabled(host_handle).await;
            });

            // Check whether the installed faro-cli lags the app (Plan 10 0c/0d);
            // updates silently when the user chose `auto`, else emits status so
            // the status-bar pill can prompt.
            let cli_updater = app.state::<AppState>().cli_updater.clone();
            let cli_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                cli_updater.auto_start_if_enabled(cli_handle).await;
            });

            // Faro-managed tools (cloudflared, op, bw): look for newer releases.
            let tools = app.state::<AppState>().tools.clone();
            let tools_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tools.check_on_launch(tools_handle).await;
            });

            // CLIs some connection uses: check their logins now and then, so
            // an expired one shows before a connect fails (Plan 35).
            let clis_handle = app.handle().clone();
            tauri::async_runtime::spawn(cli_integrations::background_checks(clis_handle));

            // Show transfers, agent requests and folder sync in Vela.
            vela::start(app.handle());

            // Restart any folder-sync pairs the user left enabled.
            let foldersync = app.state::<AppState>().foldersync.clone();
            let foldersync_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                foldersync.auto_start_if_enabled(foldersync_handle).await;
            });

            // faro:// deep links. `on_open_url` covers the app-already-running
            // case (macOS always; Windows/Linux via single-instance forwarding).
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let dl_handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    deeplink::handle_urls(&dl_handle, event.urls().as_slice());
                });
                // Cold start: the OS may have launched us WITH the URL already.
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    deeplink::handle_urls(&app.handle().clone(), urls.as_slice());
                }
                // On dev/Linux the scheme must be registered at runtime; on a
                // packaged build the installer does it. Best-effort.
                #[cfg(any(windows, target_os = "linux"))]
                {
                    let _ = app.deep_link().register_all();
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_profiles,
            commands::save_profile,
            commands::set_profile_password_keychain,
            commands::profile_keychain_warnings,
            commands::reorder_profiles,
            commands::organize_profiles,
            commands::rename_group,
            commands::profile_folders,
            commands::group_gateways,
            commands::credential_providers,
            commands::ssh_agents,
            commands::password_managers_status,
            commands::password_manager_unlock,
            commands::password_manager_op_add_account,
            commands::password_manager_lock,
            commands::password_manager_sync,
            commands::password_manager_items,
            commands::password_manager_fields,
            commands::credential_ref_test,
            commands::set_group_gateway,
            commands::delete_profile,
            commands::ssh_key_defaults,
            commands::generate_ssh_key,
            commands::ssh_public_key_for,
            commands::connect,
            commands::disconnect,
            commands::test_connection,
            commands::diagnose_connection,
            commands::discover_agents,
            commands::agent_public_key,
            commands::pair_agent,
            commands::dropbox_authorize,
            commands::oauth_builtin_apps,
            commands::onedrive_authorize,
            commands::gdrive_authorize,
            commands::box_authorize,
            commands::dynamics_authorize,
            agent_host::agent_host_status,
            agent_host::agent_host_set_relay,
            agent_host::agent_host_set_enabled,
            agent_host::agent_host_open_pairing,
            agent_host::agent_host_close_pairing,
            agent_host::agent_host_set_policy,
            agent_host::agent_host_revoke_peer,
            app_updater::app_update_release,
            app_updater::app_release_notes_since,
            cli_updater::cli_updater_status,
            cli_updater::cli_updater_check,
            cli_updater::cli_updater_update,
            cli_updater::cli_updater_set_mode,
            cloudflared::cloudflared_status,
            managed_tools::tool_status,
            managed_tools::tool_check,
            managed_tools::tool_install,
            managed_tools::tool_set_custom_path,
            cli_integrations::cli_statuses,
            cli_integrations::cli_check,
            cli_integrations::cli_sign_in,
            cli_integrations::cli_set_allowed,
            cli_integrations::cli_discover,
            cli_integrations::cli_auth_test,
            cloudflared::cloudflared_check,
            cloudflared::cloudflared_install,
            cloudflared::cloudflared_set_custom_path,
            cloudflared::cf_access_status,
            cloudflared::cf_access_login,
            cloudflare_api::cf_account_status,
            cloudflare_api::cf_account_connect,
            cloudflare_api::cf_account_disconnect,
            cloudflare_api::cf_account_hostnames,
            cloudflare_api::cf_account_create_service_token,
            cloudflare_api::cf_account_delete_service_token,
            cf_setup::cf_access_people,
            cf_setup::cf_invite,
            cf_setup::ssh_run_as_root,
            cf_setup::cf_setup_cloudflare,
            cf_setup::cf_tunnel_status,
            cf_setup::cf_setup_undo,
            cf_setup::check_open_ports,
            cf_login::cf_login_state,
            cf_login::cf_login_plan,
            cf_login::cf_login_apply,
            cf_login::cf_login_person_command,
            cf_login::cf_login_ca,
            cloudflare_api::cf_account_zones,
            cf_forward::cf_forwards_status,
            cf_forward::cf_forward_start,
            cf_forward::cf_forward_stop,
            cf_forward::cf_forward_open,
            path_integration::path_status,
            path_integration::path_add,
            path_integration::path_remove,
            foldersync::foldersync_list,
            foldersync::twoway_runtime::folder_sync_conflicts,
            foldersync::twoway_runtime::folder_sync_resolve,
            foldersync::twoway_runtime::folder_sync_compare,
            foldersync::foldersync_upsert,
            foldersync::foldersync_remove,
            foldersync::foldersync_set_enabled,
            foldersync::foldersync_sync_now,
            rules::rules_list,
            rules::rules_save,
            rules::rules_delete,
            rules::rules_test,
            rules::rules_plan_in_place,
            rules::rules_apply_in_place,
            rules::rules_views,
            fileindex::index_start,
            fileindex::index_roots,
            fileindex::index_refresh,
            fileindex::index_forget,
            fileindex::index_search,
            fileindex::index_facets,
            fileindex::index_thumbnail,
            fileindex::index_group,
            fileindex::tags_apply,
            fileindex::tags_get,
            fileindex::connection_of_session,
            copyto::copyto_plan,
            copyto::copyto_start,
            copyto::copyto_jobs,
            copyto::copyto_cancel,
            copyto::copyto_clear,
            virtualfs::virtualfs_supported,
            virtualfs::virtualfs_mounts,
            virtualfs::virtualfs_mount_save,
            virtualfs::virtualfs_mount_remove,
            virtualfs::virtualfs_mount_set_enabled,
            virtualfs::virtualfs_default_mount_root,
            virtualfs::virtualfs_status,
            virtualfs::virtualfs_free_up_space,
            diskscan::diskscan_start,
            diskscan::diskscan_tree,
            diskscan::diskscan_cancel,
            diskscan::diskscan_forget,
            sysmon::sysmon_probe,
            sysmon::sysmon_start,
            sysmon::sysmon_stop,
            sysmon::sysmon_disks,
            sysmon::sysmon_services,
            sysmon::sysmon_service_action,
            sysmon::sysmon_service_logs,
            sysmon::sysmon_ports,
            sysmon::sysmon_firewall,
            sysmon::sysmon_service_logs_follow,
            logfollow::follow_stop,
            docker::docker_access,
            docker::docker_containers,
            docker::docker_stats,
            docker::docker_inspect,
            docker::docker_container_action,
            docker::docker_logs_start,
            docker::docker_logs_tail,
            docker::docker_images,
            docker::docker_volumes,
            docker::docker_networks,
            docker::docker_disk_use,
            docker::docker_remove,
            docker::docker_prune,
            diff::diff_start,
            diff::diff_result,
            diff::diff_cancel,
            diff::diff_forget,
            dedupe::dedupe_start,
            dedupe::dedupe_result,
            dedupe::dedupe_cancel,
            dedupe::dedupe_forget,
            dedupe::dedupe_delete,
            search::search_start,
            search::search_result,
            search::search_cancel,
            search::search_forget,
            commands::list_agent_jobs,
            commands::kill_agent_job,
            commands::respond_to_host_prompt,
            commands::respond_to_auth_prompt,
            commands::importer_default_paths,
            commands::import_openssh,
            commands::import_faro_file,
            commands::export_connections,
            commands::import_filezilla,
            commands::import_putty,
            commands::save_imported_profiles,
            commands::connection_needs,
            commands::sync_plan,
            commands::sync_execute,
            commands::sync_recovery_list,
            commands::sync_recovery_purge,
            commands::sync_recovery_restore,
            commands::start_edit,
            commands::retry_edit,
            commands::stop_edit,
            commands::editor_read,
            commands::editor_write,
            commands::read_image_file,
            commands::list_directory,
            commands::browse_directory,
            commands::capabilities,
            commands::resolve_path,
            commands::read_file_preview,
            commands::read_file_head,
            preview::preview_thumbnail,
            cache::cache_usage,
            cache::cache_clear,
            commands::open_terminal,
            commands::list_local_shells,
            commands::list_local_agents,
            commands::local_agent_help,
            commands::list_open_sessions,
            commands::write_text_file,
            commands::write_base64_file,
            commands::terminal_paste_image,
            commands::terminal_persist_list,
            commands::terminal_persist_kill,
            commands::terminal_write,
            commands::terminal_resize,
            commands::close_terminal,
            commands::snippet_list,
            commands::snippet_save,
            commands::snippet_delete,
            commands::snippet_run,
            commands::start_download,
            commands::start_upload,
            commands::start_directory_download,
            commands::start_directory_upload,
            commands::inspect_upload_paths,
            commands::verify_upload_directories,
            commands::cancel_transfer,
            commands::list_transfers,
            commands::transfer_forget_finished,
            commands::transfer_move,
            commands::transfer_pause,
            commands::transfer_resume,
            commands::transfer_retry,
            commands::transfer_pause_all,
            commands::transfer_resume_all,
            commands::transfer_set_concurrency,
            commands::transfer_set_throttle,
            commands::transfer_set_segments,
            commands::transfer_set_verify,
            commands::transfer_set_tar_folders,
            commands::transfer_set_delta_sync,
            commands::transfer_queue_state,
            commands::rename_path,
            commands::delete_path,
            commands::trash_paths,
            commands::restore_trashed,
            commands::create_directory,
            commands::chmod_path,
            commands::reveal_local_path,
            applog::app_log_path,
            applog::app_log_write,
            commands::duplicate_path,
            commands::copy_path,
            commands::start_archive_download,
            commands::compress_paths,
            commands::extract_archive,
            commands::path_ownership,
            commands::chown_path,
            commands::bridge_start,
            commands::bridge_stop,
            commands::bridge_set_enabled,
            commands::bridge_set_port,
            commands::bridge_regenerate_token,
            commands::bridge_status,
            commands::bridge_set_session_access,
            commands::bridge_set_policy,
            commands::bridge_set_direct_cli,
            commands::bridge_set_profile_access,
            commands::bridge_set_active_session,
            commands::bridge_register_mcp,
            commands::set_api_key,
            commands::api_key_status,
            commands::settings_get_all,
            commands::settings_set,
            commands::settings_get,
            commands::open_external_url,
            commands::wordpress_authorize,
            commands::settings_delete,
            commands::settings_set_all,
            grant::fetch_grant_manifest,
            grant::accept_grant,
            commands::backup_export,
            commands::backup_inspect,
            commands::backup_import,
            commands::respond_to_bridge_approval,
            commands::bridge_activity,
            commands::bridge_clear_activity,
            commands::bridge_list_commands,
            commands::bridge_save_command,
            commands::bridge_delete_command,
            commands::bridge_list_skills,
            commands::bridge_save_skill,
            commands::bridge_delete_skill,
            commands::bridge_approve_skill,
            commands::bridge_run_skill,
            commands::export_agent_log,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            // Unregister from Vela on the way out, so it shows Faro as closed.
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app.try_state::<AppState>() {
                    state.cf_forwards.shutdown();
                }
                vela::stop(app);
            }
        });
}

#[cfg(test)]
mod init_script_tests {
    use super::*;

    #[test]
    fn injects_theme_and_snapshot() {
        let db = db::Db::open_in_memory().unwrap();
        db.settings_set("appTheme", "\"nord\"").unwrap();
        db.settings_set("terminalFontSize", "15").unwrap();
        let script = build_settings_init_script(&db);
        assert!(script.contains("window.__FARO_SETTINGS__"));
        assert!(script.contains("setAttribute('data-theme'"));
        assert!(script.contains("\"appTheme\":\"nord\""));
        assert!(script.contains("\"terminalFontSize\":15"));
    }

    #[test]
    fn reads_saved_ui_zoom() {
        let db = db::Db::open_in_memory().unwrap();
        assert_eq!(saved_ui_zoom(&db), None);
        db.settings_set("uiZoom", "100").unwrap();
        assert_eq!(saved_ui_zoom(&db), None);
        db.settings_set("uiZoom", "125").unwrap();
        assert_eq!(saved_ui_zoom(&db), Some(1.25));
        db.settings_set("uiZoom", "900").unwrap();
        assert_eq!(saved_ui_zoom(&db), Some(2.0));
    }

    #[test]
    fn defaults_theme_to_dark_on_empty_db() {
        let db = db::Db::open_in_memory().unwrap();
        let script = build_settings_init_script(&db);
        assert!(script.contains("\"appTheme\":\"dark\""));
    }

    #[test]
    fn fresh_install_follows_the_os_but_upgrades_keep_their_theme() {
        let fresh = db::Db::open_in_memory().unwrap();
        let script = build_settings_init_script(&fresh);
        assert!(script.contains("\"themeMode\":\"system\""));
        assert!(script.contains("prefers-color-scheme: dark"));
        assert_eq!(fresh.settings_get("themeMode").unwrap().as_deref(), Some("\"system\""));

        let upgraded = db::Db::open_in_memory().unwrap();
        upgraded.settings_set("appTheme", "\"nord\"").unwrap();
        let script = build_settings_init_script(&upgraded);
        assert!(!script.contains("\"themeMode\""));
        assert!(upgraded.settings_get("themeMode").unwrap().is_none());
    }

    #[test]
    fn skips_corrupt_rows_without_breaking() {
        let db = db::Db::open_in_memory().unwrap();
        // A value that isn't valid JSON must be dropped, not emitted raw (which
        // would break the whole object literal and leave the window unthemed).
        db.settings_set("appTheme", "\"dracula\"").unwrap();
        db.settings_set("broken", "not json").unwrap();
        let script = build_settings_init_script(&db);
        assert!(script.contains("\"appTheme\":\"dracula\""));
        assert!(!script.contains("not json"));
    }
}
