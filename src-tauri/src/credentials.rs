//! Service-credential storage in the OS keychain (Plan 12 Phase 1).
//!
//! The rule is strict: **credentials never cross the IPC boundary as values**.
//! The frontend can *write* a secret (one-way `set`) and *ask whether one
//! exists* (`has`), but never *read* it back. Rust fetches the value from the
//! keychain at the moment of use.
//!
//! This mirrors the OAuth-token path in `oauth.rs` — same `keyring` crate, same
//! native backends — but for non-profile service keys. Everything lives under
//! one service name, keyed by *purpose*.
//!
//! Because Windows DPAPI and macOS Keychain can't *enumerate* entries, every
//! write is also recorded in a small `faro.db` manifest (`db::record_keychain`)
//! so the encrypted backup (Phase 4) knows which entries to pull.

use anyhow::{anyhow, Context, Result};

/// The single keychain service that holds Faro's own service credentials.
/// Reverse-DNS so it's unambiguous in Credential Manager / Keychain Access.
pub const SERVICE: &str = "com.faro.credentials";

/// Keychain purpose for a connection profile's saved password.
pub fn profile_password_purpose(profile_id: &str) -> String {
    format!("profile-password:{profile_id}")
}

/// Keychain purpose for a connection profile's SSH key passphrase.
pub fn profile_passphrase_purpose(profile_id: &str) -> String {
    format!("profile-passphrase:{profile_id}")
}

/// Keychain purpose for a connection profile's proxy password.
pub fn profile_proxy_password_purpose(profile_id: &str) -> String {
    format!("profile-proxy-password:{profile_id}")
}

/// Keychain purpose for a profile's Cloudflare Access service-token secret.
pub fn profile_cf_token_secret_purpose(profile_id: &str) -> String {
    format!("profile-cf-token-secret:{profile_id}")
}

/// Windows Credential Manager caps one secret at 2560 bytes of UTF-16 (1280
/// units), and a Microsoft token pair or a Google Cloud key alone runs past
/// that. Longer values are split over numbered entries, with the count kept in
/// the main one.
const CHUNK_UNITS: usize = 1200;
pub(crate) const CHUNK_MARK: &str = "faro-chunks:";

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

/// Held for every keychain call. Windows loses changes when another call, even
/// a read, runs at the same moment: a deleted entry comes back, or a new one
/// goes missing.
static KEYCHAIN: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn one_at_a_time() -> std::sync::MutexGuard<'static, ()> {
    KEYCHAIN.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn chunk_account(account: &str, i: usize) -> String {
    format!("{account}#{i}")
}

fn entry(service: &str, account: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(service, account).context("open keychain entry")
}

fn keychain_raw(service: &str, account: &str) -> Result<Option<String>> {
    match entry(service, account)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(anyhow!("read secret from keychain: {e}")),
    }
}

/// How many numbered entries the value under `account` is split over.
fn chunk_count(service: &str, account: &str) -> usize {
    match keychain_raw(service, account) {
        Ok(Some(head)) => head.strip_prefix(CHUNK_MARK).and_then(|n| n.parse().ok()).unwrap_or(0),
        _ => 0,
    }
}

/// One entry as stored, without joining pieces.
#[cfg(test)]
pub(crate) fn raw_entry(service: &str, account: &str) -> Option<String> {
    let _turn = one_at_a_time();
    keychain_raw(service, account).unwrap()
}

/// Write a secret of any length.
pub(crate) fn keychain_put(service: &str, account: &str, value: &str) -> Result<()> {
    let _turn = one_at_a_time();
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

/// Read back what `keychain_put` wrote, or `None` if there is no entry.
pub(crate) fn keychain_get(service: &str, account: &str) -> Result<Option<String>> {
    let _turn = one_at_a_time();
    let Some(head) = keychain_raw(service, account)? else {
        return Ok(None);
    };
    let Some(n) = head.strip_prefix(CHUNK_MARK).and_then(|n| n.parse::<usize>().ok()) else {
        return Ok(Some(head));
    };
    let mut value = String::new();
    for i in 1..=n {
        let part = keychain_raw(service, &chunk_account(account, i))?
            .ok_or_else(|| anyhow!("the saved secret is incomplete; enter it again or sign in again"))?;
        value.push_str(&part);
    }
    Ok(Some(value))
}

/// Remove a secret and all its pieces (best-effort).
pub(crate) fn keychain_delete(service: &str, account: &str) {
    let _turn = one_at_a_time();
    for i in 1..=chunk_count(service, account) {
        if let Ok(e) = entry(service, &chunk_account(account, i)) {
            let _ = e.delete_credential();
        }
    }
    if let Ok(e) = entry(service, account) {
        let _ = e.delete_credential();
    }
}

/// Write (or overwrite) a secret for `purpose`. An empty value clears it.
pub fn set_secret(purpose: &str, value: &str) -> Result<()> {
    if value.is_empty() {
        delete_secret(purpose);
        return Ok(());
    }
    keychain_put(SERVICE, purpose, value).context("write secret to keychain")
}

/// Read a secret for `purpose`, or `None` if it was never set. Rust-only — this
/// is deliberately never exposed as a Tauri command.
pub fn get_secret(purpose: &str) -> Result<Option<String>> {
    keychain_get(SERVICE, purpose)
}

/// Remove a secret (best-effort — a missing entry is not an error).
pub fn delete_secret(purpose: &str) {
    keychain_delete(SERVICE, purpose);
}

/// Where saved connection passwords are kept. The OS keychain in the app; tests
/// use an in-memory one.
pub trait SecretStore {
    fn get(&self, purpose: &str) -> Result<Option<String>>;
    fn set(&self, purpose: &str, value: &str) -> Result<()>;
    /// Whether secrets can be stored on this machine at all.
    fn works(&self) -> bool;
}

pub struct OsKeychain;

impl SecretStore for OsKeychain {
    fn get(&self, purpose: &str) -> Result<Option<String>> {
        get_secret(purpose)
    }
    fn set(&self, purpose: &str, value: &str) -> Result<()> {
        set_secret(purpose, value)
    }
    fn works(&self) -> bool {
        keychain_works()
    }
}

/// Whether the OS keychain actually stores secrets on this machine: writes,
/// reads back and removes a throwaway entry. False on e.g. a Linux box with no
/// Secret Service running, where every keychain write fails.
pub fn keychain_works() -> bool {
    // Two checks sharing an entry would remove it under each other: one at a
    // time here, and a name of its own for the app and each `faro-cli`.
    static PROBING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _probing = PROBING.lock().unwrap_or_else(|e| e.into_inner());
    let probe = probe_purpose();
    let ok = set_secret(&probe, "ok").is_ok()
        && matches!(get_secret(&probe), Ok(Some(v)) if v == "ok");
    delete_secret(&probe);
    ok
}

fn probe_purpose() -> String {
    format!("keychain-probe-{}", std::process::id())
}

/// Linux only: earlier builds kept keychain entries in the kernel keyutils
/// store, which is cleared on reboot; the store is now Secret Service. Copies
/// each entry still in keyutils across, unless Secret Service already holds a
/// (newer) value. Returns true once every entry is handled, so the caller can
/// stop retrying.
#[cfg(target_os = "linux")]
pub fn persist_keyutils_entries(entries: &[(String, String)]) -> bool {
    use keyring::keyutils::KeyutilsCredential;
    let mut all_ok = true;
    for (service, account) in entries {
        let Ok(entry) = keyring::Entry::new(service, account) else {
            all_ok = false;
            continue;
        };
        match entry.get_password() {
            Ok(_) => continue,
            Err(keyring::Error::NoEntry) => {}
            // Secret Service unavailable: try again next launch.
            Err(_) => {
                all_ok = false;
                continue;
            }
        }
        let Ok(old) = KeyutilsCredential::new_with_target(None, service, account) else {
            continue;
        };
        let Ok(value) = keyring::Entry::new_with_credential(Box::new(old)).get_password() else {
            continue;
        };
        if let Err(e) = entry.set_password(&value) {
            eprintln!("keychain: couldn't persist {service}/{account}: {e}");
            all_ok = false;
        }
    }
    all_ok
}

#[cfg(not(target_os = "linux"))]
pub fn persist_keyutils_entries(_entries: &[(String, String)]) -> bool {
    true
}

/// Whether a secret exists for `purpose`. This is the only credential state the
/// frontend gets to see — enough to render a Set/••••/Clear affordance.
pub fn has_secret(purpose: &str) -> bool {
    matches!(get_secret(purpose), Ok(Some(_)))
}

#[cfg(test)]
mod tests {
    use super::*;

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

    /// Round-trips a secret through the real OS keychain. `#[ignore]`d because it
    /// touches the credential store (unavailable on headless CI); run locally
    /// with `cargo test -p faro -- --ignored credentials`.
    #[test]
    #[ignore = "touches the OS keychain"]
    fn secret_roundtrip() {
        let purpose = "faro-credentials-test-key";
        assert!(!has_secret(purpose));
        set_secret(purpose, "sk-test-123").unwrap();
        assert!(has_secret(purpose));
        assert_eq!(get_secret(purpose).unwrap().as_deref(), Some("sk-test-123"));
        // Empty value clears it.
        set_secret(purpose, "").unwrap();
        assert!(!has_secret(purpose));
        assert!(get_secret(purpose).unwrap().is_none());
    }

    /// Connections saved or removed at the same moment don't undo each other.
    #[test]
    #[ignore = "touches the OS keychain"]
    fn changes_at_the_same_moment_all_stick() {
        let purposes: Vec<String> =
            (0..8).map(|i| format!("faro-credentials-test-{}-{i}", std::process::id())).collect();
        let long = "0123456789".repeat(300);
        std::thread::scope(|s| {
            for p in &purposes {
                s.spawn(|| {
                    for _ in 0..3 {
                        delete_secret(p);
                        set_secret(p, &long).unwrap();
                    }
                });
            }
        });
        let kept = purposes.iter().filter(|p| get_secret(p).ok().flatten().as_ref() == Some(&long)).count();
        std::thread::scope(|s| {
            for p in &purposes {
                s.spawn(|| delete_secret(p));
            }
        });
        let left = purposes
            .iter()
            .flat_map(|p| (0..4).map(move |i| if i == 0 { p.clone() } else { chunk_account(p, i) }))
            .filter(|a| raw_entry(SERVICE, a).is_some())
            .count();
        assert_eq!((kept, left), (purposes.len(), 0));
    }

    /// The probe sees a working keychain, also when several run at once, and
    /// leaves no entry.
    #[test]
    #[ignore = "touches the OS keychain"]
    fn keychain_works_and_cleans_up() {
        let all = std::thread::scope(|s| {
            let probes: Vec<_> = (0..4).map(|_| s.spawn(keychain_works)).collect();
            probes.into_iter().all(|p| p.join().unwrap())
        });
        assert!(all);
    }
}
