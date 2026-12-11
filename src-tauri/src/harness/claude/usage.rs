//! Zero-token Claude Code account usage reading via Claude Code's own OAuth token.

use std::path::PathBuf;

/// The account's limits as Claude Code's own `/usage` reads them: one request to Anthropic with the sign-in Claude Code
/// already holds. It spends no tokens and starts no process, and is current even when no session has run lately.
/// `Err` when there is no sign-in to use or the answer is unreadable.
pub fn live_limits() -> Result<crate::store::UsageLimits, String> {
    let token = access_token().ok_or("no Claude Code sign-in to read the usage with")?;
    static AGENT: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    let agent = AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(std::time::Duration::from_secs(10)))
            .build()
            .into()
    });
    let mut response = agent
        .get("https://api.anthropic.com/api/oauth/usage")
        .header("Authorization", &format!("Bearer {token}"))
        .header("anthropic-beta", "oauth-2025-04-20")
        // Anthropic answers this endpoint only for Claude Code's own client name; m4code reads it on Claude Code's sign-in.
        .header("User-Agent", "claude-code/2.1.0 (m4code)")
        .call()
        .map_err(|e| format!("could not reach Anthropic: {e}"))?;
    let status = response.status();
    let body = response.body_mut().read_to_string().map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("Anthropic answered {status}"));
    }
    parse_live(&body, crate::store::now()).ok_or_else(|| "unreadable usage answer".into())
}

/// `{"five_hour": {"utilization": 37.0, "resets_at": "…"}, "seven_day": {…}}`: utilization is a percentage.
fn parse_live(body: &str, seen_at: i64) -> Option<crate::store::UsageLimits> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let window = |key: &str| {
        let window = value.get(key)?;
        let utilization = window["utilization"].as_f64()?;
        Some(crate::store::RateLimit {
            utilization: Some((utilization / 100.0).clamp(0.0, 1.0) as f32),
            resets_at: window["resets_at"].as_str().and_then(crate::harness::limits::parse_rfc3339),
            seen_at,
        })
    };
    let limits = crate::store::UsageLimits { five_hour: window("five_hour"), seven_day: window("seven_day") };
    (limits.five_hour.is_some() || limits.seven_day.is_some()).then_some(limits)
}

/// The OAuth token Claude Code signed in with: its credentials file, or on macOS the keychain item it uses there.
fn access_token() -> Option<String> {
    let from = |text: &str| {
        let value: serde_json::Value = serde_json::from_str(text).ok()?;
        value["claudeAiOauth"]["accessToken"].as_str().filter(|token| !token.is_empty()).map(String::from)
    };
    let config = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| crate::platform::home_dir().map(|home| home.join(".claude")));
    if let Some(token) = config.and_then(|dir| std::fs::read_to_string(dir.join(".credentials.json")).ok()).and_then(|text| from(&text)) {
        return Some(token);
    }
    if cfg!(target_os = "macos") {
        let output = std::process::Command::new("security")
            .args(["find-generic-password", "-s", "Claude Code-credentials", "-w"])
            .output()
            .ok()?;
        return output.status.success().then(|| from(String::from_utf8_lossy(&output.stdout).trim())).flatten();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_live_usage_answer() {
        let body = r#"{"five_hour":{"utilization":37.0,"resets_at":"2026-12-09T18:00:00.000000+00:00"},"seven_day":{"utilization":81.5,"resets_at":null},"seven_day_opus":null}"#;
        let limits = parse_live(body, 42).unwrap();
        let five = limits.five_hour.unwrap();
        assert_eq!(five.utilization, Some(0.37));
        assert_eq!(five.resets_at, crate::harness::limits::parse_rfc3339("2026-12-09T18:00:00Z"));
        assert_eq!(five.seen_at, 42);
        assert_eq!(limits.seven_day.unwrap().utilization, Some(0.815));
        assert!(parse_live(r#"{"error":"nope"}"#, 42).is_none());
    }
}
