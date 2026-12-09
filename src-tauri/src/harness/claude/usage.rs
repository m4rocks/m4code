//! Zero-token usage and status data, reported by the per-process mod (`mod/hooks/register.js`).
//!
//! Every Claude session is started with `--plugin-dir` and `M4CODE_USAGE_DIR`; the mod runs inside Claude Code
//! and, on each `session.measure` (context fill, 5-hour / 7-day limits), `config.set` and `command.run`, writes
//! one small JSON file per Claude session into that directory. Nothing is sent anywhere and no tokens are spent.
//! m4code reads the files back here. Nothing is written to the user's Claude Code config.

use std::path::{Path, PathBuf};

/// Env var holding the directory the mod writes its snapshot into.
pub const USAGE_DIR_ENV: &str = "M4CODE_USAGE_DIR";

/// Env var holding the file m4code writes settings requests into for the mod to apply.
pub const CTL_ENV: &str = "M4CODE_CTL_FILE";

pub fn ctl_dir() -> PathBuf {
    crate::datadir::data_dir().join("ctl")
}

/// The request file of one session, named by m4code's own record id (which survives `/clear`).
pub fn ctl_file(record_id: &str) -> PathBuf {
    ctl_dir().join(format!("{}.json", crate::datadir::safe_file_stem(record_id)))
}

/// Ask the mod of a running session to change a setting: `auto_compact` or `precompute_compact` (bool), `advisor` (a
/// model name or `off`), or `prompt` (a message for the session to send once it is idle).
/// The file keeps the latest few commands, each with a number that only goes up, so none is lost if two come within
/// the mod's one-second look and none is applied twice.
pub fn send_ctl(file: &Path, key: &str, value: serde_json::Value) {
    let mut cmds: Vec<serde_json::Value> = std::fs::read_to_string(file)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v["cmds"].as_array().cloned())
        .unwrap_or_default();
    let last = cmds.iter().filter_map(|c| c["seq"].as_i64()).max().unwrap_or(0);
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    cmds.push(serde_json::json!({ "seq": ms.max(last + 1), "key": key, "value": value }));
    let keep = cmds.len().saturating_sub(8);
    cmds.drain(..keep);
    let _ = crate::datadir::write_atomic(file, &serde_json::json!({ "cmds": cmds }).to_string());
}

/// What the mod reports (no paths, no costs, no prompts).
pub type Snapshot = crate::harness::SessionReport;

pub fn snapshot_dir() -> PathBuf {
    crate::datadir::data_dir().join("usage")
}

/// All snapshots currently on disk (tolerant: unreadable or half-written files are skipped).
pub fn read_snapshots(dir: &Path) -> Vec<Snapshot> {
    let Ok(entries) = std::fs::read_dir(dir) else { return vec![] };
    entries
        .flatten()
        .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("json"))
        .filter_map(|e| {
            let report: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(e.path()).ok()?).ok()?;
            if report["account"].as_str().is_some_and(|account| account != "main") {
                return None;
            }
            serde_json::from_value(report).ok()
        })
        .collect()
}

/// The most recent reading of each account window. Session reports refresh these while Claude runs;
/// reading stored reports never starts a Claude process or spends tokens.
pub fn latest_limits(dir: &Path) -> crate::store::UsageLimits {
    let mut limits = crate::store::UsageLimits::default();
    for report in read_snapshots(dir) {
        crate::harness::limits::merge_usage(&mut limits, &crate::store::UsageLimits {
            five_hour: report.five_hour,
            seven_day: report.seven_day,
        });
    }
    limits
}

/// The account's limits as Claude Code's own `/usage` reads them: one request to Anthropic with the sign-in Claude Code
/// already holds. It spends no tokens and starts no process, and unlike the session reports it is current even when
/// no session has run lately. `Err` when there is no sign-in to use or the answer is unreadable.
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

    // Shape the mod writes (see `mod/hooks/register.js`, `report`).
    const FROM_MOD: &str = r#"{
      "session_id": "abc-123", "model": "claude-opus-5-5", "captured_at": 1000,
      "context_fraction": 0.028, "context_tokens": 28062, "context_window": 1000000,
      "five_hour": {"utilization": 0.67, "resets_at": 1792659600, "seen_at": 1000},
      "seven_day": {"utilization": 0.22, "resets_at": 1793167200, "seen_at": 1000},
      "auto_compact": true, "precompute_compact": false, "advisor": "opus", "advisor_active": "opus", "compact_at": 167000
    }"#;

    #[test]
    fn latest_limits_merge_windows_across_session_reports() {
        let dir = tempfile::tempdir().unwrap();
        for (name, value) in [
            ("older", serde_json::json!({"session_id": "older", "captured_at": 10,
                "five_hour": {"utilization": 0.1, "seen_at": 10}, "seven_day": {"utilization": 0.2, "seen_at": 30}})),
            ("newer", serde_json::json!({"session_id": "newer", "captured_at": 20,
                "five_hour": {"utilization": 0.4, "seen_at": 20}, "seven_day": {"utilization": 0.1, "seen_at": 20}})),
        ] {
            std::fs::write(dir.path().join(format!("{name}.json")), value.to_string()).unwrap();
        }
        let limits = latest_limits(dir.path());
        assert_eq!(limits.five_hour.unwrap().utilization, Some(0.4));
        assert_eq!(limits.seven_day.unwrap().utilization, Some(0.2));
    }

    #[test]
    fn requests_keep_rising_numbers_and_only_the_latest_few() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("ctl/me.json");
        for i in 0..10 {
            send_ctl(&file, "advisor", serde_json::json!(format!("m{i}")));
        }
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        let cmds = v["cmds"].as_array().unwrap();
        assert_eq!(cmds.len(), 8);
        assert!(cmds.windows(2).all(|w| w[0]["seq"].as_i64() < w[1]["seq"].as_i64()), "numbers only go up");
        assert_eq!(cmds[7]["value"], "m9");
    }

    #[test]
    fn reads_what_the_mod_writes_and_skips_garbage() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("abc-123.json"), FROM_MOD).unwrap();
        std::fs::write(tmp.path().join("garbage.json"), "{{{").unwrap();
        std::fs::write(tmp.path().join("note.txt"), FROM_MOD).unwrap();
        let mut old: serde_json::Value = serde_json::from_str(FROM_MOD).unwrap();
        old["account"] = serde_json::json!("alt");
        std::fs::write(tmp.path().join("old-alt.json"), old.to_string()).unwrap();
        let got = read_snapshots(tmp.path());
        assert_eq!(got.len(), 1);
        let s = &got[0];
        assert_eq!(s.session_id.as_str(), "abc-123");
        assert_eq!(s.five_hour.as_ref().unwrap().utilization, Some(0.67));
        assert_eq!(s.seven_day.as_ref().unwrap().resets_at, Some(1793167200));
        assert_eq!((s.context_tokens, s.context_window), (Some(28062), Some(1_000_000)));
        assert_eq!((s.auto_compact, s.advisor.as_deref(), s.advisor_active.as_deref(), s.compact_at), (Some(true), Some("opus"), Some("opus"), Some(167_000)));
        assert_eq!(s.precompute_compact, Some(false));
    }

    #[test]
    fn early_session_with_only_an_id_is_fine() {
        let s: Snapshot = serde_json::from_str(r#"{"session_id":"x","five_hour":null,"seven_day":null,"context_fraction":null,"context_tokens":null,"context_window":null,"model":null,"captured_at":5}"#).unwrap();
        assert!(s.auto_compact.is_none() && s.advisor.is_none());
    }
}
