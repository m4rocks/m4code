//! Finds this computer's tailnet address and points Tailscale Serve at the local mobile server.
use std::{path::PathBuf, process::Command};
use serde_json::Value;

/// The HTTPS port Serve listens on. A port of its own leaves any existing Serve setup on 443 alone.
pub const SERVE_PORT: u16 = super::PORT;

/// The Tailscale CLI: on PATH, or where the macOS and Windows apps install it.
fn cli() -> Result<PathBuf, String> {
    if let Ok(path) = which::which("tailscale") { return Ok(path); }
    let bundled = [
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        r"C:\Program Files\Tailscale\tailscale.exe",
    ];
    bundled.iter().map(PathBuf::from).find(|p| p.is_file())
        .ok_or_else(|| "Tailscale is not installed. Install it on this computer and your phone, sign both in to the same tailnet, then try again.".into())
}

fn run(cli: &PathBuf, args: &[&str]) -> Result<(bool, String), String> {
    let mut command = Command::new(cli);
    command.args(args);
    crate::platform::no_window(&mut command);
    let out = command.output().map_err(|e| format!("Could not run Tailscale: {e}"))?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    Ok((out.status.success(), text))
}

/// The `https://name.tailnet.ts.net` origin of this computer, from `tailscale status --json`.
fn origin(status: &Value) -> Result<String, String> {
    match status["BackendState"].as_str() {
        Some("Running") => {}
        Some("NeedsLogin" | "NeedsMachineAuth") => return Err("Sign in to Tailscale on this computer, then try again.".into()),
        _ => return Err("Tailscale is not connected on this computer. Connect it, then try again.".into()),
    }
    let name = status["Self"]["DNSName"].as_str().unwrap_or_default().trim_end_matches('.');
    if name.is_empty() { return Err("Tailscale did not report a name for this computer. Turn on MagicDNS for your tailnet, then try again.".into()); }
    if !status["CertDomains"].as_array().is_some_and(|d| !d.is_empty()) {
        return Err("Turn on HTTPS certificates for your tailnet in the Tailscale admin console (DNS → HTTPS Certificates), then try again.".into());
    }
    Ok(format!("https://{name}:{SERVE_PORT}"))
}

/// Whether `tailscale serve status --json` proxies `host:port` to the local server.
fn serves(config: &Value, host: &str) -> bool {
    config["Web"][format!("{host}:{SERVE_PORT}")]["Handlers"]["/"]["Proxy"].as_str()
        .is_some_and(|proxy| proxy.trim_end_matches('/') == format!("http://127.0.0.1:{}", super::PORT))
}

/// An online peer on the same user's tailnet that may be running an m4code host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Peer {
    pub dns_name: String,
    pub host_name: String,
    pub origin: String,
    pub online: bool,
}

/// The Tailscale login name of this machine's user (`Self.UserID -> User[uid].LoginName`).
pub fn identity(status: &Value) -> Option<String> {
    let uid = status["Self"]["UserID"].as_u64()?.to_string();
    let login = status["User"][&uid]["LoginName"].as_str()?.trim();
    (!login.is_empty()).then(|| login.to_string())
}

/// The short machine name of this computer on the tailnet.
pub fn machine_name(status: &Value) -> Option<String> {
    let name = status["Self"]["HostName"]
        .as_str()
        .or_else(|| status["Self"]["DNSName"].as_str().and_then(|d| d.split('.').next()))?
        .trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// Other machines on the same tailnet belonging to the same user.
pub fn peers(status: &Value) -> Vec<Peer> {
    let Some(my_uid) = status["Self"]["UserID"].as_u64() else { return Vec::new() };
    let self_dns = status["Self"]["DNSName"].as_str().unwrap_or_default().trim_end_matches('.');
    let Some(map) = status["Peer"].as_object() else { return Vec::new() };
    let mut out = Vec::new();
    for peer in map.values() {
        if peer["UserID"].as_u64() != Some(my_uid) { continue; }
        let dns_name = peer["DNSName"].as_str().unwrap_or_default().trim_end_matches('.');
        if dns_name.is_empty() || dns_name == self_dns { continue; }
        let host_name = peer["HostName"].as_str().unwrap_or(dns_name).trim().to_string();
        let online = peer["Online"].as_bool().unwrap_or(false);
        out.push(Peer {
            dns_name: dns_name.to_string(),
            host_name,
            origin: format!("https://{dns_name}:{SERVE_PORT}"),
            online,
        });
    }
    out.sort_by(|a, b| a.host_name.cmp(&b.host_name));
    out
}

pub struct Discovery {
    pub login: Option<String>,
    pub machine: Option<String>,
    pub peers: Vec<Peer>,
}

/// Read `tailscale status --json` once and return `(login, machine_name, peers)`. Blocks on the CLI.
pub fn discover() -> Result<Discovery, String> {
    let cli = cli()?;
    let (ok, text) = run(&cli, &["status", "--json"])?;
    let status: Value = serde_json::from_str(&text)
        .map_err(|_| if ok { "Tailscale returned an unreadable status.".to_string() } else { "Tailscale is not running on this computer.".into() })?;
    Ok(Discovery { login: identity(&status), machine: machine_name(&status), peers: peers(&status) })
}

/// Detect the address and turn Serve on. Blocks on the CLI, so call it off the main thread.
pub fn setup() -> Result<String, String> {
    let cli = cli()?;
    let (ok, text) = run(&cli, &["status", "--json"])?;
    let status: Value = serde_json::from_str(&text).map_err(|_| if ok { "Tailscale returned an unreadable status.".to_string() } else { "Tailscale is not running on this computer. Start it, then try again.".into() })?;
    let origin = origin(&status)?;
    let host = origin.trim_start_matches("https://").rsplit_once(':').map_or("", |(h, _)| h).to_string();
    let current = || run(&cli, &["serve", "status", "--json"]).ok().and_then(|(_, t)| serde_json::from_str::<Value>(&t).ok()).unwrap_or_default();
    if serves(&current(), &host) { return Ok(origin); }
    let port = format!("--https={SERVE_PORT}");
    let target = format!("http://127.0.0.1:{}", super::PORT);
    let (_, text) = run(&cli, &["serve", "--bg", "--yes", &port, &target])?;
    // The CLI can exit 0 after refusing, so check what Serve actually has.
    if serves(&current(), &host) { return Ok(origin); }
    if text.contains("Access denied") {
        return Err("Tailscale needs permission to set up Serve. Run `sudo tailscale set --operator=$USER` once in a terminal, then try again.".into());
    }
    let detail = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("no details");
    Err(format!("Tailscale Serve could not be set up: {detail}"))
}

/// Turn off the Serve entry `setup` made. Blocks on the CLI.
pub fn teardown() {
    if let Ok(cli) = cli() { let _ = run(&cli, &["serve", &format!("--https={SERVE_PORT}"), "off"]); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn origin_needs_a_connected_tailnet_with_https() {
        let status = |state: &str, certs: Value| json!({"BackendState": state, "Self": {"DNSName": "box.tail1.ts.net."}, "CertDomains": certs});
        assert_eq!(origin(&status("Running", json!(["box.tail1.ts.net"]))).unwrap(), format!("https://box.tail1.ts.net:{SERVE_PORT}"));
        assert!(origin(&status("Running", Value::Null)).unwrap_err().contains("HTTPS certificates"));
        assert!(origin(&status("NeedsLogin", json!(["box.tail1.ts.net"]))).unwrap_err().contains("Sign in"));
        assert!(origin(&status("Stopped", json!(["box.tail1.ts.net"]))).unwrap_err().contains("not connected"));
    }

    #[test]
    fn serve_status_must_proxy_to_the_local_server() {
        let config = |proxy: &str| json!({"Web": {format!("box.ts.net:{SERVE_PORT}"): {"Handlers": {"/": {"Proxy": proxy}}}}});
        assert!(serves(&config(&format!("http://127.0.0.1:{}", crate::remote::PORT)), "box.ts.net"));
        assert!(!serves(&config("http://127.0.0.1:3000"), "box.ts.net"));
        assert!(!serves(&json!({}), "box.ts.net"));
    }

    #[test]
    fn identity_and_peers_filter_to_the_same_user() {
        let status = json!({
            "Self": { "UserID": 42, "HostName": "macbook", "DNSName": "macbook.tail1.ts.net." },
            "User": { "42": { "LoginName": "m4@example.com" }, "99": { "LoginName": "other@example.com" } },
            "Peer": {
                "a": { "UserID": 42, "HostName": "desktop", "DNSName": "desktop.tail1.ts.net.", "Online": true },
                "b": { "UserID": 99, "HostName": "friend", "DNSName": "friend.tail1.ts.net.", "Online": true },
                "c": { "UserID": 42, "HostName": "asleep", "DNSName": "asleep.tail1.ts.net.", "Online": false }
            }
        });
        assert_eq!(identity(&status).as_deref(), Some("m4@example.com"));
        assert_eq!(machine_name(&status).as_deref(), Some("macbook"));
        let found = peers(&status);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].host_name, "asleep");
        assert!(!found[0].online);
        assert_eq!(found[1].host_name, "desktop");
        assert!(found[1].online);
        assert_eq!(found[1].origin, format!("https://desktop.tail1.ts.net:{SERVE_PORT}"));
    }
}
