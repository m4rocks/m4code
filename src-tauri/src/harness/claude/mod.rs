//! Claude Code through `@anthropic-ai/claude-agent-sdk`, driven by m4code's bundled Node helper (`sdk/`).
//! The adapter runs the user's `claude` CLI, preserving their sign-in, settings and plugins.

pub mod costly;
pub mod helper;
pub mod trim;
pub mod usage;

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::platform::{find_executable, home_dir};
use super::{Adapter, Reopen};

/// Where the SDK finds the user's Claude Code. Without it, it would look for a copy of its own.
pub const EXECUTABLE_ENV: &str = "CLAUDE_CODE_EXECUTABLE";
/// Identifies the caller to Claude Code (`User-Agent` / `cc_entrypoint`).
pub const ENTRYPOINT_ENV: &str = "CLAUDE_CODE_ENTRYPOINT";
const DEFAULT_ENTRYPOINT: &str = "m4code";

const CLAUDE_TERMS: super::capabilities::Terms = super::capabilities::Terms {
    url: "https://code.claude.com/docs/en/legal-and-compliance",
    sentence: "End users authenticate with their own direct credentials through the unmodified official Claude Code CLI.",
};

const CLAUDE_CAPABILITIES: super::capabilities::Capabilities = {
    use super::capabilities::{Capabilities, Fact};
    Capabilities {
        models: Fact::supported(CLAUDE_TERMS, "claude::models_catalog"),
        mcp: Fact::supported(CLAUDE_TERMS, "claude::configure_mcp"),
        usage: Fact::supported(CLAUDE_TERMS, "claude::usage::reads_limits"),
        text_generation: Fact::supported(CLAUDE_TERMS, "text_generation::claude_launch"),
        ..Capabilities::shared(CLAUDE_TERMS)
    }
};

pub const ADAPTER: Adapter = Adapter {
    installer: super::Installer::Claude,
    name: "Claude Code",
    server_name: "claude-agent-sdk",
    server: helper::server,
    reopen: Reopen::Load,
    probe_each_model: true,
    delete_model_session: false,
    prepare: prepare_launch,
    configure_mcp: super::stdio_mcp,
    launch_args: super::no_launch_args,
    modes: super::Modes {
        read_only: super::Mode::Native("plan"),
        auto: super::Mode::Native("auto"),
        full_access: super::Mode::Native("bypassPermissions"),
        aliases: &[
            ("default", super::Permission::Auto),
            ("acceptEdits", super::Permission::Auto),
            ("dontAsk", super::Permission::Auto),
        ],
    },
    discover,
    custom_path: true,
    probe_env: |exe| exe.map(probe_env).ok_or_else(|| "Could not find the Claude Code CLI.".into()),
    config_root: |home| home.join(".claude"),
    global_skills: |home| home.join(".claude/skills"),
    project_skills: ".claude/skills",
    reset_commands: &["clear", "reset", "new"],
    protocol: super::ProtocolHooks {
        ignore_update,
        live_steering: |_| super::LiveSteering::SessionSteering,
        ..super::ProtocolHooks::DEFAULT
    },
    worktree: super::WorktreeHooks {
        can_resume: resumes_elsewhere,
        followed: Some(followed_worktree),
    },
    sign_in: super::SignIn {
        program: "claude",
        locate: |configured| configured.map(Path::to_path_buf).or_else(|| super::find("claude")),
        args: &["auth", "login"],
        logout_args: &["auth", "logout"],
        session_hint: "Sign in with `claude auth login`, then retry the session.",
        run_hint: "Sign in to Claude Code (`claude auth login`) first.",
    },
    usage: Some(super::UsageSource {
        // Direct OAuth usage reading (zero tokens, no process); running sessions also stream `rate_limit_event` updates.
        read: |_| {
            let limits = usage::live_limits()?;
            Ok(vec![super::limits::Pool { name: "Claude Code".into(), usage: limits }])
        },
        // One small request: cheap enough every minute and right after each turn.
        every: Some(std::time::Duration::from_secs(60)),
        after_turn: true,
    }),
    text_generation_launch: |_, _| Ok(json!({"claudeCode": {"options": {
        "tools": [],
        "settingSources": [],
        "persistSession": false,
        "strictMcpConfig": true
    }}})),
    probe_session_meta: Some(|| serde_json::json!({ "claudeCode": { "options": { "persistSession": false } } })),
    copies_skills: false,
    capabilities: CLAUDE_CAPABILITIES,
    steering: super::SteeringMode::Active,
    steering_interrupts_tools: false,
    steering_accepts_attachments: true,
    steering_reason: None,
    mcp_off: &[],
};

/// Where Claude Code's own `EnterWorktree` or `ExitWorktree` took session `session_id`, read from its transcript.
fn followed_worktree(session_id: &str, main: &Path) -> Option<PathBuf> {
    let transcript = find_transcript(&claude_home()?, session_id)?;
    match worktree_session_state(&transcript).ok()?? {
        WorktreeState::Entered(Some(path)) if path.is_dir() => Some(path),
        WorktreeState::Exited if main.is_dir() => Some(main.to_path_buf()),
        _ => None,
    }
}

fn prepare_launch(input: &super::SessionInput<'_>, plan: &mut super::SessionPlan) -> Result<(), String> {
    let exe = input.executable_override.ok_or("Could not find the Claude Code CLI. Install it or set its path in Settings.")?;
    (plan.env, plan.meta) = prepare_session(exe, input.name.clone(), input.chrome, &plan.off, input.settings);
    if input.child_edits == Some(false) {
        plan.permission = Some(super::Permission::ReadOnly);
        plan.meta["claudeCode"]["options"]["allowDangerouslySkipPermissions"] = json!(false);
    }
    Ok(())
}

/// Claude Code writes a `worktree-state` line whenever a session enters or leaves a worktree of its own and restores it
/// on every resume, which wins over the folder `claude` is started in. So a session in one cannot resume elsewhere.
fn resumes_elsewhere(session_id: &str) -> bool {
    let Some(transcript) = claude_home().and_then(|home| find_transcript(&home, session_id)) else { return true };
    worktree_session_state(&transcript).is_ok_and(|state| !matches!(state, Some(WorktreeState::Entered(_))))
}

/// The SDK helper's process environment for the user's `claude`.
pub fn environment(claude: &Path) -> Vec<(String, String)> {
    vec![(EXECUTABLE_ENV.into(), claude.to_string_lossy().into_owned())]
}

/// Claude's thinking, summarized, the way t3code asks for it (`--thinking-display summarized`): with adaptive thinking
/// on, Claude Code leaves its reasoning out of the stream unless asked, so a turn shows no thoughts at all.
fn thinking_display(user_set: bool) -> Option<(String, String)> {
    (!user_set).then(|| ("CLAUDE_CODE_THINKING_DISPLAY".into(), "summarized".into()))
}

/// Entrypoint identifier for Claude Code processes started by m4code.
///
/// Honors `env.CLAUDE_CODE_ENTRYPOINT` from Claude's `settings.json` when present (Claude Code reads it only from the
/// process env), and otherwise defaults to `"m4code"` so sessions do not inherit a host value or fall back to `sdk-ts`.
pub fn entrypoint() -> String {
    entrypoint_from(claude_home().as_deref())
}

fn entrypoint_from(claude_home: Option<&Path>) -> String {
    claude_home
        .and_then(|home| {
            costly::read_file_env(&home.join("settings.json"))
                .get(ENTRYPOINT_ENV)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| DEFAULT_ENTRYPOINT.to_owned())
}

pub fn probe_env(claude: &Path) -> Vec<(String, String)> {
    let mut env = environment(claude);
    env.push(("CLAUDE_CODE_AUTO_CONNECT_IDE".into(), "false".into()));
    env.push(("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL".into(), "1".into()));
    env.push((ENTRYPOINT_ENV.into(), entrypoint()));
    env
}

/// Build the process environment and SDK options for launching a Claude Code session.
pub fn prepare_session(
    claude_exe: &Path,
    name: Option<String>,
    chrome: bool,
    tools_off: &[&'static str],
    settings: &crate::store::Settings,
) -> (Vec<(String, String)>, Value) {
    let mut env = probe_env(claude_exe);
    env.extend(thinking_display(std::env::var_os("CLAUDE_CODE_THINKING_DISPLAY").is_some()));
    let mut extra = vec![];
    if let Some(name) = name {
        extra.push(("name", Some(name)));
    }
    if chrome {
        extra.push(("chrome", None));
    }
    let mut allowed = crate::mcp::allowed_tools(tools_off);
    allowed.push("mcp__m4code__workspace_context".into());
    let mut session_settings = trim::session_settings(&settings.limits);
    // m4code schedules idle compaction itself, opt-in and against its own cache estimate (`host::session`).
    session_settings["idleCompaction"] = json!(false);
    if settings.disable_agent_attribution {
        session_settings["attribution"] = json!({"commit": "", "pr": ""});
    }
    if !settings.auto_compact
        && let Some(obj) = session_settings.as_object_mut()
    {
        obj.insert("autoCompact".into(), json!(false));
    }
    let session_meta = claude_meta(&allowed, &extra, Some(session_settings));
    (env, session_meta)
}

/// Claude Code's part of `session/new`: the SDK helper passes `_meta.claudeCode.options` to `query()`.
/// `allowed` is the tools it may use unasked; `extra` is the flags given as `--name value` (None for a bare flag);
/// `settings` is the session's own settings layer (the Agent SDK's `settings` option), such as its trims.
pub fn claude_meta(allowed: &[String], extra: &[(&str, Option<String>)], settings: Option<Value>) -> Value {
    let mut options = json!({});
    if !allowed.is_empty() {
        options["allowedTools"] = json!(allowed);
    }
    if let Some(settings) = settings {
        options["settings"] = settings;
    }
    if !extra.is_empty() {
        options["extraArgs"] = extra.iter().map(|(k, v)| (k.to_string(), v.clone().map_or(Value::Null, Value::String))).collect::<serde_json::Map<_, _>>().into();
    }
    json!({ "claudeCode": { "options": options } })
}

/// Locate the user's `claude` executable: explicit setting, PATH, then well-known install dirs.
pub fn discover(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = configured.filter(|p| p.is_file()) {
        return Some(p.to_path_buf());
    }
    if let Some(p) = find_executable("claude") {
        return Some(p);
    }
    let home = home_dir()?;
    let mut candidates = vec![
        home.join(".local/bin/claude.exe"),
        home.join(".local/bin/claude"),
        home.join(".claude/local/claude.exe"),
        home.join(".claude/local/claude"),
        PathBuf::from("/opt/homebrew/bin/claude"),
        PathBuf::from("/usr/local/bin/claude"),
    ];
    if let Some(appdata) = std::env::var_os("APPDATA") {
        candidates.push(PathBuf::from(appdata).join("npm/claude.cmd"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// Claude Code's notices about features m4code turns off for its sessions (`trim::FLUFF`), which arrive as agent text:
/// a Remote Control set to start with every session reports, each time, that m4code's own setting refused it.
const OWN_NOTICES: [&str; 1] = ["> **Could not start Remote Control:**"];

/// Whether an update is one of those notices, which the conversation leaves out.
fn ignore_update(update: &Value) -> bool {
    if update["sessionUpdate"] != "agent_message_chunk" {
        return false;
    }
    let text = update.pointer("/content/text").and_then(Value::as_str).unwrap_or_default().trim_start();
    OWN_NOTICES.iter().any(|notice| text.starts_with(notice))
}

/// Claude Code's data directory (`CLAUDE_CONFIG_DIR` is the documented override).
pub fn claude_home() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).or_else(|| home_dir().map(|h| h.join(".claude")))
}

/// Find the transcript for a session id without knowing Claude's path-encoding scheme.
pub fn find_transcript(home: &Path, session_id: &str) -> Option<PathBuf> {
    let name = format!("{session_id}.jsonl");
    fs::read_dir(home.join("projects")).ok()?.flatten().map(|d| d.path().join(&name)).find(|p| p.is_file())
}

/// What Claude Code's last `worktree-state` transcript line records.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorktreeState {
    /// Session entered a worktree (with its `worktreePath` when recorded).
    Entered(Option<PathBuf>),
    /// Session exited its worktree (`worktreeSession: null`).
    Exited,
}

/// The last `worktree-state` entry written to a Claude Code transcript, if any.
pub fn worktree_session_state(transcript: &Path) -> std::io::Result<Option<WorktreeState>> {
    const CHUNK: u64 = 1 << 20;
    let mut file = File::open(transcript)?;
    let mut start = file.metadata()?.len();
    let mut tail: Vec<u8> = vec![];
    // The line repeats every few lines of a transcript, so the last one is nearly always in the final chunk.
    while start > 0 {
        let from = start.saturating_sub(CHUNK);
        file.seek(SeekFrom::Start(from))?;
        let mut chunk = vec![0; (start - from) as usize];
        file.read_exact(&mut chunk)?;
        chunk.extend(tail);
        (tail, start) = (chunk, from);
        let text = String::from_utf8_lossy(&tail);
        // Unless the whole file is in view, the first line may be cut in half.
        let whole = if start == 0 { &text[..] } else { text.split_once('\n').map_or("", |(_, rest)| rest) };
        if let Some(state) = whole.lines().rev().find_map(worktree_state) {
            return Ok(Some(state));
        }
    }
    Ok(None)
}

fn worktree_state(line: &str) -> Option<WorktreeState> {
    if !line.contains("\"worktree-state\"") {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    if v["type"] != "worktree-state" {
        return None;
    }
    if v["worktreeSession"].is_null() {
        Some(WorktreeState::Exited)
    } else {
        let path = v["worktreeSession"]["worktreePath"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        Some(WorktreeState::Entered(path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_worktree_state_line_decides() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let entered = r#"{"type":"worktree-state","worktreeSession":{"worktreeName":"t1","worktreePath":"/wt/t1"},"sessionId":"s"}"#;
        fs::write(&path, format!("{{\"type\":\"user\"}}\n{entered}\n{{\"type\":\"assistant\"}}")).unwrap();
        assert_eq!(worktree_session_state(&path).unwrap(), Some(WorktreeState::Entered(Some(PathBuf::from("/wt/t1")))));

        let exited = r#"{"type":"worktree-state","worktreeSession":null,"sessionId":"s"}"#;
        fs::write(&path, format!("{entered}\n{exited}\n")).unwrap();
        assert_eq!(worktree_session_state(&path).unwrap(), Some(WorktreeState::Exited));
        fs::write(&path, "{\"type\":\"user\"}\n").unwrap();
        assert_eq!(worktree_session_state(&path).unwrap(), None);
    }

    #[test]
    fn entrypoint_defaults_to_m4code_and_honors_settings_json() {
        assert_eq!(entrypoint_from(None), "m4code");

        let home = tempfile::tempdir().unwrap();
        assert_eq!(entrypoint_from(Some(home.path())), "m4code");

        fs::write(home.path().join("settings.json"), r#"{"env":{"CLAUDE_CODE_ENTRYPOINT":"   "}}"#).unwrap();
        assert_eq!(entrypoint_from(Some(home.path())), "m4code");

        fs::write(home.path().join("settings.json"), r#"{"env":{"CLAUDE_CODE_ENTRYPOINT":"custom-entry"}}"#).unwrap();
        assert_eq!(entrypoint_from(Some(home.path())), "custom-entry");
    }

    #[test]
    fn claude_never_compacts_idle_sessions_on_its_own() {
        let (_, meta) = prepare_session(Path::new("claude"), None, false, &[], &Default::default());
        assert_eq!(meta["claudeCode"]["options"]["settings"]["idleCompaction"], json!(false));
    }

    #[test]
    fn disabled_credits_override_both_claude_attribution_defaults() {
        let settings = crate::store::Settings { disable_agent_attribution: true, ..Default::default() };
        let (_, meta) = prepare_session(Path::new("claude"), None, false, &[], &settings);
        assert_eq!(meta["claudeCode"]["options"]["settings"]["attribution"], json!({"commit": "", "pr": ""}));
    }

    #[test]
    fn probe_env_sets_entrypoint() {
        let env = probe_env(Path::new("/usr/local/bin/claude"));
        assert!(env.iter().any(|(k, v)| k == ENTRYPOINT_ENV && !v.is_empty()));
    }

    #[test]
    fn editable_claude_subagent_inherits_parent_permission_and_read_only_stays_locked() {
        let settings = crate::store::Settings::default();
        let make_input = |child_edits| crate::harness::SessionInput {
            cwd: Path::new("/tmp"),
            name: None,
            child_edits,
            settings: &settings,
            executable_override: Some(Path::new("/usr/local/bin/claude")),
            chrome: false,
        };

        let mut editable = crate::harness::SessionPlan::default();
        prepare_launch(&make_input(Some(true)), &mut editable).unwrap();
        assert!(editable.options.iter().all(|(k, _)| *k != "mode"), "must not downgrade to acceptEdits");
        assert_eq!(editable.permission, None);
        assert_ne!(
            editable.meta["claudeCode"]["options"]["allowDangerouslySkipPermissions"],
            json!(false),
            "must allow Full Access (bypassPermissions) when inherited from parent"
        );

        let mut read_only = crate::harness::SessionPlan::default();
        prepare_launch(&make_input(Some(false)), &mut read_only).unwrap();
        assert_eq!(read_only.permission, Some(crate::harness::Permission::ReadOnly));
        assert_eq!(
            read_only.meta["claudeCode"]["options"]["allowDangerouslySkipPermissions"],
            json!(false)
        );
    }
}
