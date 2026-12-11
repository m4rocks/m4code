//! Claude Code through the upstream `claude-agent-acp` server. Like Codex, m4code uses an installed
//! ACP executable or a pinned npm release. The adapter runs the user's `claude` CLI, preserving their
//! sign-in, settings and plugins. Session options carry m4code's plugin and session settings.

pub mod costly;
pub mod plugin;
pub mod trim;
pub mod usage;

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Value, json};

use crate::platform::{find_executable, home_dir};
use super::{Adapter, Reopen, Server};

// Pinned so upstream adapter changes reach users with a m4code release.
const ACP_PACKAGE: &str = "@agentclientprotocol/claude-agent-acp@0.114.0";

/// Where the SDK finds the user's Claude Code. Without it, it would look for a copy of its own.
pub const EXECUTABLE_ENV: &str = "CLAUDE_CODE_EXECUTABLE";

pub const ADAPTER: Adapter = Adapter {
    name: "Claude Code",
    server_name: "claude-agent-acp",
    server,
    reopen: Reopen::Load,
    delete_model_session: false,
    compact_command: Some("compact"),
    default_models: super::CatalogModel::default_claude_models,
    prepare: prepare_launch,
    configure_mcp: super::stdio_mcp,
    launch_args: super::no_launch_args,
    modes: [Some("plan"), Some("auto"), Some("bypassPermissions")],
    mode_aliases: &[
        ("default", super::Permission::Auto),
        ("acceptEdits", super::Permission::Auto),
        ("dontAsk", super::Permission::Auto),
    ],
    host_approves_full_access: false,
    native_compaction_managed: false,
    discover,
    custom_path: true,
    probe_env: |exe| exe.map(probe_env).ok_or_else(|| "Could not find the Claude Code CLI.".into()),
    config_root: |home| home.join(".claude"),
    global_skills: |home| home.join(".claude/skills"),
    project_skills: ".claude/skills",
    hidden_commands: &["autocompact", "usage", "resume", "model", "permissions", "login", "logout"],
    protocol: super::ProtocolHooks {
        live_execute_tools: true,
        ignore_update,
        ..super::ProtocolHooks::DEFAULT
    },
    worktree: super::WorktreeHooks {
        inspect: inspect_session_worktree,
        can_resume: |transcript| worktree_recorded(transcript).map(|recorded| !recorded)
            .map_err(|e| format!("could not read the conversation: {e}")),
        has_history: |_, transcript| transcript,
        followed: Some(followed_worktree),
    },
    sign_in: super::SignIn {
        program: "claude",
        locate: |configured| configured.map(Path::to_path_buf).or_else(|| super::find("claude")),
        args: &["auth", "login"],
        session_hint: "Sign in with `claude auth login`, then retry the session.",
        run_hint: "Sign in to Claude Code (`claude auth login`) first.",
    },
    usage: Some(super::UsageSource {
        // The account's live reading, with the sessions' own reports filling in whatever it lacks (offline, signed out).
        read: |_| {
            let mut limits = usage::latest_limits(&usage::snapshot_dir());
            match usage::live_limits() {
                Ok(live) => {
                    super::limits::merge_usage(&mut limits, &live);
                }
                Err(why) => tracing::debug!(error = %why, "Claude's live usage was not read"),
            }
            Ok(vec![super::limits::Pool { name: "Claude Code".into(), usage: limits }])
        },
        // One small request and a read of files on disk: cheap enough every minute and right after each turn.
        every: Some(std::time::Duration::from_secs(60)),
        after_turn: true,
        live: None,
    }),
    text_generation_launch: |_, _| Ok(json!({"claudeCode": {"options": {
        "tools": [],
        "settingSources": [],
        "plugins": [],
        "persistSession": false,
        "strictMcpConfig": true
    }}})),
    probe_session_meta: Some(|| serde_json::json!({ "claudeCode": { "options": { "persistSession": false } } })),
    copies_skills: false,
    capabilities: super::capabilities::Capabilities::ALL,
    steering: super::SteeringMode::Active,
    steering_interrupts_tools: false,
    steering_accepts_attachments: true,
    steering_reason: None,
    mcp_off: &[],
    reports: Some(|| usage::read_snapshots(&usage::snapshot_dir())),
    native_sessions: Some(super::NativeSessions {
        statuses: native_statuses,
        write_name,
        has_transcript: |session_id| claude_home().and_then(|home| find_transcript(&home, session_id)).is_some(),
    }),
    tidy: || {
        crate::datadir::prune(trim::settings_dir(), 7 * 86_400);
        crate::datadir::prune(usage::snapshot_dir(), 30 * 86_400);
        crate::datadir::prune(usage::ctl_dir(), 7 * 86_400);
    },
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
    plan.off.extend(trimmed_mcp_tools());
    let allow_subagent_edits = input.child_edits != Some(false);
    (plan.env, plan.meta) = prepare_session(exe, input.record, input.session_id, input.name.clone(), input.chrome, allow_subagent_edits, &mut plan.off, input.settings);
    if let Some(edits) = input.child_edits {
        if edits {
            plan.options.push(("mode", "acceptEdits".into()));
        } else {
            plan.permission = Some(super::Permission::ReadOnly);
        }
        plan.meta["claudeCode"]["options"]["allowDangerouslySkipPermissions"] = json!(false);
    }
    Ok(())
}

fn inspect_session_worktree(id: &str) -> (Option<bool>, Option<PathBuf>) {
    let home = claude_home();
    let idle = home.as_deref().and_then(|home| {
        session_statuses(home, &mut Default::default()).get(id).map(|status| status == "idle")
    });
    (idle, home.and_then(|home| find_transcript(&home, id)))
}

/// Prefer a separately installed server, as for Codex; otherwise let npx cache the pinned release.
fn server() -> Result<Server, String> {
    if let Some(program) = super::find("claude-agent-acp") {
        return Ok((program, Vec::new()));
    }
    let npx = super::find("npx").ok_or("claude-agent-acp was not found on PATH. Install it, or install Node.js 22+ and npm to run Claude Code sessions.")?;
    Ok((npx, vec!["-y".into(), ACP_PACKAGE.into()]))
}

/// The upstream adapter's process environment for the user's `claude`.
pub fn environment(claude: &Path) -> Vec<(String, String)> {
    vec![(EXECUTABLE_ENV.into(), claude.to_string_lossy().into_owned())]
}

/// Environment for probing Claude Code's available models and permission modes.
/// Claude's thinking, summarized, the way t3code asks for it (`--thinking-display summarized`): with adaptive thinking
/// on, Claude Code leaves its reasoning out of the stream unless asked, so a turn shows no thoughts at all.
/// claude-agent-acp reads the request from `CLAUDE_CODE_THINKING_DISPLAY`; a value the user set already is kept.
fn thinking_display(user_set: bool) -> Option<(String, String)> {
    (!user_set).then(|| ("CLAUDE_CODE_THINKING_DISPLAY".into(), "summarized".into()))
}

pub fn probe_env(claude: &Path) -> Vec<(String, String)> {
    let mut env = environment(claude);
    env.push(("CLAUDE_CODE_AUTO_CONNECT_IDE".into(), "false".into()));
    env.push(("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL".into(), "1".into()));
    env
}

/// MCP instruction/tool names to hide when Claude Code trims those built-in tools.
pub fn trimmed_mcp_tools() -> Vec<&'static str> {
    let mut off = Vec::new();
    if trim::FLUFF.contains(&trim::Trim::AskUserQuestion) {
        off.push("ask_user_question");
    }
    if trim::FLUFF.contains(&trim::Trim::Artifacts) {
        off.push("artifacts");
    }
    off
}

/// Where m4code puts the Claude Code session name it wants for a session; the mod (`M4CODE_NAME_FILE`)
/// applies it with `/rename`, so nothing is typed into the PTY.
pub fn name_file(claude_session_id: &str) -> PathBuf {
    crate::datadir::data_dir().join("names").join(format!("{}.txt", crate::datadir::safe_file_stem(claude_session_id)))
}

/// Ask the mod for this session name (or none, for a nameless session).
pub fn write_name(claude_session_id: &str, name: Option<&str>) {
    let path = name_file(claude_session_id);
    let _ = match name {
        Some(name) => crate::datadir::write_atomic(&path, name),
        None => std::fs::remove_file(&path),
    };
}

/// Build the process environment and ACP `_meta` for launching a Claude Code session.
#[allow(clippy::too_many_arguments)]
pub fn prepare_session(
    claude_exe: &Path,
    record_id: &str,
    session_id: Option<&str>,
    name: Option<String>,
    chrome: bool,
    allow_subagent_edits: bool,
    tools_off: &mut Vec<&'static str>,
    settings: &crate::store::Settings,
) -> (Vec<(String, String)>, Value) {
    let mut env = probe_env(claude_exe);
    env.extend(thinking_display(std::env::var_os("CLAUDE_CODE_THINKING_DISPLAY").is_some()));
    let plugin_dir = plugin::install().ok();
    if plugin_dir.is_some() {
        env.push(("M4CODE_MANAGED_COMPACTION".into(), "1".into()));
        if let Some(id) = session_id {
            env.push(("M4CODE_NAME_FILE".into(), name_file(id).to_string_lossy().into_owned()));
        }
        env.push((usage::USAGE_DIR_ENV.into(), usage::snapshot_dir().to_string_lossy().into_owned()));
        env.push((usage::CTL_ENV.into(), usage::ctl_file(record_id).to_string_lossy().into_owned()));
        // The mod registers the agent types and answers their turns, so they go only where it loads.
        let targets: Vec<_> = settings.enabled_harnesses_list().into_iter()
            .filter(|h| super::capabilities::subagent(settings, super::Harness::Claude, *h).allowed()).collect();
        if let Some(subagents) = settings.custom_subagents.env_for_edits(&targets, allow_subagent_edits)
            && let Ok(exe) = crate::platform::own_exe()
        {
            env.push((super::subagents::ENV.into(), subagents));
            env.push((super::subagents::EXE_ENV.into(), exe.to_string_lossy().into_owned()));
        }
    }
    let mut extra = vec![];
    if let Some(name) = name {
        extra.push(("name", Some(name)));
    }
    if chrome {
        extra.push(("chrome", None));
    }
    let mut allowed = crate::mcp::allowed_tools(tools_off);
    allowed.push("mcp__m4code__workspace_context".into());
    let session_meta = claude_meta(plugin_dir.as_deref(), &allowed, &extra, Some(trim::session_settings(&settings.limits)));
    (env, session_meta)
}

/// Claude Code's part of `session/new`: the upstream adapter passes `_meta.claudeCode.options` to the SDK. `plugin` is
/// m4code's mod; `allowed` the tools it may use unasked; `extra` the flags given as `--name value` (None for a bare
/// flag).
/// `settings` is the session's own settings layer (the Agent SDK's `settings` option), such as its trims.
pub fn claude_meta(plugin: Option<&Path>, allowed: &[String], extra: &[(&str, Option<String>)], settings: Option<Value>) -> Value {
    let mut options = json!({});
    if let Some(dir) = plugin {
        options["plugins"] = json!([{ "type": "local", "path": dir }]);
    }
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
    #[cfg(test)]
    if let Some(dir) = OWN_CLAUDE_HOME.read().unwrap_or_else(|e| e.into_inner()).clone() {
        return Some(dir);
    }
    std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).or_else(|| home_dir().map(|h| h.join(".claude")))
}

#[cfg(test)]
static OWN_CLAUDE_HOME: std::sync::RwLock<Option<PathBuf>> = std::sync::RwLock::new(None);

/// A fresh Claude Code data folder that `claude_home` returns while the guard lives, without changing
/// `CLAUDE_CONFIG_DIR`, which the unit tests share (#149). It changes what the whole process reads, so it needs the
/// test's own data folder, which keeps it apart from the unit tests and from other such tests.
#[cfg(test)]
pub fn own_claude_home(_data: &crate::datadir::OwnFolder) -> OwnClaudeHome {
    let dir = tempfile::tempdir().unwrap();
    *OWN_CLAUDE_HOME.write().unwrap_or_else(|e| e.into_inner()) = Some(dir.path().to_path_buf());
    OwnClaudeHome(dir)
}

#[cfg(test)]
pub struct OwnClaudeHome(tempfile::TempDir);

#[cfg(test)]
impl OwnClaudeHome {
    pub fn path(&self) -> &Path {
        self.0.path()
    }
}

#[cfg(test)]
impl Drop for OwnClaudeHome {
    fn drop(&mut self) {
        *OWN_CLAUDE_HOME.write().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// One registry file as last read: its modified time and size, and what it said (session id, `updatedAt`, status).
type StatusRecord = (Option<std::time::SystemTime>, u64, Option<(String, i64, String)>);

/// The registry files `session_statuses` has read, so a file is parsed again only once it changes: the poll runs every
/// second and most files sit unchanged between two polls. A file written in the last few seconds is always read
/// again, since a timestamp may not have moved yet (coarse clocks) when a status of the same length replaced another.
#[derive(Default)]
pub struct StatusFiles(std::collections::HashMap<PathBuf, StatusRecord>);

/// `session_statuses` for Claude Code's own folder, keeping what it read between polls.
fn native_statuses() -> std::collections::HashMap<String, String> {
    static SEEN: std::sync::LazyLock<Mutex<StatusFiles>> = std::sync::LazyLock::new(Default::default);
    let Some(home) = claude_home() else { return Default::default() };
    session_statuses(&home, &mut SEEN.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Claude Code's own per-process registry (`sessions/<pid>.json`) says whether each session is `busy`, `idle`
/// or `waiting`. Read-only; returns session id -> status, newest record winning (dead processes leave stale files).
pub fn session_statuses(home: &Path, seen: &mut StatusFiles) -> std::collections::HashMap<String, String> {
    let mut best: std::collections::HashMap<String, (i64, String)> = Default::default();
    let mut present = std::collections::HashSet::new();
    for entry in fs::read_dir(home.join("sessions")).into_iter().flatten().flatten() {
        let path = entry.path();
        // Asked of the file itself: what a directory listing reports on Windows can lag behind a write.
        let Ok(meta) = fs::metadata(&path) else { continue };
        let (modified, len) = (meta.modified().ok(), meta.len());
        let settled = modified.and_then(|m| m.elapsed().ok()).is_some_and(|age| age > std::time::Duration::from_secs(3));
        let record = match seen.0.get(&path) {
            Some((m, l, said)) if settled && *m == modified && *l == len => said.clone(),
            _ => {
                let said = read_status(&path);
                seen.0.insert(path.clone(), (modified, len, said.clone()));
                said
            }
        };
        present.insert(path);
        let Some((id, at, status)) = record else { continue };
        if best.get(&id).is_none_or(|(t, _)| at >= *t) {
            best.insert(id, (at, status));
        }
    }
    seen.0.retain(|path, _| present.contains(path));
    best.into_iter().map(|(k, (_, s))| (k, s)).collect()
}

fn read_status(path: &Path) -> Option<(String, i64, String)> {
    let v = serde_json::from_str::<Value>(&fs::read_to_string(path).ok()?).ok()?;
    let id = v.get("sessionId").and_then(Value::as_str)?;
    let status = v.get("status").and_then(Value::as_str)?;
    let at = v.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
    Some((id.to_string(), at, status.to_string()))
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

/// Whether the transcript's last `worktree-state` line names a worktree. Claude Code writes the line whenever a session
/// enters or leaves one and restores it on every resume, which wins over the folder `claude` is started in.
pub fn worktree_recorded(transcript: &Path) -> std::io::Result<bool> {
    Ok(matches!(worktree_session_state(transcript)?, Some(WorktreeState::Entered(_))))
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

pub fn context_limit(window: Option<u64>, compact_at: Option<u64>, auto_compact: Option<bool>) -> Option<u64> {
    compact_at.filter(|&t| t > 0 && auto_compact != Some(false)).or(window).filter(|&w| w > 0)
}

pub fn context_fraction(tokens: u64) -> f32 {
    let window: f64 = if tokens > 200_000 { 1_000_000.0 } else { 200_000.0 };
    (tokens as f64 / window).min(1.0) as f32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sessions_ask_for_claudes_thinking_unless_the_user_chose_already() {
        assert_eq!(thinking_display(false), Some(("CLAUDE_CODE_THINKING_DISPLAY".into(), "summarized".into())));
        assert_eq!(thinking_display(true), None);
    }

    #[test]
    fn the_remote_control_refusal_stays_out_of_the_conversation() {
        let chunk = |text: &str| json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}});
        let refusal = "

> **Could not start Remote Control:** Remote Control is disabled by your organization's policy (managed setting `disableRemoteControl`).

";
        assert!(ignore_update(&chunk(refusal)));
        assert!(!ignore_update(&chunk("Remote Control could not start, so here is a workaround.")), "the agent's own words stay");
        assert!(!ignore_update(&json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": refusal}})));
    }

    #[test]
    fn options_carry_the_mod_tools_and_flags() {
        let meta = claude_meta(Some(Path::new("/mod")), &["mcp__m4code__show_visual".into()], &[("name", Some("Fix it".into())), ("chrome", None)], Some(json!({"disableWorkflows": true})));
        let options = &meta["claudeCode"]["options"];
        assert_eq!(options["plugins"], json!([{"type": "local", "path": "/mod"}]));
        assert_eq!(options["allowedTools"], json!(["mcp__m4code__show_visual"]));
        assert_eq!(options["extraArgs"], json!({"name": "Fix it", "chrome": null}));
        assert_eq!(options["settings"], json!({"disableWorkflows": true}));
        assert_eq!(claude_meta(None, &[], &[], None), json!({"claudeCode": {"options": {}}}), "nothing given adds nothing");
    }

    #[test]
    fn the_acp_server_runs_the_users_claude() {
        assert_eq!(environment(Path::new("/opt/claude")), vec![(EXECUTABLE_ENV.to_string(), "/opt/claude".to_string())]);
    }

    #[test]
    fn statuses_follow_registry_files_as_they_change_and_go() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("sessions");
        fs::create_dir(&dir).unwrap();
        let write = |name: &str, status: &str| fs::write(dir.join(name), format!(r#"{{"sessionId":"s1","status":"{status}","updatedAt":1}}"#)).unwrap();
        let mut seen = StatusFiles::default();
        write("1.json", "busy");
        assert_eq!(session_statuses(home.path(), &mut seen).get("s1").map(String::as_str), Some("busy"));
        // Busy to idle: the same length, and a timestamp that hasn't moved.
        let stamp = fs::metadata(dir.join("1.json")).unwrap().modified().unwrap();
        write("1.json", "idle");
        File::options().write(true).open(dir.join("1.json")).unwrap().set_modified(stamp).unwrap();
        assert_eq!(session_statuses(home.path(), &mut seen).get("s1").map(String::as_str), Some("idle"));
        fs::remove_file(dir.join("1.json")).unwrap();
        assert!(session_statuses(home.path(), &mut seen).is_empty());
    }

    #[test]
    fn the_last_worktree_state_line_decides() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let entered = r#"{"type":"worktree-state","worktreeSession":{"worktreeName":"t1","worktreePath":"/wt/t1"},"sessionId":"s"}"#;
        fs::write(&path, format!("{{\"type\":\"user\"}}\n{entered}\n{{\"type\":\"assistant\"}}")).unwrap();
        assert!(worktree_recorded(&path).unwrap());
        assert_eq!(worktree_session_state(&path).unwrap(), Some(WorktreeState::Entered(Some(PathBuf::from("/wt/t1")))));

        let exited = r#"{"type":"worktree-state","worktreeSession":null,"sessionId":"s"}"#;
        fs::write(&path, format!("{entered}\n{exited}\n")).unwrap();
        assert!(!worktree_recorded(&path).unwrap());
        assert_eq!(worktree_session_state(&path).unwrap(), Some(WorktreeState::Exited));

        fs::write(&path, format!("{entered}\n{{\"type\":\"user\"}}\n")).unwrap();
        assert!(worktree_recorded(&path).unwrap());
        fs::write(&path, "{\"type\":\"user\"}\n").unwrap();
        assert!(!worktree_recorded(&path).unwrap(), "no line at all means no worktree");
    }

    #[test]
    fn a_worktree_state_line_far_from_the_end_is_found() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let filler = format!("{{\"type\":\"user\",\"text\":\"{}\"}}\n", "x".repeat(1000));
        let state = r#"{"type":"worktree-state","worktreeSession":{"worktreeName":"t1"},"sessionId":"s"}"#;
        fs::write(&path, format!("{state}\n{}", filler.repeat(3000))).unwrap();
        assert!(fs::metadata(&path).unwrap().len() > 2 << 20);
        assert!(worktree_recorded(&path).unwrap());
    }

    #[test]
    fn the_bar_is_full_at_the_threshold_while_auto_compact_is_on() {
        assert_eq!(context_limit(Some(1_000_000), Some(167_000), Some(true)), Some(167_000));
        assert_eq!(context_limit(Some(1_000_000), Some(167_000), None), Some(167_000));
        assert_eq!(context_limit(Some(1_000_000), Some(167_000), Some(false)), Some(1_000_000), "off: the model's window");
        assert_eq!(context_limit(Some(1_000_000), None, Some(true)), Some(1_000_000));
        assert_eq!(context_limit(None, None, None), None);
    }

    #[test]
    fn context_fraction_switches_window() {
        assert!((context_fraction(100_000) - 0.5).abs() < 1e-6);
        assert!((context_fraction(500_000) - 0.5).abs() < 1e-6);
    }
}
