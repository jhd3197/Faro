//! Connection checks use the real route and trust prompts. Reports contain
//! controlled descriptions only: never backend error strings, hosts or secrets.
use crate::profiles::{ConnectionProfile, JumpVia};
use crate::session::{dynamics, hubspot, shopify, wordpress, Session};
use serde::Serialize;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Only accepted by diagnose_connection. Keep the editor's draft separate
/// from saved profiles, reports, and the sessions used for real transfers.
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DiagnosticCredential {
    ApiKey { value: String },
    DynamicsDelegated,
}

fn diagnostic_secret(
    protocol: &str,
    credential: Option<DiagnosticCredential>,
    saved: impl FnOnce() -> anyhow::Result<Option<String>>,
) -> anyhow::Result<Option<String>> {
    match credential {
        None => saved(),
        Some(DiagnosticCredential::ApiKey { value }) if !value.trim().is_empty() => Ok(Some(value)),
        // Ignore an existing client credential without clearing it from the keychain.
        Some(DiagnosticCredential::DynamicsDelegated) if protocol == "dynamics" => Ok(None),
        Some(_) => anyhow::bail!("Invalid diagnostic credential for this connection"),
    }
}

/// The four API-backed providers can test a draft without registering a live
/// session. Other protocols use the usual prompt handling and need disconnect.
async fn open_destination(
    profile: ConnectionProfile,
    credential: Option<DiagnosticCredential>,
    app: tauri::AppHandle,
    state: &crate::AppState,
) -> anyhow::Result<(Arc<Session>, Option<String>)> {
    let secret = |key: fn(&str) -> String| {
        diagnostic_secret(&profile.protocol, credential, || {
            crate::credentials::get_secret(&key(&profile.id))
        })
    };
    let session = match profile.protocol.as_str() {
        "shopify" => Session::Shopify(Arc::new(
            shopify::connect_with_secret(&profile, secret(shopify::credential_key)?).await?,
        )),
        "hubspot" => Session::HubSpot(Arc::new(
            hubspot::connect_with_secret(&profile, secret(hubspot::credential_key)?).await?,
        )),
        "wordpress" => Session::WordPress(Arc::new(
            wordpress::connect_with_secret(&profile, secret(wordpress::credential_key)?).await?,
        )),
        "dynamics" => Session::Dynamics(Arc::new(
            dynamics::connect_with_secret(&profile, secret(dynamics::credential_key)?, true).await?,
        )),
        _ => {
            let id = state.sessions.connect(profile, app).await?;
            let session = state.sessions.get(&id).await
                .ok_or_else(|| anyhow::anyhow!("connection closed"))?;
            return Ok((session, Some(id)));
        }
    };
    Ok((Arc::new(session), None))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticStep {
    label: String,
    ok: bool,
    detail: String,
    elapsed_ms: u64,
}

#[derive(Debug, Default, Serialize)]
pub struct DiagnosticReport {
    pub ok: bool,
    steps: Vec<DiagnosticStep>,
}

impl DiagnosticReport {
    fn record(&mut self, label: &str, started: Instant, result: anyhow::Result<()>) -> bool {
        let ok = result.is_ok();
        let detail = match result {
            Ok(()) => "Passed".into(),
            Err(e) => guidance(&format!("{e:#}")),
        };
        self.steps.push(DiagnosticStep {
            label: label.into(),
            ok,
            detail,
            elapsed_ms: started.elapsed().as_millis() as u64,
        });
        ok
    }

    /// A step whose outcome and wording Faro decides itself (no error text).
    fn record_plain(&mut self, label: &str, started: Instant, ok: bool, detail: &str) -> bool {
        self.steps.push(DiagnosticStep {
            label: label.into(),
            ok,
            detail: detail.into(),
            elapsed_ms: started.elapsed().as_millis() as u64,
        });
        ok
    }
}

/// Through Cloudflare: is cloudflared there, and is the Access sign-in good?
/// Returns false when connecting would only fail on one of these.
async fn cloudflare_steps(report: &mut DiagnosticReport, profile: &ConnectionProfile) -> bool {
    let Ok(hostname) = crate::cf_setup::access_hostname(profile) else {
        return true;
    };
    let started = Instant::now();
    let bin = match crate::proxy_command::resolve_cloudflared() {
        Ok(bin) => {
            report.record_plain("cloudflared", started, true, "Passed");
            bin
        }
        Err(_) => {
            return report.record_plain(
                "cloudflared",
                started,
                false,
                "cloudflared isn't installed. Install it from Settings › Cloudflare, or open the connection and Faro offers to.",
            )
        }
    };
    let started = Instant::now();
    let status = crate::cloudflared::access_status(&bin, &hostname).await;
    use crate::cloudflared::AccessState;
    match status.state {
        AccessState::LoggedIn | AccessState::NotProtected => {
            report.record_plain("Cloudflare sign-in", started, true, "Passed")
        }
        AccessState::Expired => report.record_plain(
            "Cloudflare sign-in",
            started,
            false,
            "Your Cloudflare sign-in has expired. Log in again from the connection's editor or by connecting.",
        ),
        AccessState::LoggedOut => report.record_plain(
            "Cloudflare sign-in",
            started,
            false,
            "You aren't signed in to Cloudflare for this server. Connecting opens the sign-in in your browser.",
        ),
        AccessState::Unknown => report.record_plain(
            "Cloudflare sign-in",
            started,
            false,
            "Faro couldn't check the Cloudflare sign-in. Check that the server address is the Access hostname.",
        ),
    }
}

fn guidance(message: &str) -> String {
    use crate::error::{classify_message, ErrorKind};
    let lower = message.to_lowercase();
    // ssh_cert's refusal for a Cloudflare certificate: the fix is on the server.
    if lower.contains("cloudflare issued a certificate") || lower.contains("refused the cloudflare certificate") {
        return "The server didn't accept your Cloudflare sign-in for this user. Its admin can add you to the people allowed to log in as it, or let anyone your Access policy allows log in.".into();
    }
    if [
        "host key",
        "host-key",
        "fingerprint",
        "certificate",
        "untrusted",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        return "Server identity could not be verified. Compare its fingerprint or certificate with your administrator before changing trust settings.".into();
    }
    match classify_message(message) {
        ErrorKind::Auth => "Sign-in failed. Check the username, credential source, key, and any required second factor.",
        ErrorKind::Permission => "Access was denied. Check the account's permissions for this operation.",
        ErrorKind::NotFound => "The requested location was not found. Check the starting folder or resource.",
        ErrorKind::Timeout => "The check timed out. Check the route, firewall, service availability, and configured timeout.",
        ErrorKind::Network => "The network connection failed. Check the address, port, DNS, proxy, and gateway route.",
        ErrorKind::Unsupported => "This connection does not support the requested check. Review its protocol and configuration.",
        ErrorKind::Conflict => "The current connection settings conflict. Review the selected route and saved profile.",
        ErrorKind::Other => "The check failed. Review the connection settings and local Faro logs; logs may contain private endpoint details.",
    }.into()
}

fn gateways(
    profile: &ConnectionProfile,
    out: &mut Vec<ConnectionProfile>,
    depth: usize,
) -> anyhow::Result<()> {
    match &profile.jump_via {
        Some(JumpVia::Broken(_)) => anyhow::bail!("conflict in saved gateway route"),
        Some(JumpVia::Profile(gateway)) => {
            anyhow::ensure!(
                depth < crate::profiles::MAX_JUMP_HOPS,
                "conflict: gateway chain too long"
            );
            gateways(gateway, out, depth + 1)?;
            out.push((**gateway).clone());
        }
        None => {
            if let Some(host) = profile.jump_host.as_ref().filter(|s| !s.is_empty()) {
                let mut gateway = profile.clone();
                gateway.host = host.clone();
                gateway.port = profile.jump_port.unwrap_or(22);
                gateway.username = profile
                    .jump_username
                    .clone()
                    .unwrap_or_else(|| profile.username.clone());
                gateway.jump_host = None;
                gateway.jump_profile = None;
                gateway.default_remote_path = None;
                out.push(gateway);
            }
        }
    }
    Ok(())
}

pub async fn run(
    profile: ConnectionProfile,
    credential: Option<DiagnosticCredential>,
    app: tauri::AppHandle,
    state: &crate::AppState,
) -> DiagnosticReport {
    let mut report = DiagnosticReport::default();
    let profile = state.profiles.with_jump_resolved(profile).await;
    let mut hops = Vec::new();
    if !report.record(
        "Gateway configuration",
        Instant::now(),
        gateways(&profile, &mut hops, 0),
    ) {
        return report;
    }
    if !cloudflare_steps(&mut report, &profile).await {
        return report;
    }
    let first = hops.first().unwrap_or(&profile);
    // Probe only endpoints whose first hop is direct. A direct probe of a
    // proxied/private destination would produce a misleading failure.
    if first.agent_relay.is_none() && first.proxy.is_none()
        && first.proxy_command.is_none()
        && matches!(
            first.protocol.as_str(),
            "sftp" | "ssh" | "" | "ftp" | "ftps" | "faro-agent"
        )
    {
        let started = Instant::now();
        let addresses = tokio::time::timeout(
            Duration::from_secs(10),
            tokio::net::lookup_host((first.host.as_str(), first.port)),
        )
        .await;
        let addresses: anyhow::Result<Vec<_>> = match addresses {
            Ok(Ok(a)) => {
                let a: Vec<_> = a.collect();
                if a.is_empty() {
                    Err(anyhow::anyhow!("DNS network lookup returned no addresses"))
                } else {
                    Ok(a)
                }
            }
            Ok(Err(e)) => Err(e.into()),
            Err(_) => Err(anyhow::anyhow!("DNS timeout")),
        };
        let resolved = addresses.as_ref().map(|a| !a.is_empty()).unwrap_or(false);
        if !report.record(
            "First-hop DNS",
            started,
            addresses
                .as_ref()
                .map(|_| ())
                .map_err(|e| anyhow::anyhow!("{e}")),
        ) || !resolved
        {
            return report;
        }
        let started = Instant::now();
        let addresses = addresses.unwrap();
        let tcp = tokio::time::timeout(
            Duration::from_secs(10),
            tokio::net::TcpStream::connect(addresses.as_slice()),
        )
        .await;
        if !report.record(
            "First-hop TCP",
            started,
            match tcp {
                Ok(Ok(_)) => Ok(()),
                Ok(Err(e)) => Err(e.into()),
                Err(_) => Err(anyhow::anyhow!("TCP timeout")),
            },
        ) {
            return report;
        }
    }
    for (index, hop) in hops.into_iter().enumerate() {
        let started = Instant::now();
        let result = state.sessions.connect(hop, app.clone()).await;
        let result = match result {
            Ok(id) => state.sessions.disconnect(&id).await,
            Err(e) => Err(e),
        };
        if !report.record(
            &format!("Gateway {} connection and sign-in", index + 1),
            started,
            result,
        ) {
            return report;
        }
    }
    let started = Instant::now();
    let requested_path = profile.default_remote_path.clone();
    let connected = open_destination(profile, credential, app, state).await;
    let (session, registered_id) = match connected {
        Ok(connection) => {
            report.record("Destination connection and sign-in", started, Ok(()));
            connection
        }
        Err(e) => {
            report.record("Destination connection and sign-in", started, Err(e));
            return report;
        }
    };
    let started = Instant::now();
    let path = requested_path.unwrap_or_else(|| match session.as_ref() {
        Session::Agent(agent) => agent.system_info.home_dir.clone(),
        _ if matches!(session.protocol(), "sftp" | "ssh" | "") => ".".into(),
        _ => "/".into(),
    });
    let result = match tokio::time::timeout(
        Duration::from_secs(30),
        crate::commands::fs_for_session(&session).list_dir(&path),
    )
    .await
    {
        Ok(result) => result.map(|_| ()),
        Err(_) => Err(anyhow::anyhow!("folder access timeout")),
    };
    report.ok = report.record("Starting folder access", started, result);
    if let Some(id) = registered_id {
        let _ = state.sessions.disconnect(&id).await;
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn draft_keys_and_delegated_mode_never_touch_the_saved_api_key() {
        for protocol in ["shopify", "wordpress", "hubspot", "dynamics"] {
            let draft = serde_json::from_str(r#"{"kind":"apiKey","value":"draft"}"#).unwrap();
            let key = diagnostic_secret(protocol, Some(draft), || panic!("read saved key")).unwrap();
            assert_eq!(key.as_deref(), Some("draft"));
            let unchanged = diagnostic_secret(protocol, None, || Ok(Some("saved".into()))).unwrap();
            assert_eq!(unchanged.as_deref(), Some("saved"));
        }
        let delegated = serde_json::from_str(r#"{"kind":"dynamicsDelegated"}"#).unwrap();
        let key = diagnostic_secret("dynamics", Some(delegated), || panic!("read client key")).unwrap();
        assert!(key.is_none());
        let empty = DiagnosticCredential::ApiKey { value: String::new() };
        assert!(diagnostic_secret("dynamics", Some(empty), || panic!("read client key")).is_err());
    }

    #[test]
    fn diagnostics_never_copy_private_error_details() {
        for error in [
            "authentication failed password=secret on private.example",
            "host key changed for private.example",
            "timeout token=secret",
            "unknown private.example secret",
        ] {
            let advice = guidance(error);
            assert!(!advice.contains("secret"));
            assert!(!advice.contains("private.example"));
        }
    }
    #[test]
    fn a_refused_cloudflare_certificate_points_at_the_server() {
        let advice = guidance(
            "Cloudflare issued a certificate for `jane.doe`, but the server refused it for user `deploy`.",
        );
        assert!(advice.contains("didn't accept your Cloudflare sign-in"));
        assert!(advice.contains("add you to the people allowed"));
        assert!(!advice.contains("jane.doe"));
        assert!(!advice.contains("deploy"));
    }
    #[test]
    fn diagnostics_preserve_failed_step_without_claiming_success() {
        let mut report = DiagnosticReport::default();
        assert!(!report.record(
            "Sign-in",
            Instant::now(),
            Err(anyhow::anyhow!("authentication failed"))
        ));
        assert!(!report.ok);
        assert!(!report.steps[0].ok);
    }
}
