//! The coding agents m4code runs sessions in, each through its own ACP server. The core of the app treats them
//! alike. Each adapter owns its launch and protocol details.

pub mod acp;
pub mod antigravity;
pub mod capabilities;
pub mod claude;
pub mod codex;
pub mod compaction;
pub mod defaults;
pub mod limits;
pub mod opencode;
pub mod permission;
pub mod runner;
pub mod subagents;
pub mod text_generation;
pub mod thread;
pub mod vibe;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use self::subagents::AgentModel;
use self::permission::{Mode, Modes, Permission};
use crate::mcp::session::SessionTools;

// Claude hosts the custom agent types. Each other adapter supplies both a session and a task provider.
// Keep persisted names, iteration order and both directions of the mapping in one declaration.
macro_rules! adapters {
    ($($(#[$attr:meta])* $variant:ident => $module:ident),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ts_rs::TS)]
        #[serde(rename_all = "lowercase")]
        pub enum Harness {
            #[default]
            Claude,
            $($variant),+
        }

        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(rename_all = "lowercase")]
        pub enum Agent { $($(#[$attr])* $variant),+ }

        impl Agent {
            pub const ALL: [Self; [$(Self::$variant),+].len()] = [$(Self::$variant),+];

            pub fn provider(self) -> &'static subagents::Provider {
                match self { $(Self::$variant => &$module::PROVIDER),+ }
            }
        }

        impl Harness {
            pub const ALL: [Self; Agent::ALL.len() + 1] = [Self::Claude, $(Self::$variant),+];

            pub fn adapter(self) -> &'static Adapter {
                match self {
                    Self::Claude => &claude::ADAPTER,
                    $(Self::$variant => &$module::ADAPTER),+
                }
            }

            pub fn key(self) -> &'static str {
                match self {
                    Self::Claude => "claude",
                    $(Self::$variant => stringify!($module)),+
                }
            }

            pub fn from_agent(agent: Agent) -> Self {
                match agent { $(Agent::$variant => Self::$variant),+ }
            }

            pub fn agent(self) -> Option<Agent> {
                match self {
                    Self::Claude => None,
                    $(Self::$variant => Some(Agent::$variant)),+
                }
            }
        }
    };
}

adapters! {
    #[default] Codex => codex,
    OpenCode => opencode,
    Antigravity => antigravity,
    Vibe => vibe,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SubagentAccess {
    pub on: bool,
    pub edits: bool,
    /// "Allow cross-harness subagents": other harnesses may run this one as a subagent, and its sessions may start
    /// other harnesses (`capabilities::crossing`).
    pub cross_harness: bool,
}

impl Default for SubagentAccess {
    fn default() -> Self {
        Self { on: true, edits: true, cross_harness: true }
    }
}

/// An ACP server's program and its arguments.
pub type Server = (PathBuf, Vec<String>);
pub type Environment = Vec<(String, String)>;

/// One selectable model from an enabled harness, aggregated into a single model picker across the app.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogModel {
    pub harness: Harness,
    /// Model id sent to the harness (`""` means let the harness pick its default).
    pub id: String,
    pub name: String,
    /// The efforts the model offers: `None` when not discovered yet, an empty list when it has no effort control.
    pub efforts: Option<Vec<defaults::Effort>>,
}

/// Standard ACP `_session/steering` negotiation from `initialize`.
/// When the server does not advertise native `_session/steering`, fall back to interrupt-and-restart
/// (matching t3code's ACP steering policy) instead of waiting until the entire turn finishes.
pub(crate) fn advertised_session_steering(initialized: &Value) -> LiveSteering {
    if initialized["_meta"]["steering"]["supported"] == true {
        LiveSteering::SessionSteering
    } else {
        LiveSteering::InterruptRestart
    }
}

/// How an active-steering session executes a mid-turn steer, negotiated from `initialize`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LiveSteering {
    /// Fall back to follow-up at the next prompt boundary.
    #[default]
    FollowUp,
    /// Inject into the running turn via `_session/steering`.
    SessionSteering,
    /// Send a concurrent `session/prompt` that supersedes the running prompt.
    Prompt,
    /// Cancel the running turn with `session/cancel` and immediately start the steered prompt.
    InterruptRestart,
}

/// How a harness takes a message sent while a turn is running.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum SteeringMode {
    /// Injects into the running turn via `_session/steering`, falling back to a follow-up if refused.
    Active,
    /// Sends the next prompt as soon as the current one finishes.
    #[default]
    FollowUp,
    /// Steering is unavailable; messages wait in the queue.
    QueueOnly,
}

#[derive(Clone, Copy)]
pub enum Installer {
    Claude,
    Antigravity,
    Npm(&'static str),
    Uv(&'static str),
}

/// How m4code drives one harness: the parts that differ between them. Each lives in its own file.
pub struct Adapter {
    pub installer: Installer,
    pub name: &'static str,
    /// ACP server name shown in error messages when listing models.
    pub server_name: &'static str,
    /// The ACP server's program and arguments, or why it can't start.
    pub server: fn() -> Result<Server, String>,
    /// How a stored session opens again.
    pub reopen: Reopen,
    /// Only switch models to inspect effort options when selection is local to the probe session.
    pub probe_each_model: bool,
    /// Whether the empty session opened only to read `configOptions[category == "model"]` should be deleted again.
    pub delete_model_session: bool,
    pub prepare: fn(&SessionInput<'_>, &mut SessionPlan) -> Result<(), String>,
    pub configure_mcp: fn(&SessionTools, &mut SessionPlan) -> Result<(), String>,
    pub launch_args: fn(Option<&str>) -> Vec<String>,
    pub modes: Modes,
    /// Finds the agent's executable, given the path set in Settings for an adapter with `custom_path`.
    pub discover: fn(Option<&Path>) -> Option<PathBuf>,
    /// Whether Settings has a field for the executable's path. Such an executable is found before any session starts;
    /// the others are found in the background.
    pub custom_path: bool,
    pub probe_env: fn(Option<&Path>) -> Result<Environment, String>,
    pub config_root: fn(&Path) -> PathBuf,
    pub global_skills: fn(&Path) -> PathBuf,
    pub project_skills: &'static str,
    pub hidden_commands: &'static [&'static str],
    /// Slash commands, without the slash, that start an empty context, leaving no cache worth keeping.
    pub reset_commands: &'static [&'static str],
    pub worktree: WorktreeHooks,
    pub protocol: ProtocolHooks,
    pub sign_in: SignIn,
    pub usage: Option<UsageSource>,
    /// Readies a text-generation run, which answers with no tools: changes to its launch, and its session's `_meta`.
    pub text_generation_launch: fn(&mut acp::Launch, &Path) -> Result<Value, String>,
    /// `_meta` for the session opened only to list models and modes.
    pub probe_session_meta: Option<fn() -> Value>,
    /// Whether skills are copied into its folders rather than linked, for an agent whose scan skips links.
    pub copies_skills: bool,
    /// The actions the core may take with this agent (`capabilities.rs`).
    pub capabilities: capabilities::Capabilities,
    /// How this harness handles a message steered into a running turn.
    pub steering: SteeringMode,
    /// Whether active steering cancels in-flight tool calls.
    pub steering_interrupts_tools: bool,
    /// Whether active steering accepts image/file attachments; if false, attachments wait for the next prompt.
    pub steering_accepts_attachments: bool,
    /// Shown in the composer when `steering` is `QueueOnly`.
    pub steering_reason: Option<&'static str>,
    /// Parts of m4code's MCP server its sessions and subagents never get, such as `mcp::PREFER_OWN_TOOLS`.
    pub mcp_off: &'static [&'static str],
    /// Reads the figures its sessions report outside ACP, such as the files Claude Code's mod writes.
    pub reports: Option<fn() -> Vec<SessionReport>>,
    /// The agent's own record of its running sessions, for an agent that keeps one.
    pub native_sessions: Option<NativeSessions>,
    /// Start-up housekeeping: deletes the old files the adapter left in m4code's data folder.
    pub tidy: fn(),
}

/// What an agent keeps about its own sessions outside ACP.
pub struct NativeSessions {
    /// Each session's status (`busy`, `idle` or `waiting`) by its agent session id. Runs off the UI thread once a
    /// second.
    pub statuses: fn() -> std::collections::HashMap<String, String>,
    /// Whether the agent saved a conversation under this session id.
    pub has_transcript: fn(&str) -> bool,
}

/// One session's figures, as its agent reported them outside ACP. A missing figure keeps the one stored before.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionReport {
    pub session_id: String,
    pub five_hour: Option<crate::store::RateLimit>,
    pub seven_day: Option<crate::store::RateLimit>,
    /// 0.0..=1.0 (tokens over the window).
    pub context_fraction: Option<f32>,
    pub context_tokens: Option<u64>,
    pub context_window: Option<u64>,
    pub model: Option<String>,
    pub captured_at: i64,
    /// Whether the agent compacts on its own.
    #[serde(default)]
    pub auto_compact: Option<bool>,
    /// Whether the agent compacts in the background; `None` while it does not offer it.
    #[serde(default)]
    pub precompute_compact: Option<bool>,
    /// The advisor model setting (`opus`, `sonnet`, ...); `None` when the advisor is off.
    #[serde(default)]
    pub advisor: Option<String>,
    /// The advisor the current conversation declared; it follows `advisor` on `/clear` or `/compact` and when the
    /// advisor is switched off or on, but not when only the model changes mid-conversation.
    #[serde(default)]
    pub advisor_active: Option<String>,
    /// Tokens at which auto-compaction runs; `None` while it is off or not yet known.
    #[serde(default)]
    pub compact_at: Option<u64>,
}

/// Where an agent's 5-hour and weekly limits come from. No reading costs tokens.
pub struct UsageSource {
    /// Reads the agent's limits, given the executable set in Settings when it needs one.
    pub read: fn(Option<&Path>) -> Result<Vec<limits::Pool>, String>,
    /// How long a reading stays good before the host's poller reads again; `None` means five minutes.
    pub every: Option<std::time::Duration>,
    /// Whether the end of a turn asks again.
    pub after_turn: bool,
    pub live: Option<LiveUsage>,
}

/// A local reading cheap enough to take every few seconds, such as Codex's rollout logs.
#[derive(Clone, Copy)]
pub struct LiveUsage {
    pub read: fn() -> Option<crate::store::UsageLimits>,
    pub every: std::time::Duration,
}

/// How the user signs in to an agent's CLI, and what m4code says when the agent is signed out.
pub struct SignIn {
    pub program: &'static str,
    /// The sign-in CLI, given the executable set in Settings.
    pub locate: fn(Option<&Path>) -> Option<PathBuf>,
    pub args: &'static [&'static str],
    /// Arguments to clear saved credentials before switching accounts (empty if unsupported).
    pub logout_args: &'static [&'static str],
    /// When an open session finds the agent signed out.
    pub session_hint: &'static str,
    /// When a one-shot run (listing models, a subagent's task) finds it signed out.
    pub run_hint: &'static str,
}

pub struct SessionInput<'a> {
    pub record: &'a str,
    pub cwd: &'a Path,
    pub session_id: Option<&'a str>,
    pub name: Option<String>,
    pub child_edits: Option<bool>,
    pub settings: &'a crate::store::Settings,
    pub executable_override: Option<&'a Path>,
    pub chrome: bool,
}

#[derive(Default)]
pub struct SessionPlan {
    /// A permission policy the adapter requires before the first prompt.
    pub permission: Option<Permission>,
    /// Config choices to apply during setup and confirm before prompting.
    pub options: Vec<(&'static str, String)>,
    pub env: Vec<(String, String)>,
    pub args: Vec<String>,
    pub meta: Value,
    pub mcp_servers: Vec<Value>,
    pub off: Vec<&'static str>,
}

impl SessionPlan {
    pub fn set_env(&mut self, key: &str, value: String) {
        self.env.retain(|(name, _)| name != key);
        self.env.push((key.into(), value));
    }
}

pub struct AsyncOption {
    pub label: String,
    pub description: Option<String>,
}

pub struct AsyncQuestion {
    pub title: String,
    pub options: Vec<AsyncOption>,
    pub multi_select: bool,
}

pub struct AsyncAsk {
    pub questions: Vec<AsyncQuestion>,
    pub echoed_text: String,
}

pub struct BackgroundTask {
    pub id: String,
    pub label: String,
    pub log_path: Option<PathBuf>,
}

pub struct BackgroundHooks {
    pub from_update: fn(&thread::ToolCall, &Value) -> BackgroundUpdate,
    pub finished: fn(&str, &str) -> bool,
}

#[derive(Default)]
pub struct BackgroundUpdate {
    pub started: Option<BackgroundTask>,
    /// Task ids explicitly retired by this tool call (e.g. Codex `write_stdin` reporting exit for `rawInput.session_id`).
    pub finished: Vec<String>,
    pub output: Vec<String>,
}

/// Collect plain-text output surfaces from a tool call (`details.output`, `stdout`, `stderr`, and text content).
pub(crate) fn tool_output_texts(call: &thread::ToolCall) -> Vec<&str> {
    let mut texts = Vec::new();
    if let Some(out) = call.details.output.as_deref() {
        texts.push(out);
    }
    if let Some(out) = call.details.stdout.as_deref() {
        texts.push(out);
    }
    if let Some(out) = call.details.stderr.as_deref() {
        texts.push(out);
    }
    for content in &call.content {
        if let thread::ToolContent::Text(text) = content {
            texts.push(text.as_str());
        }
    }
    texts
}

/// Human-readable single-line label for a background task started by `call`.
pub(crate) fn background_task_label(call: &thread::ToolCall) -> String {
    call.details
        .command
        .as_deref()
        .or(Some(call.title.as_str()))
        .and_then(|s| s.lines().find(|l| !l.trim().is_empty()))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Background task".into())
}

/// Output text snapshots from `call` and `update["rawOutput"]`, used to detect background task completion notices.
pub(crate) fn background_output_texts(call: &thread::ToolCall, update: &Value) -> Vec<String> {
    let mut output = tool_output_texts(call).into_iter().map(str::to_string).collect::<Vec<_>>();
    if let Some(raw) = update.get("rawOutput") {
        if let Some(text) = raw.as_str() {
            output.push(text.to_string());
        } else {
            for key in ["formatted_output", "output", "stdout", "stderr"] {
                if let Some(text) = raw.get(key).and_then(Value::as_str) {
                    output.push(text.to_string());
                }
            }
        }
    }
    output
}

pub struct ProtocolHooks {
    pub async_ask: Option<fn(&Value) -> Option<AsyncAsk>>,
    pub background: Option<BackgroundHooks>,
    /// Execute tools can continue after a prompt response, until their completion update.
    pub live_execute_tools: bool,
    /// Replies that decline a compact command even though ACP returns end_turn.
    pub compact_refusals: &'static [&'static str],
    pub ignore_update: fn(&Value) -> bool,
    /// `clientCapabilities._meta` at `initialize`: the agent's own extensions the adapter asks for.
    pub client_meta: fn() -> Value,
    /// Rewrites a `session/update` into what m4code reads, for an agent that says something its own way.
    pub rewrite_update: fn(&mut Value),
    /// The `session/update`s, for the session the agent was started for, that one of its own notifications stands for.
    pub extension: fn(&str, &Value) -> Vec<Value>,
    /// For a form field the agent offers to hold a typed answer to another field: that field, and the value the
    /// answered field then takes (`acp::ElicitationNote`).
    pub elicitation_note: acp::NoteField,
    /// Fields for a session setup's `_meta` (`session/new`, `load` or `resume`), given the agent's `initialize` reply
    /// and m4code's instructions: for an agent that leaves MCP server instructions out of the model's context but
    /// takes text for its system prompt itself.
    pub session_meta: fn(&Value, &str) -> Option<Value>,
    /// How an active-steering session executes mid-turn steering, given the agent's `initialize` reply.
    pub live_steering: fn(&Value) -> LiveSteering,
}

impl ProtocolHooks {
    const DEFAULT: Self = Self {
        async_ask: None,
        background: None,
        live_execute_tools: false,
        compact_refusals: &[],
        ignore_update: |_| false,
        client_meta: || Value::Null,
        rewrite_update: |_| {},
        extension: |_, _| Vec::new(),
        elicitation_note: |_, _| None,
        session_meta: |_, _| None,
        live_steering: |_| LiveSteering::FollowUp,
    };
}

pub struct WorktreeHooks {
    pub inspect: fn(&str) -> (Option<bool>, Option<PathBuf>),
    pub can_resume: fn(&Path) -> Result<bool, String>,
    pub has_history: fn(Option<&str>, bool) -> bool,
    /// For an agent that moves into worktrees itself: after it did, the folder session `.0` is in now, given the main
    /// checkout `.1`.
    pub followed: Option<fn(&str, &Path) -> Option<PathBuf>>,
}

impl WorktreeHooks {
    const DEFAULT: Self = Self {
        inspect: |_| (None, None),
        can_resume: |_| Ok(true),
        has_history: |id, _| id.is_some(),
        followed: None,
    };
}

fn stdio_mcp(tools: &SessionTools, plan: &mut SessionPlan) -> Result<(), String> {
    plan.mcp_servers.push(tools.stdio());
    Ok(())
}

fn no_probe_env(_: Option<&Path>) -> Result<Vec<(String, String)>, String> {
    Ok(Vec::new())
}

fn no_launch_args(_: Option<&str>) -> Vec<String> {
    Vec::new()
}

fn child_request(agent: Agent, input: &SessionInput<'_>, edits: bool) -> runner::Request {
    runner::Request {
        agent, model: None, effort: None, edits, cwd: input.cwd.to_path_buf(),
        prompt: String::new(), live_messages: false,
    }
}

/// One value per harness, indexed exhaustively without hashing.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HarnessMap<T>([T; Harness::ALL.len()]);

impl<T> HarnessMap<T> {
    pub fn get(&self, harness: Harness) -> &T {
        &self.0[harness as usize]
    }

    pub fn get_mut(&mut self, harness: Harness) -> &mut T {
        &mut self.0[harness as usize]
    }
}

/// Models and permission modes reported by a harness's ACP adapter.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HarnessCatalog {
    pub models: Vec<AgentModel>,
    pub modes: Vec<(String, String)>,
}

/// Ask `harness`'s ACP adapter for the models and permission modes it offers, using the same
/// `initialize` -> `session/new` handshake for every harness.
pub fn probe(harness: Harness, cwd: &Path, env: &[(String, String)]) -> Result<HarnessCatalog, String> {
    let (program, args) = server_command(harness)?;
    runner::probe_server(harness, program, args, cwd, env)
}

/// The ACP server a one-off connection to `harness` runs: a dev or test host's agent (`M4CODE_ACP_SERVER`) when one
/// is set, as sessions use, otherwise the adapter's own.
pub fn server_command(harness: Harness) -> Result<Server, String> {
    match std::env::var("M4CODE_ACP_SERVER").ok().filter(|s| !s.is_empty()) {
        Some(server) => Ok((PathBuf::from(server), Vec::new())),
        None => (harness.adapter().server)(),
    }
}

/// ACP has two ways to open a stored session: `session/load` replays the conversation into the client, and
/// `session/resume` picks it up without the replay. A harness without load is resumed, so its old messages aren't
/// shown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reopen {
    Load,
    Resume,
}

impl Harness {
    pub fn registered() -> impl Iterator<Item = Self> {
        Self::ALL.into_iter()
    }

    pub fn name(self) -> &'static str {
        self.adapter().name
    }

    /// m4code owns session naming and navigation, model controls, permissions, and status across harnesses.
    /// Provider-specific entries below are terminal controls or settings already managed by the app.
    pub fn hides_command(self, name: &str) -> bool {
        matches!(name, "rename" | "model" | "effort" | "permissions" | "resume" | "status" | "quit" | "exit")
            || self.adapter().hidden_commands.contains(&name)
    }
}

/// The server of a harness that shares its ACP server with a subagent provider.
fn subagent_server(agent: Agent) -> Result<Server, String> {
    let provider = agent.provider();
    let program = runner::locate(agent).ok_or(provider.missing)?;
    Ok((program, provider.args.iter().map(|s| s.to_string()).collect()))
}

/// `name` on the PATH; a desktop launch's PATH may lack what only the login shell's startup files add.
pub(crate) fn find(name: &str) -> Option<PathBuf> {
    crate::platform::find_executable(name).or_else(|| {
        crate::platform::ensure_login_path();
        crate::platform::find_executable(name)
    })
}

/// One MCP server for `session/new` and `session/load`, in ACP's stdio form.
pub fn stdio_server(name: &str, command: &Path, args: &[&str], env: &[(&str, String)]) -> Value {
    json!({
        "name": name,
        "command": command,
        "args": args,
        "env": env.iter().map(|(k, v)| json!({"name": k, "value": v})).collect::<Vec<_>>(),
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn absent_subagent_permissions_default_on_and_explicit_choices_survive() {
        let defaults: SubagentAccess = serde_json::from_value(json!({})).unwrap();
        assert!(defaults.on && defaults.edits);
        let explicit: SubagentAccess = serde_json::from_value(json!({"on":false,"edits":false})).unwrap();
        assert!(!explicit.on && !explicit.edits);
        assert_eq!(serde_json::from_value::<SubagentAccess>(serde_json::to_value(explicit).unwrap()).unwrap(), explicit);
    }

    #[test]
    fn the_menu_leaves_out_commands_m4code_does_itself() {
        assert!(super::Harness::Claude.hides_command("rename"));
        assert!(super::Harness::Claude.hides_command("autocompact"));
        assert!(!super::Harness::Claude.hides_command("review"));
        assert!(!super::Harness::Claude.hides_command("mcp"));
        assert!(super::Harness::Codex.hides_command("approvals"));
        assert!(!super::Harness::Claude.hides_command("compact"), "compacting stays");
    }

    use super::*;

    #[test]
    fn an_mcp_server_lists_its_environment_by_name() {
        let server = stdio_server("m4code", Path::new("/bin/m4code"), &["--mcp-title"], &[("M4CODE_RECORD", "r1".into())]);
        assert_eq!(server, json!({"name": "m4code", "command": "/bin/m4code", "args": ["--mcp-title"], "env": [{"name": "M4CODE_RECORD", "value": "r1"}]}));
    }

    #[test]
    fn the_store_names_harnesses_in_lowercase() {
        for harness in Harness::registered() {
            assert_eq!(serde_json::to_value(harness).unwrap(), json!(harness.key()));
            if let Some(agent) = harness.agent() {
                assert_eq!(serde_json::to_value(agent).unwrap(), json!(harness.key()));
                assert_eq!(Harness::from_agent(agent), harness);
            }
        }
    }
}
