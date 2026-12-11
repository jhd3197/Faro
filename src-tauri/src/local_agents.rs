//! AI coding agents installed on this computer (Claude Code, Codex, Gemini
//! CLI), and how to start one in a local terminal tab already connected to
//! the Agent Bridge for one connection.
//!
//! The agent runs here, never on the server: it reaches the server only
//! through the bridge's MCP endpoint, so every bridge rule still applies (the
//! connection must be opted in, and requests are approved in Faro).
//!
//! Each connection gets a working folder under the app data dir. The bridge
//! address and this launch's token go into that folder (or the agent's
//! environment), never into the agent's own user-wide settings.

use crate::bridge::BridgeStatus;
use crate::cli_integrations::{self, specs};
use crate::local_shell::LocalShell;
use crate::profiles::ConnectionProfile;
use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use serde_json::json;
use std::path::{Path, PathBuf};

/// The name Faro's MCP server has inside an agent.
const SERVER_NAME: &str = "faro";
/// Where Codex reads the bridge token from.
const TOKEN_ENV: &str = "FARO_BRIDGE_TOKEN";
/// The prefix of a terminal tab's shell id that starts an agent:
/// `agent:<agent id>:<session id>`.
pub const SHELL_PREFIX: &str = "agent:";
/// The setting that holds each agent's own start options: a JSON object of
/// agent id → the options as typed (Settings › AI agents).
pub const START_ARGS_SETTING: &str = "agentStartArgs";

pub struct AgentSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub program: &'static str,
    pub install_url: &'static str,
}

pub const AGENTS: &[AgentSpec] = &[
    AgentSpec {
        id: "claude",
        name: "Claude Code",
        program: "claude",
        install_url: "https://docs.claude.com/en/docs/claude-code/setup",
    },
    AgentSpec {
        id: "codex",
        name: "Codex CLI",
        program: "codex",
        install_url: "https://developers.openai.com/codex/cli",
    },
    AgentSpec {
        id: "gemini",
        name: "Gemini CLI",
        program: "gemini",
        install_url: "https://github.com/google-gemini/gemini-cli",
    },
    AgentSpec {
        id: "kimi",
        name: "Kimi Code",
        program: "kimi",
        install_url: "https://moonshotai.github.io/kimi-code/",
    },
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgent {
    pub id: String,
    pub name: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub install_url: String,
}

fn spec(id: &str) -> Result<&'static AgentSpec> {
    AGENTS.iter().find(|a| a.id == id).ok_or_else(|| anyhow!("Unknown agent: {id}"))
}

/// Folders an agent's own installer uses that may not be on PATH.
fn own_dirs(id: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local").join("bin"));
        if id == "claude" {
            dirs.push(home.join(".claude").join("local"));
        }
        if id == "kimi" {
            dirs.push(home.join(".kimi-code").join("bin"));
        }
    }
    if cfg!(windows) && id == "codex" {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(local).join(r"Programs\OpenAI\Codex\bin"));
        }
    }
    dirs
}

/// The agent's program: `FARO_AGENT_<ID>_PATH` (tests), the search path and
/// the usual package-manager folders, then the installer's own folders.
fn find(spec: &AgentSpec) -> Option<PathBuf> {
    let var = format!("FARO_AGENT_{}_PATH", spec.id.to_ascii_uppercase());
    if let Some(p) = std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from) {
        return p.is_file().then_some(p);
    }
    if let Some(p) = specs::find_on_path(&[spec.program]) {
        return Some(p);
    }
    let names: Vec<String> = if cfg!(windows) {
        vec![format!("{}.exe", spec.program), format!("{}.cmd", spec.program)]
    } else {
        vec![spec.program.to_string()]
    };
    own_dirs(spec.id)
        .iter()
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|c| c.is_file())
}

/// Every agent Faro knows, installed or not, in menu order.
pub fn list() -> Vec<LocalAgent> {
    AGENTS
        .iter()
        .map(|a| {
            let path = find(a);
            LocalAgent {
                id: a.id.to_string(),
                name: a.name.to_string(),
                installed: path.is_some(),
                path: path.map(|p| p.to_string_lossy().into_owned()),
                install_url: a.install_url.to_string(),
            }
        })
        .collect()
}

/// What the installed agent prints for `--help`, so Settings only offers the
/// start options this version has.
pub async fn help(agent_id: &str) -> Result<String> {
    let spec = spec(agent_id)?;
    let Some(path) = find(spec) else {
        bail!("{} isn't installed on this computer", spec.name);
    };
    let ran = cli_integrations::run_at(
        &path,
        spec.name,
        &["--help".to_string()],
        std::time::Duration::from_secs(20),
        256 * 1024,
        &[],
    )
    .await?;
    Ok(ran.both())
}

/// `agent:<agent id>:<session id>` → the two ids.
pub fn parse_shell_id(shell: &str) -> Option<(&str, &str)> {
    let (agent, session) = shell.strip_prefix(SHELL_PREFIX)?.split_once(':')?;
    (!agent.is_empty() && !session.is_empty()).then_some((agent, session))
}

/// Split a line of options the way a shell would: on spaces, with `"…"` and
/// `'…'` keeping spaces together. A backslash is an ordinary character, so
/// Windows paths survive.
pub fn split_args(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut started = false;
    let mut quote: Option<char> = None;
    for c in line.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                started = true;
            }
            None if c.is_whitespace() => {
                if started {
                    out.push(std::mem::take(&mut cur));
                    started = false;
                }
            }
            None => {
                cur.push(c);
                started = true;
            }
        }
    }
    if started {
        out.push(cur);
    }
    out
}

/// The start options saved for `agent_id`, from the raw value of
/// [`START_ARGS_SETTING`]. Nothing saved, or a value Faro can't read, is no
/// options.
pub fn start_args(setting: Option<&str>, agent_id: &str) -> Vec<String> {
    let Some(map) = setting.and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok()) else {
        return Vec::new();
    };
    map.get(agent_id).and_then(|v| v.as_str()).map(split_args).unwrap_or_default()
}

/// What the agent is told about where it is and what it is connected to.
fn briefing(profile: &ConnectionProfile, session_id: &str) -> String {
    let target = if profile.host.is_empty() {
        profile.protocol.clone()
    } else {
        format!("{} at {}", profile.protocol, profile.host)
    };
    format!(
        "Faro started you for one of the user's own connections: \"{name}\" ({target}).\n\
         \n\
         - You run on the user's computer, not on that server. Your own shell and file tools \
         act on this computer, in a scratch folder Faro made for this connection.\n\
         - To work on the server, use the `{server}` MCP tools (faro_context, faro_exec, \
         faro_list_dir, faro_read_file, faro_search, faro_upload, faro_download, ...) with \
         session \"{session}\". Call faro_context first.\n\
         - Nothing is installed on the server and you never see its credentials. Faro may \
         ask the user to approve a request; wait for the answer.\n\
         - Stay on this connection unless the user names another one.\n",
        name = profile.name,
        server = SERVER_NAME,
        session = session_id,
    )
}

/// A folder name made from a profile id: letters, digits, `-` and `_` only.
fn folder_name(profile_id: &str) -> String {
    let name: String = profile_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(80)
        .collect();
    if name.is_empty() { "connection".into() } else { name }
}

/// Write a file only this user should read (it may hold the bridge token).
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    std::fs::write(path, bytes).with_context(|| format!("write {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// A program and where to start it.
#[derive(Debug)]
pub struct Launch {
    pub shell: LocalShell,
    pub cwd: PathBuf,
}

/// Prepare `agent_id` for one connection: write its bridge settings into the
/// connection's working folder under `data_dir` and return what to start.
/// `extra_args` are the person's own start options, added after Faro's.
pub fn prepare(
    agent_id: &str,
    profile: &ConnectionProfile,
    session_id: &str,
    bridge: &BridgeStatus,
    data_dir: &Path,
    extra_args: &[String],
) -> Result<Launch> {
    let spec = spec(agent_id)?;
    let Some(path) = find(spec) else {
        bail!("{} isn't installed on this computer", spec.name);
    };
    let (Some(url), Some(token)) = (bridge.url.as_deref(), bridge.token.as_deref()) else {
        bail!("The Agent Bridge isn't running");
    };
    if !bridge.enabled_sessions.iter().any(|s| s == session_id) {
        bail!("Agent access is off for {}", profile.name);
    }
    let inv = cli_integrations::invocation(&path);
    if inv.batch {
        bail!("{} is a script Faro can't start directly ({})", spec.name, path.display());
    }

    let cwd = data_dir.join("agent-workspaces").join(folder_name(&profile.id));
    std::fs::create_dir_all(&cwd).with_context(|| format!("create {}", cwd.display()))?;
    let mcp_url = format!("{url}/mcp");
    let auth = format!("Bearer {token}");
    let brief = briefing(profile, session_id);

    let mut args: Vec<String> = inv.prefix.iter().map(|a| a.to_string_lossy().into_owned()).collect();
    let mut env = Vec::new();
    match spec.id {
        "claude" => {
            let config = cwd.join("faro-mcp.json");
            let body = json!({ "mcpServers": { SERVER_NAME: {
                "type": "http", "url": mcp_url, "headers": { "Authorization": auth },
            }}});
            write_private(&config, &serde_json::to_vec_pretty(&body)?)?;
            args.push("--mcp-config".into());
            args.push(config.to_string_lossy().into_owned());
            args.push("--append-system-prompt".into());
            args.push(brief);
        }
        "codex" => {
            // TOML values; the token stays in the environment.
            write_private(&cwd.join("AGENTS.md"), brief.as_bytes())?;
            args.push("-c".into());
            args.push(format!("mcp_servers.{SERVER_NAME}.url={}", json!(mcp_url)));
            args.push("-c".into());
            args.push(format!("mcp_servers.{SERVER_NAME}.bearer_token_env_var={}", json!(TOKEN_ENV)));
            env.push((TOKEN_ENV.to_string(), token.to_string()));
        }
        "gemini" => {
            let body = json!({ "mcpServers": { SERVER_NAME: {
                "httpUrl": mcp_url, "headers": { "Authorization": auth },
            }}});
            write_private(&cwd.join(".gemini").join("settings.json"), &serde_json::to_vec_pretty(&body)?)?;
            write_private(&cwd.join("GEMINI.md"), brief.as_bytes())?;
        }
        "kimi" => {
            // Kimi reads `<cwd>/.kimi-code/mcp.json` and takes a bearer token
            // from a named environment variable, so the token stays off disk.
            let body = json!({ "mcpServers": { SERVER_NAME: {
                "url": mcp_url, "bearerTokenEnvVar": TOKEN_ENV,
            }}});
            write_private(&cwd.join(".kimi-code").join("mcp.json"), &serde_json::to_vec_pretty(&body)?)?;
            write_private(&cwd.join("AGENTS.md"), brief.as_bytes())?;
            env.push((TOKEN_ENV.to_string(), token.to_string()));
        }
        other => bail!("Unknown agent: {other}"),
    }
    args.extend(extra_args.iter().cloned());

    Ok(Launch {
        shell: LocalShell {
            id: format!("{SHELL_PREFIX}{}:{session_id}", spec.id),
            name: spec.name.to_string(),
            program: inv.program.to_string_lossy().into_owned(),
            args,
            env,
        },
        cwd,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// `FARO_AGENT_*_PATH` is process-wide.
    static ENV: Mutex<()> = Mutex::new(());

    fn profile() -> ConnectionProfile {
        serde_json::from_value(json!({
            "id": "p/1", "name": "Web 1", "protocol": "sftp", "host": "web1.example.com",
            "port": 22, "username": "deploy", "auth": { "kind": "password" },
        }))
        .expect("a test profile")
    }

    fn bridge(sessions: &[&str]) -> BridgeStatus {
        BridgeStatus {
            running: true,
            enabled: true,
            url: Some("http://127.0.0.1:4321".into()),
            port: Some(4321),
            configured_port: 4321,
            port_conflict: None,
            token: Some("secret-token".into()),
            enabled_sessions: sessions.iter().map(|s| s.to_string()).collect(),
            policy: Default::default(),
            enabled_profiles: Vec::new(),
            profile_access: Default::default(),
            direct_cli: false,
        }
    }

    /// A scratch folder, removed when the test ends.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("faro-local-agents-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A stand-in program file for agent `id`, selected through the env var.
    fn fake(dir: &Path, id: &str) -> PathBuf {
        let p = dir.join(if cfg!(windows) { format!("{id}.exe") } else { id.to_string() });
        std::fs::write(&p, b"").unwrap();
        std::env::set_var(format!("FARO_AGENT_{}_PATH", id.to_ascii_uppercase()), &p);
        p
    }

    #[test]
    fn shell_ids_parse() {
        assert_eq!(parse_shell_id("agent:claude:abc-1"), Some(("claude", "abc-1")));
        assert_eq!(parse_shell_id("agent:claude:"), None);
        assert_eq!(parse_shell_id("pwsh"), None);
        assert_eq!(parse_shell_id("wsl:Ubuntu"), None);
    }

    #[test]
    fn options_split_like_a_shell() {
        assert_eq!(split_args("  --dangerously-skip-permissions  "), ["--dangerously-skip-permissions"]);
        assert_eq!(split_args("--model opus -c"), ["--model", "opus", "-c"]);
        assert_eq!(split_args(r#"--add-dir "C:\My Files\x" 'a b'"#), ["--add-dir", r"C:\My Files\x", "a b"]);
        assert_eq!(split_args(r#"--name="two words" """#), ["--name=two words", ""]);
        assert!(split_args("   ").is_empty());
    }

    #[test]
    fn start_options_come_from_the_setting() {
        let raw = r#"{"claude":"--dangerously-skip-permissions --model opus","codex":""}"#;
        assert_eq!(start_args(Some(raw), "claude"), ["--dangerously-skip-permissions", "--model", "opus"]);
        assert!(start_args(Some(raw), "codex").is_empty());
        assert!(start_args(Some(raw), "gemini").is_empty());
        assert!(start_args(Some("not json"), "claude").is_empty());
        assert!(start_args(None, "claude").is_empty());
    }

    #[test]
    fn start_options_go_after_faros_own() {
        let _g = ENV.lock().unwrap();
        let tmp = Scratch::new();
        fake(tmp.path(), "claude");
        let extra = ["--dangerously-skip-permissions".to_string()];
        let launch = prepare("claude", &profile(), "s1", &bridge(&["s1"]), tmp.path(), &extra).unwrap();
        assert_eq!(launch.shell.args[0], "--mcp-config");
        assert_eq!(launch.shell.args[2], "--append-system-prompt");
        assert_eq!(launch.shell.args[4..], extra);
    }

    #[test]
    fn claude_gets_a_config_file_and_no_token_in_argv() {
        let _g = ENV.lock().unwrap();
        let tmp = Scratch::new();
        let exe = fake(tmp.path(), "claude");
        let launch = prepare("claude", &profile(), "s1", &bridge(&["s1"]), tmp.path(), &[]).unwrap();
        assert_eq!(launch.shell.program, exe.to_string_lossy());
        assert_eq!(launch.cwd, tmp.path().join("agent-workspaces").join("p_1"));
        assert!(launch.shell.args.iter().all(|a| !a.contains("secret-token")));
        let config = &launch.shell.args[1];
        let body: serde_json::Value = serde_json::from_slice(&std::fs::read(config).unwrap()).unwrap();
        assert_eq!(body["mcpServers"]["faro"]["url"], "http://127.0.0.1:4321/mcp");
        assert_eq!(body["mcpServers"]["faro"]["headers"]["Authorization"], "Bearer secret-token");
        assert!(launch.shell.args[3].contains("\"Web 1\"") && launch.shell.args[3].contains("\"s1\""));
    }

    #[test]
    fn codex_gets_the_token_through_the_environment() {
        let _g = ENV.lock().unwrap();
        let tmp = Scratch::new();
        fake(tmp.path(), "codex");
        let launch = prepare("codex", &profile(), "s1", &bridge(&["s1"]), tmp.path(), &[]).unwrap();
        assert_eq!(
            launch.shell.args,
            [
                "-c",
                "mcp_servers.faro.url=\"http://127.0.0.1:4321/mcp\"",
                "-c",
                "mcp_servers.faro.bearer_token_env_var=\"FARO_BRIDGE_TOKEN\"",
            ]
        );
        assert_eq!(launch.shell.env, [("FARO_BRIDGE_TOKEN".to_string(), "secret-token".to_string())]);
        assert!(launch.cwd.join("AGENTS.md").is_file());
    }

    #[test]
    fn gemini_gets_project_settings() {
        let _g = ENV.lock().unwrap();
        let tmp = Scratch::new();
        fake(tmp.path(), "gemini");
        let launch = prepare("gemini", &profile(), "s1", &bridge(&["s1"]), tmp.path(), &[]).unwrap();
        assert!(launch.shell.args.is_empty());
        let body: serde_json::Value =
            serde_json::from_slice(&std::fs::read(launch.cwd.join(".gemini/settings.json")).unwrap()).unwrap();
        assert_eq!(body["mcpServers"]["faro"]["httpUrl"], "http://127.0.0.1:4321/mcp");
        assert!(launch.cwd.join("GEMINI.md").is_file());
    }

    #[test]
    fn kimi_gets_a_project_file_and_the_token_through_the_environment() {
        let _g = ENV.lock().unwrap();
        let tmp = Scratch::new();
        fake(tmp.path(), "kimi");
        let launch = prepare("kimi", &profile(), "s1", &bridge(&["s1"]), tmp.path(), &[]).unwrap();
        assert!(launch.shell.args.is_empty());
        let raw = std::fs::read_to_string(launch.cwd.join(".kimi-code/mcp.json")).unwrap();
        assert!(!raw.contains("secret-token"), "the token is not written to disk");
        let body: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(body["mcpServers"]["faro"]["url"], "http://127.0.0.1:4321/mcp");
        assert_eq!(body["mcpServers"]["faro"]["bearerTokenEnvVar"], "FARO_BRIDGE_TOKEN");
        assert_eq!(launch.shell.env, [("FARO_BRIDGE_TOKEN".to_string(), "secret-token".to_string())]);
        assert!(launch.cwd.join("AGENTS.md").is_file());
    }

    #[test]
    fn refuses_without_the_bridge_or_access() {
        let _g = ENV.lock().unwrap();
        let tmp = Scratch::new();
        fake(tmp.path(), "claude");
        let e = prepare("claude", &profile(), "s1", &bridge(&[]), tmp.path(), &[]).unwrap_err();
        assert_eq!(e.to_string(), "Agent access is off for Web 1");
        let mut off = bridge(&["s1"]);
        off.url = None;
        off.token = None;
        let e = prepare("claude", &profile(), "s1", &off, tmp.path(), &[]).unwrap_err();
        assert_eq!(e.to_string(), "The Agent Bridge isn't running");
        std::env::set_var("FARO_AGENT_CLAUDE_PATH", tmp.path().join("gone"));
        let e = prepare("claude", &profile(), "s1", &bridge(&["s1"]), tmp.path(), &[]).unwrap_err();
        assert_eq!(e.to_string(), "Claude Code isn't installed on this computer");
    }
}
