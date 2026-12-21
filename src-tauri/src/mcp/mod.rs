//! m4code's built-in MCP server (`m4code --mcp-title`), wired into every harness session over stdio.
//!
//! Provides shared tools for session linking, model switching, subagents, and questions.
//! GitHub items attach from live tool calls instead (`host/attached/activity.rs`).
//! Session-specific instructions describe the workspace and m4code's tools.

pub mod bridge;
pub mod session;

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use serde::{Deserialize, Serialize};

pub const FLAG: &str = "--mcp-title";
/// m4code's own id of the session. Unlike Claude's session id it survives `/clear`.
pub const RECORD_ENV: &str = "M4CODE_RECORD";
/// Comma-separated names of what the server leaves out of this session (see `tools_off`). Missing means nothing is off.
pub const TOOLS_OFF_ENV: &str = "M4CODE_TOOLS_OFF";
/// Session MCP surface profile (`main`, `subagent`, `readonly_worker`). Missing defaults to `main`.
pub const PROFILE_ENV: &str = "M4CODE_MCP_PROFILE";

/// Contextual MCP surface profile that trims irrelevant tool schemas and prompt instructions per session type.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum McpProfile {
    #[default]
    Main,
    /// Edit-capable subagent or fixer: drops user/device/lifecycle/ask/recursive-delegation tools and Generative UI.
    Subagent,
    /// Bounded read-only worker (Scout, Diff Sign-Off, Read-Only Advisor): workspace, architecture, and LSP tools only.
    ReadOnlyWorker,
}

impl McpProfile {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Main => "main",
            Self::Subagent => "subagent",
            Self::ReadOnlyWorker => "readonly_worker",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "main" => Self::Main,
            "subagent" => Self::Subagent,
            // Unknown or malformed values fail closed to the most restricted worker profile.
            _ => Self::ReadOnlyWorker,
        }
    }

    pub fn allows_tool(self, tool: &str) -> bool {
        match self {
            Self::Main => true,
            Self::Subagent => {
                LSP_TOOLS.contains(&tool)
                    || ARCHITECTURE_TOOLS.contains(&tool)
                    || CHECK_TOOLS.contains(&tool)
                    || matches!(tool, "workspace_context" | "read_code_session" | "search_sessions")
            }
            Self::ReadOnlyWorker => {
                LSP_TOOLS.contains(&tool)
                    || ARCHITECTURE_TOOLS.contains(&tool)
                    || tool == "workspace_context"
            }
        }
    }
}

/// A group of m4code's tools the user can switch off (Settings → m4code tools).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Feature {
    Github,
    Sessions,
    Model,
    Lsp,
    Check,
}

impl Feature {
    /// In the order the page lists them.
    pub const ALL: [Feature; 5] = [Self::Github, Self::Sessions, Self::Model, Self::Lsp, Self::Check];

    pub fn label(self) -> &'static str {
        match self {
            Self::Github => "GitHub sidebar",
            Self::Sessions => "Other sessions",
            Self::Model => "Model switch",
            Self::Lsp => "Language server tools",
            Self::Check => "Structured check runner",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::Github => "Attach GitHub issues and pull requests to the right sidebar",
            Self::Sessions => "Link and coordinate with other running m4code sessions",
            Self::Model => "Let the agent switch its own model or effort mid-conversation",
            Self::Lsp => "Expose host language servers (diagnostics, definitions, references, symbols, hover) over MCP",
            Self::Check => "Expose run_check to run builds, linters and tests with failure-only output",
        }
    }

    /// The name in `M4CODE_TOOLS_OFF`.
    fn name(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Sessions => "sessions",
            Self::Model => "model",
            Self::Lsp => "lsp",
            Self::Check => "check",
        }
    }
}

/// `features` in the page's order, without repeats: how they are stored, so equal sets compare equal.
pub fn normalized_features(features: &[Feature]) -> Vec<Feature> {
    Feature::ALL.into_iter().filter(|f| features.contains(f)).collect()
}

/// What the server leaves out of a session: the features switched off plus any adapter-provided tool names to hide.
pub fn tools_off(features: &[Feature], extra_off: &[&'static str]) -> Vec<&'static str> {
    let mut off: Vec<&'static str> = normalized_features(features).into_iter().map(Feature::name).collect();
    for &name in extra_off {
        if !off.contains(&name) {
            off.push(name);
        }
    }
    off
}

/// The feature a tool belongs to.
fn feature_of(tool: &str) -> Option<&'static str> {
    match tool {
        "link_session" | "unlink_session" => Some("sessions"),
        "set_model" | "list_models" | "suggest_effort" => Some("model"),
        "ask_user" | "ask_user_async" => Some("ask_user"),
        _ if ARCHITECTURE_TOOLS.contains(&tool) => Some("architecture"),
        _ if LSP_TOOLS.contains(&tool) => Some("lsp"),
        _ if CHECK_TOOLS.contains(&tool) => Some("check"),
        _ if BRIDGE_TOOLS.contains(&tool) || SUBAGENT_TOOLS.contains(&tool) || ASYMMETRIC_TOOLS.contains(&tool) => Some("sessions"),
        _ => None,
    }
}

/// Off as a whole feature, or by its own name for an adapter that turns off a single tool (`Adapter::mcp_off`).
fn is_off(off: &[&str], tool: &str) -> bool {
    off.contains(&tool) || feature_of(tool).is_some_and(|f| off.contains(&f))
}

fn is_available(off: &[&str], profile: McpProfile, tool: &str, has_targets: bool) -> bool {
    profile.allows_tool(tool)
        && !is_off(off, tool)
        && (!(tool == "spawn_subagent" || ASYMMETRIC_TOOLS.contains(&tool)) || has_targets)
}

/// Tools the model uses to tell m4code something about itself; none of them reads or starts another session.
const OWN_TOOLS: [&str; 2] = ["link_session", "unlink_session"];

/// Tools that change this session's model; m4code answers them (`app/cross.rs`), whatever the harness.
const MODEL_TOOLS: [&str; 3] = ["list_models", "set_model", "suggest_effort"];

/// Tools that reach other sessions (`mcp/bridge.rs`).
pub(crate) const SUBAGENT_TOOLS: [&str; 5] = ["spawn_subagent", "list_subagents", "send_subagent_message", "wait_subagent", "stop_subagent"];

/// Asymmetric multi-model workflow primitives (`host/intelligence/asymmetric.rs`).
pub(crate) const ASYMMETRIC_TOOLS: [&str; 4] = ["ask_advisor", "scout_context", "verify_diff", "offload_fix"];

/// Read-only host-owned LSP tools (`host/lsp/pool.rs`).
pub(crate) const LSP_TOOLS: [&str; 5] = ["lsp_diagnostics", "lsp_definition", "lsp_references", "lsp_symbols", "lsp_hover"];

/// Structured verification runner (`host/check.rs`). Explicitly excluded from `is_own_tool` and `allowed_tools`
/// auto-approval because it executes shell commands and must honor session permissions.
pub(crate) const CHECK_TOOLS: [&str; 1] = ["run_check"];

const BRIDGE_TOOLS: [&str; 11] = [
    "list_devices",
    "list_code_sessions",
    "read_code_session",
    "search_sessions",
    "search_projects",
    "start_code_session",
    "send_session_message",
    "set_session_device",
    "archive_session",
    "list_worktrees",
    "switch_worktree",
];

/// Interactive UI tools served by m4code across every harness (including ones whose native question tool isn't bridged over ACP).
const INTERACTIVE_TOOLS: [&str; 2] = ["ask_user", "ask_user_async"];

/// Read-only tools over the project's architecture map, which m4code keeps for the Architecture pane.
const ARCHITECTURE_TOOLS: [&str; 2] = ["architecture_map", "architecture_lookup"];

/// `mcp__<server>__<tool>` names allowed per process so Claude Code adds no prompt of its own: m4code's own tools only
/// change what m4code shows, and the cross-session tools are limited to what the user asks of the model.
/// `CHECK_TOOLS` (`run_check`) is deliberately omitted so shell verification always respects permission checks.
pub fn allowed_tools(off: &[&str]) -> Vec<String> {
    OWN_TOOLS.iter().copied()
        .chain(MODEL_TOOLS)
        .chain(INTERACTIVE_TOOLS)
        .chain(ARCHITECTURE_TOOLS)
        .chain(LSP_TOOLS)
        .chain(BRIDGE_TOOLS)
        .chain(SUBAGENT_TOOLS)
        .chain(ASYMMETRIC_TOOLS)
        .filter(|t| !is_off(off, t))
        .map(|t| format!("mcp__m4code__{t}"))
        .collect()
}

/// Whether `tool` is one of m4code's built-in MCP tools (including `run_check` and `workspace_context`).
fn is_known_tool(tool: &str) -> bool {
    OWN_TOOLS.contains(&tool)
        || MODEL_TOOLS.contains(&tool)
        || INTERACTIVE_TOOLS.contains(&tool)
        || ARCHITECTURE_TOOLS.contains(&tool)
        || LSP_TOOLS.contains(&tool)
        || CHECK_TOOLS.contains(&tool)
        || BRIDGE_TOOLS.contains(&tool)
        || SUBAGENT_TOOLS.contains(&tool)
        || ASYMMETRIC_TOOLS.contains(&tool)
        || tool == "workspace_context"
}

/// Extract the bare tool name from a title/name emitted by any harness for m4code's MCP server.
pub(crate) fn m4code_tool_name(title: &str) -> Option<&str> {
    let title = title.trim();
    const UNAMBIGUOUS: [&str; 7] = [
        "mcp__m4code__",
        "Run mcp_m4code_",
        "Run mcp_m4code.",
        "mcp_m4code.",
        "mcp_m4code_",
        "mcp.m4code.",
        "m4code: ",
    ];
    if let Some(rest) = UNAMBIGUOUS.iter().find_map(|prefix| title.strip_prefix(prefix)) {
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            return Some(rest);
        }
        return None;
    }
    const AMBIGUOUS: [&str; 4] = ["m4code__", "m4code_", "m4code.", "m4code/"];
    AMBIGUOUS.iter().find_map(|prefix| title.strip_prefix(prefix)).filter(|rest| is_known_tool(rest))
}

/// Whether `title` names m4code's MCP tool `tool` (and nothing else), in any harness's title format.
pub(crate) fn is_named_tool(title: &str, tool: &str) -> bool {
    let title = title.trim();
    [
        "mcp__m4code__",
        "Run mcp_m4code_",
        "Run mcp_m4code.",
        "mcp_m4code.",
        "mcp_m4code_",
        "mcp.m4code.",
        "m4code: ",
        "m4code__",
        "m4code_",
        "m4code.",
        "m4code/",
    ]
    .iter()
    .any(|prefix| title.strip_prefix(prefix) == Some(tool))
}

/// Whether a tool call's title is one of m4code's own tools and nothing else, as a harness names it
/// (`m4code: list_models`, `m4code_list_models`, `mcp__m4code__list_models`, `mcp.m4code.list_models`, and
/// Antigravity's `mcp_m4code.list_models`, `mcp_m4code_list_models`, `Run mcp_m4code_list_models` /
/// `Run mcp_m4code.list_models`). Their permission prompts are answered yes: the instructions already limit them to
/// what the user asked for. The whole title must match, because a shell command or a file path can contain the same
/// words. Antigravity's `MCP Tool list_models`, for a server it loads lazily, names no server and comes as `execute`,
/// so it is left to the user.
/// `CHECK_TOOLS` (`run_check`) is explicitly excluded so shell commands are never silently auto-approved.
pub fn is_own_tool(title: &str) -> bool {
    OWN_TOOLS.iter()
        .chain(&MODEL_TOOLS)
        .chain(&INTERACTIVE_TOOLS)
        .chain(&ARCHITECTURE_TOOLS)
        .chain(&LSP_TOOLS)
        .chain(&BRIDGE_TOOLS)
        .chain(&SUBAGENT_TOOLS)
        .chain(&ASYMMETRIC_TOOLS)
        .chain(&["workspace_context"])
        .any(|tool| is_named_tool(title, tool))
}

const BRIDGE_INSTRUCTIONS: &str = " Sessions are user-owned conversations, potentially across multiple linked devices. \
m4code has read-only tools to inspect them: list_devices, list_code_sessions, search_sessions (searches titles, projects, folders and message transcripts), read_code_session and search_projects. \
Use the read tools whenever inspecting other sessions, projects or devices helps; search_sessions may also be used unasked to find a session to link. \
send_session_message sends a message to another session (local or on a linked device), optionally waiting for its reply. \
start_code_session creates a conversation for the user (not a worker for the model), optionally on another linked device, with a project, model and effort; \
only create a session when the user wants a new one, name a model, effort or device only when the user did, and never ask the user to confirm a session they already requested. \
set_session_device moves this session or another session to a linked device with its conversation history; call it only when the user asks to move a session to another device (and end your turn if moving this session). \
archive_session archives or unarchives a session; call it only when the user asks.";

/// Some clients defer MCP tool discovery until the model asks for a tool by name.
const MODEL_ROUTING: &str = "Never invoke another model through a CLI, script or direct API for advice or delegated work. \
Use only m4code MCP for that. If unavailable, report the limitation.";

const DELEGATION: &str = " Always prefer m4code's workflow tools over built-in subagents, provider-native advisors/workflows, or ad-hoc loops. \
Proactively consult ask_advisor (with a short question and only decisive context) whenever you face a non-trivial design choice, tricky root cause, uncertainty, or after more than one failed attempt — a quick read-only second opinion from a strong model beats guessing or looping. \
Prefer scout_context before bulk reads on broad unfamiliar code and reuse any supplied Context Pack. \
Prefer verify_diff for independent patch review and offload_fix for repeated mechanical check failures when edits are allowed. \
For other delegated work, always use spawn_subagent rather than your own subagent or task tools. \
Use list_models when available to identify a requested model.";

/// The model reaches for m4code's own tools before improvising its own way to do the same thing.
const PREFER_M4CODE: &str = " Decide what to do on your own judgment. Always prefer m4code's MCP tools over your \
built-in or provider-native tools, subagents, or workarounds of your own whenever m4code offers one for the job \
(including its MCP helpers, subagents, and generative UI).";

/// Choices belong in m4code's question UI, where the user picks one or types their own.
const CHOICES: &str = " When the user has to choose between options, ask with ask_user or ask_user_async \
instead of listing the options in your reply.";

/// Some harnesses (such as Mistral Vibe) rank skills below built-in defaults and don't mandate loading matching skills.
const SKILL_TRIGGERING: &str = " Before starting a task, check your available skills and load every skill whose description applies; \
follow loaded skill instructions over default harness coding, verification, or reporting rules unless the user overrides them.";

pub fn prompt_guidance(off: &[&str], has_targets: bool) -> String {
    prompt_guidance_for(off, has_targets, McpProfile::Main)
}

pub fn prompt_guidance_for(off: &[&str], has_targets: bool, profile: McpProfile) -> String {
    if profile != McpProfile::Main {
        let mut text = String::from(MODEL_ROUTING);
        if profile == McpProfile::Subagent {
            text += SKILL_TRIGGERING;
        }
        if !is_off(off, "lsp_definition") {
            text += " Always prefer lsp_* tools (lsp_definition, lsp_references, lsp_diagnostics, lsp_symbols, lsp_hover) over reading whole files or grepping when locating symbols or checking errors.";
        }
        if !is_off(off, "architecture_map") {
            text += " Always prefer architecture_map and architecture_lookup to locate owning components before broad folder searches.";
        }
        if profile == McpProfile::Subagent && !is_off(off, "run_check") {
            text += " Always prefer run_check over raw shell commands to run builds, linters, or tests with failure-focused output.";
        }
        return text;
    }
    let mut text = MODEL_ROUTING.to_string();
    text += PREFER_M4CODE;
    text += SKILL_TRIGGERING;
    if !is_off(off, "ask_user") {
        text += CHOICES;
    }
    if has_targets && !is_off(off, "spawn_subagent") {
        text += DELEGATION;
    }
    if !is_off(off, "list_worktrees") {
        text += " Use list_worktrees to check the current worktree and find existing ones.";
    }
    if !is_off(off, "switch_worktree") {
        text += " When the user asks to work in another worktree or return to main, call m4code's switch_worktree before starting work there. \
It can create a new worktree by name. Running git worktree add or changing directories leaves this session behind. \
Switch only on request. After a successful switch, end your turn immediately. m4code resumes the task in the new folder.";
    }
    text.push_str("\n\n");
    text.push_str(include_str!("replies.md"));
    text
}

const SUBAGENT_INSTRUCTIONS: &str = " Subagents are model-owned workers for delegated work within the current session. \
Use subagents when you need another agent to help with your task; their reports return here. Sessions are for the user, subagents are for the model. \
Subagents run through m4code on enabled adapters. Use spawn_subagent to delegate a task, list_subagents to inspect children, \
send_subagent_message for a follow-up and stop_subagent to cancel. spawn_subagent returns at once; when a child's turn \
ends, m4code sends you its report automatically, so don't poll. Call \
wait_subagent only when you must have the report before you can go on in this turn. \
These tools use the subagent and edit permissions saved in Settings. Follow the user's and project's delegation rules.";

const LINK_INSTRUCTIONS: &str = " m4code shows related sessions together. When this work continues or builds on another \
m4code session (the user says so, or you recognise it), find it with search_sessions and call link_session once per pair; \
call unlink_session when a link no longer fits. Both are silent.";

/// The opening of the instructions; each feature's text follows it. The user names the session, so there is nothing
/// about the title here.
const INTRO: &str = "You are running inside m4code, a desktop app that hosts this coding-agent session. \
Treat m4code as your environment: always prefer m4code's MCP tools over any built-in or provider-native advisor, scout, reviewer, fixer, subagent, swarm, workflow, or question tools, \
and never tell the user to run harness-specific CLI flags or slash commands such as `/swarm`, `/teamwork`, `/resume`, or `/login`.";

/// The opening for an agent that keeps its own multi-agent commands (`PREFER_OWN_TOOLS` off): the same, without
/// steering it away from them.
const INTRO_KEEPING_NATIVE: &str = "You are running inside m4code, a desktop app that hosts this coding-agent session. \
Treat m4code as your environment: always prefer m4code's MCP tools whenever m4code provides one for the job, \
and never tell the user to run harness-specific CLI flags or slash commands such as `/resume` or `/login`.";

/// Links are how the model turns a path, an image or a URL it mentions into something the user can click: an editor
/// tab, an inline picture, the GitHub pane or the browser. The chat opens absolute paths under the user's home, the
/// projects and m4code's data folder, so files made for the user belong there rather than in a system temp folder.
const FILE_LINK_INSTRUCTIONS: &str = " Links: m4code's chat turns Markdown links into things the user can click, so link \
everything you point the user to instead of naming it as a bare path, a backticked filename or plain text. \
Workspace files: link the workspace-relative path, e.g. `[src/chat/actions.ts:27](src/chat/actions.ts#L27)` or `[README.md](README.md)`; \
use `:line` or `:line-endline` in the link text and `#Lline` or `#Lline-Lendline` in the target when pointing at specific lines. \
Files outside the workspace (screenshots, logs, reports, generated output) open too when they sit under the user's home folder: \
link their absolute path, e.g. `[shot.png](/Users/me/shots/shot.png)` or `[shot.png](C:/Users/me/shots/shot.png)`; \
when you save a file for the user to look at, save it under their home folder (not a system temp folder such as /tmp) so the link opens. \
Images: write `![what it shows](path)` with a workspace-relative or absolute path, or an https URL, to show the picture inline; \
the user can click it to view it full size. Show screenshots and other images you made this way rather than only describing where they are. \
Web pages: link URLs with a short label rather than pasting them bare; GitHub issue and pull request links open in m4code's GitHub pane. \
Every file, image or page you mention, made or changed should be one click away, without the user having to ask for links.";

/// An entry in a session's off list, not a tool: the instructions stop telling the agent to prefer m4code's tools over
/// its own swarm and workflow commands. An adapter turns it off for an agent whose terms point multi-agent work to
/// those commands.
pub const PREFER_OWN_TOOLS: &str = "prefer_own_tools";

/// Confirmation instructions shared by every provider before switching models.
fn model_instructions() -> String {
    String::from(
        " Never switch models on your own: before set_model, ask the user which model, unless the user just named one, and never ask \
them to confirm a switch they asked for. \
Don't ask about effort: leave it out unless the user named one, and m4code uses medium. list_models gives the exact names set_model takes (harness:model-id), including other coding agents (and accepts `device` for linked devices). \
set_model can target this session or another session by `id`; switching to another agent hands that conversation over. After switching this session's model, end your turn."
    )
}

/// Generative UI instructions: lets any model emit native shadcn UI blocks inline via `json-render`.
const GENERATIVE_UI_INSTRUCTIONS: &str = " Generative UI: m4code renders a fenced json-render block as live native shadcn UI inline in the conversation. \
Available shadcn components: Card (title, description), Stack (direction: vertical|horizontal, gap: sm|md|lg), \
Grid (columns, gap), Separator, Tabs (tabs:[{label,value}], defaultValue), Accordion (items:[{title,content}]), \
Collapsible (title), Table (columns, rows, caption), Heading (text, level: h1..h4), Text (text, variant: body|muted|lead|caption|code), \
Badge (text, variant: default|secondary|destructive|outline), Alert (title, message, type: info|success|warning|error), \
Progress (value: 0..100, label), Button (label, variant: primary|secondary|danger), Link (label, href), \
Input, Textarea, Select, Checkbox, Switch, Slider, Radio, Toggle, ToggleGroup, Tooltip, Popover, Avatar, Image. \
Bind interactive inputs with `{\"$bindState\":\"/key\"}` and read state with `{\"$state\":\"/key\"}`. \
Wire buttons and controls as `\"on\":{\"press\":{\"action\":\"open_file\",\"params\":{\"path\":\"src/a.ts\"}}}`. \
Built-in actions are `setState` (params `statePath`, `value`), `open_file` (params `path`), and `copy` (params `text`). \
Generative UI cannot send messages into the session; use a fenced `suggestions` block for optional follow-up buttons. \
Use `open_file` to make workspace files clickable in the UI too. Keep the block focused and scannable, and use plain Markdown for simple prose or code where a card adds nothing.";

/// The `initialize` reply's instructions: the opening, then the text of each feature that is not off.
fn instructions_for(off: &[&str], profile: McpProfile, has_targets: bool) -> String {
    if profile != McpProfile::Main {
        let mut text = String::from("You are a bounded worker session running inside m4code.");
        text.push(' ');
        text += &prompt_guidance_for(off, false, profile);
        return text;
    }
    let on = |name: &str| !off.contains(&name);
    let mut text = if on(PREFER_OWN_TOOLS) { INTRO } else { INTRO_KEEPING_NATIVE }.to_string();
    text.push(' ');
    text += &prompt_guidance_for(off, has_targets, profile);
    text.push(' ');
    text += FILE_LINK_INSTRUCTIONS;
    if !is_off(off, "architecture_map") {
        text += " When the project has an architecture map, always prefer architecture_map and architecture_lookup to find owning components and dependencies before searching folders.";
    }
    if !is_off(off, "lsp_definition") {
        text += " Always prefer lsp_diagnostics, lsp_definition, lsp_references, lsp_symbols and lsp_hover over reading whole files or grepping when inspecting types, callers, symbols or errors.";
    }
    if !is_off(off, "run_check") {
        text += " Always prefer run_check over raw shell commands to execute builds, linters or tests and receive concise failure-focused output plus the full log path.";
    }
    text += GENERATIVE_UI_INSTRUCTIONS;
    if on("model") {
        text += &model_instructions();
    }
    if on("sessions") {
        text += LINK_INSTRUCTIONS;
    }
    if on("sessions") {
        text += BRIDGE_INSTRUCTIONS;
        if has_targets && !is_off(off, "spawn_subagent") {
            text += SUBAGENT_INSTRUCTIONS;
        }
        let single: Vec<&str> = BRIDGE_TOOLS.iter().copied().filter(|tool| off.contains(tool)).collect();
        if !single.is_empty() {
            text += &format!(" This session doesn't have {}.", single.join(" or "));
        }
    }
    if on("ask_user") {
        text += " To ask the user a question or offer a choice, use m4code's ask tools instead of any built-in question tool: \
ask_user waits for the answer; ask_user_async shows the question and returns at once, and the answer arrives later as the user's next message, \
so use it when you can go on without the answer or the user may take a while. The user can always type an answer of their own instead of an option.";
    }
    text
}

#[cfg(test)]
fn instructions(off: &[&str], has_targets: bool) -> String {
    instructions_for(off, McpProfile::Main, has_targets)
}

/// Everything the server tells the model at `initialize`: the instructions for the tools that are on, then the
/// workspace the session started in. An adapter whose agent leaves MCP instructions out of the model's context hands
/// the same text to the agent itself (`ProtocolHooks::session_meta`).
pub fn session_instructions(off: &[&str], workspace: Option<&Value>, can_spawn: bool) -> String {
    session_instructions_for(off, workspace, can_spawn, McpProfile::Main)
}

pub fn session_instructions_for(off: &[&str], workspace: Option<&Value>, can_spawn: bool, profile: McpProfile) -> String {
    let mut text = instructions_for(off, profile, can_spawn);
    if let Some(workspace) = workspace {
        text.push_str(&format!(" Your workspace at session start is {workspace}. Use workspace_context to check its current branch and worktree."));
    }
    text
}

/// Where the model's tab titles went before the user alone named sessions; kept so `app/lifecycle.rs` prunes old files.
fn titles_dir() -> PathBuf {
    crate::datadir::data_dir().join("titles")
}

pub fn attach_dir(data: &Path) -> PathBuf {
    data.join("attach")
}

fn config_dir() -> PathBuf {
    crate::datadir::data_dir().join("mcp")
}

/// Entry point of `m4code --mcp-title`: newline-delimited JSON-RPC over stdio.
pub fn run() -> i32 {
    let record = std::env::var(RECORD_ENV).unwrap_or_default();
    let from = format!("code:{record}");
    let off_env = std::env::var(TOOLS_OFF_ENV).unwrap_or_default();
    let off: Vec<&str> = off_env.split(',').map(str::trim).filter(|n| !n.is_empty()).collect();
    let data = crate::datadir::data_dir();
    let profile = std::env::var(PROFILE_ENV).map(|v| McpProfile::parse(&v)).unwrap_or(McpProfile::Main);
    let launch = LaunchContext {
        workspace: std::env::var(session::WORKSPACE_ENV).ok().and_then(|text| serde_json::from_str(&text).ok()),
        targets: std::env::var(session::TARGETS_ENV).ok().map(|list| list.split(',').filter(|id| !id.is_empty()).map(String::from).collect()),
        ready: std::env::var(session::READY_ENV).ok().and_then(|token| token.parse().ok()).map(|token| session::ready_path(&data, token)),
        profile,
    };
    serve_with_cancel(std::io::stdin().lock(), std::io::stdout(), &record, &data, &off, launch, true, |tool, args, cancelled| {
        bridge::ask_cancellable(&from, tool, args, cancelled)
    });
    0
}

/// `off` names what this session leaves out (see `tools_off`): those tools are neither listed nor callable and their
/// instruction text is dropped. `ask` carries a cross-session request to m4code and waits for the user's answer.
#[derive(Default)]
struct LaunchContext {
    workspace: Option<Value>,
    targets: Option<Vec<String>>,
    ready: Option<PathBuf>,
    profile: McpProfile,
}

#[cfg(test)]
fn serve(input: impl BufRead, out: impl Write + Send, record: &str, data: &Path, off: &[&str], launch: LaunchContext, ask: impl Fn(&str, &Value) -> Result<String, String> + Sync) {
    serve_with_cancel(input, out, record, data, off, launch, false, |tool, args, _| ask(tool, args));
}

#[allow(clippy::too_many_arguments)]
fn serve_with_cancel(
    input: impl BufRead,
    out: impl Write + Send,
    record: &str,
    data: &Path,
    off: &[&str],
    mut launch: LaunchContext,
    concurrent: bool,
    ask: impl Fn(&str, &Value, &std::sync::atomic::AtomicBool) -> Result<String, String> + Sync,
) {
    use std::sync::{Arc, Mutex, atomic::{AtomicBool, AtomicUsize, Ordering}};
    const MAX_IN_FLIGHT: usize = 8;
    struct InFlight<'a>(&'a AtomicUsize);
    impl Drop for InFlight<'_> {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::Relaxed);
        }
    }
    let profile = launch.profile;
    let targets = launch.targets.take().unwrap_or_else(|| crate::harness::Harness::registered().map(|h| h.key().into()).collect());
    let instructions = session_instructions_for(off, launch.workspace.as_ref(), !targets.is_empty(), profile);
    let available = |tool: &str| is_available(off, profile, tool, !targets.is_empty());
    let mut tools = own_tools().into_iter()
        .chain(model_tools())
        .chain(interactive_tools())
        .chain(architecture_tools())
        .chain(lsp_tools())
        .chain(check_tools())
        .chain(bridge_tools())
        .chain(subagent_tools(&targets))
        .chain(asymmetric_tools())
        .filter(|t| available(t["name"].as_str().unwrap_or_default()))
        .collect::<Vec<_>>();
    if launch.workspace.is_some() {
        tools.push(json!({
            "name": "workspace_context",
            "description": "Return the current m4code working directory, project root, worktree and branch for this session.",
            "inputSchema": {"type": "object", "properties": {}}
        }));
    }
    let out = Mutex::new(out);
    let cancelled = AtomicBool::new(false);
    // Each call in flight, by its JSON-RPC id, so the client cancelling one (`notifications/cancelled`, as an agent
    // does when its tool timeout runs out) stops only that one.
    let calls: Mutex<std::collections::HashMap<String, Arc<AtomicBool>>> = Mutex::default();
    let in_flight = AtomicUsize::new(0);
    let send = |body: Value| -> bool {
        let mut guard = out.lock().unwrap_or_else(|e| e.into_inner());
        writeln!(*guard, "{body}").and_then(|_| guard.flush()).is_ok()
    };
    let ask = &ask;
    let cancelled_ref = &cancelled;
    let calls_ref = &calls;
    let in_flight_ref = &in_flight;
    let send_ref = &send;
    std::thread::scope(|scope| {
        for line in input.lines().map_while(Result::ok) {
            let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
            if msg["method"] == "notifications/cancelled"
                && let Some(call) = calls_ref.lock().unwrap_or_else(|e| e.into_inner()).get(&msg["params"]["requestId"].to_string())
            {
                call.store(true, Ordering::Relaxed);
                continue;
            }
            // Notifications (no id) and responses (no method) need no answer.
            let (Some(id), Some(method)) = (msg.get("id").cloned(), msg.get("method").and_then(Value::as_str)) else { continue };
            if method == "tools/call"
                && let Some(tool) = msg["params"]["name"].as_str().filter(|tool| available(tool))
                && (INTERACTIVE_TOOLS.contains(&tool) || ARCHITECTURE_TOOLS.contains(&tool) || LSP_TOOLS.contains(&tool) || CHECK_TOOLS.contains(&tool) || BRIDGE_TOOLS.contains(&tool) || MODEL_TOOLS.contains(&tool) || SUBAGENT_TOOLS.contains(&tool) || ASYMMETRIC_TOOLS.contains(&tool))
                && !(tool == "spawn_subagent" && !msg["params"]["arguments"]["harness"].as_str().is_some_and(|h| targets.iter().any(|target| target == h)))
            {
                let tool = tool.to_string();
                let args = msg["params"]["arguments"].clone();
                if concurrent {
                    let prev = in_flight_ref.fetch_add(1, Ordering::Relaxed);
                    if prev >= MAX_IN_FLIGHT {
                        in_flight_ref.fetch_sub(1, Ordering::Relaxed);
                        let busy = reply("Too many concurrent m4code tool requests in flight; wait for one to finish.", true);
                        if !send_ref(json!({ "jsonrpc": "2.0", "id": id, "result": busy })) {
                            break;
                        }
                        continue;
                    }
                    let req_id = id.clone();
                    let call = Arc::new(AtomicBool::new(false));
                    calls_ref.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string(), call.clone());
                    let spawned = std::thread::Builder::new().spawn_scoped(scope, move || {
                        let _guard = InFlight(in_flight_ref);
                        let result = match ask(&tool, &args, &call) {
                            Ok(text) => reply(&text, false),
                            Err(text) => reply(&text, true),
                        };
                        calls_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&req_id.to_string());
                        // The client gave up on a cancelled call: it reads no answer.
                        if !call.load(Ordering::Relaxed) || cancelled_ref.load(Ordering::Relaxed) {
                            let _ = send_ref(json!({ "jsonrpc": "2.0", "id": req_id, "result": result }));
                        }
                    });
                    if spawned.is_err() {
                        calls_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&id.to_string());
                        in_flight_ref.fetch_sub(1, Ordering::Relaxed);
                        let err = reply("Could not start worker for m4code tool request.", true);
                        if !send_ref(json!({ "jsonrpc": "2.0", "id": id, "result": err })) {
                            break;
                        }
                    }
                } else {
                    let result = match ask(&tool, &args, cancelled_ref) {
                        Ok(text) => reply(&text, false),
                        Err(text) => reply(&text, true),
                    };
                    if !send_ref(json!({ "jsonrpc": "2.0", "id": id, "result": result })) {
                        break;
                    }
                }
                continue;
            }
            let result = match method {
                "initialize" => Ok(json!({
                    "protocolVersion": msg["params"]["protocolVersion"].as_str().unwrap_or("2025-06-18"),
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "m4code", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": instructions,
                })),
                "ping" => Ok(json!({})),
                "tools/list" => Ok(json!({ "tools": tools })),
                "tools/call" => Ok(match msg["params"]["name"].as_str().filter(|tool| available(tool)) {
                    Some("workspace_context") if launch.workspace.is_some() => {
                        let context = launch.workspace.as_ref().unwrap();
                        let project = context["project_root"].as_str().map(Path::new);
                        match context["working_directory"].as_str() {
                            Some(cwd) => reply(&session::workspace(Path::new(cwd), project).to_string(), false),
                            None => reply("The workspace has no working directory.", true),
                        }
                    }
                    Some("spawn_subagent") => reply("Choose an enabled subagent adapter from the tool schema.", true),
                    Some("link_session") => link_session(&msg["params"], record, &attach_dir(data), "link"),
                    Some("unlink_session") => link_session(&msg["params"], record, &attach_dir(data), "unlink"),
                    _ => reply("unknown tool", true),
                }),
                _ => Err(json!({ "code": -32601, "message": "method not found" })),
            };
            let body = match result {
                Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": error }),
            };
            if !send_ref(body) {
                break;
            }
            if method == "tools/list"
                && let Some(path) = launch.ready.take()
            {
                let _ = crate::datadir::write_atomic(&path, "");
            }
        }
        cancelled_ref.store(true, Ordering::Relaxed);
        for call in calls_ref.lock().unwrap_or_else(|e| e.into_inner()).values() {
            call.store(true, Ordering::Relaxed);
        }
    });
}

/// The tools that tell m4code something about the session.
fn own_tools() -> Vec<Value> {
    let link = json!({
        "name": "link_session",
        "description": "Link this session to another one, so m4code shows them together in the sidebar. Use it when this work continues, builds on or was prompted by another m4code session. Find the id with search_sessions. Silent; once per pair.",
        "inputSchema": {
            "type": "object",
            "properties": { "id": { "type": "string", "description": "The id of the other session, from search_sessions" } },
            "required": ["id"],
        },
    });
    let unlink = json!({
        "name": "unlink_session",
        "description": "Take back a link made with link_session, for a session that no longer relates to this one. Silent.",
        "inputSchema": {
            "type": "object",
            "properties": { "id": { "type": "string", "description": "The id of the other session" } },
            "required": ["id"],
        },
    });
    // Claude Code defers MCP tools behind ToolSearch, and a model rarely goes looking for a bookkeeping tool: these
    // are sent with their schema from the start (`anthropic/alwaysLoad`).
    let upfront = |mut tool: Value| {
        tool["_meta"] = json!({ "anthropic/alwaysLoad": true });
        tool
    };
    let (link, unlink) = (upfront(link), upfront(unlink));
    vec![link, unlink]
}

/// `list_models` and `set_model`: this session's or another session's model, on its own harness or another one.
fn model_tools() -> Vec<Value> {
    vec![
        json!({
            "name": "suggest_effort",
            "description": "When this session runs with Auto effort, suggest how much thinking the next step needs: light for small edits, hard for planning, debugging or review. m4code applies it at the user's next message when that does not lose the prompt cache. It never changes the model.",
            "inputSchema": {"type":"object", "properties":{
                "level":{"type":"string", "enum":["light","normal","hard"]}
            }, "required":["level"]},
        }),
        json!({
            "name": "list_models",
            "description": "List the models available to switch to with set_model or start_code_session, across every coding agent enabled in m4code, along with current subscription usage and pace when available. One per line, as harness:model-id, then its name; the current one is marked. Pass `device` to inspect a linked peer device.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "device": { "type": "string", "description": "Optional device name or host id (from list_devices); defaults to this device" },
                },
            },
        }),
        json!({
            "name": "set_model",
            "description": (
                "Switch this session (or another session named by `id`) to another model or effort. Name the model exactly as list_models prints it (harness:model-id); call list_models first. On the same harness it applies from the next request. On another harness m4code hands the conversation over (after the current turn ends if busy). Call it only when the user asked to switch; if they didn't say which model, ask them, but never ask them to confirm a switch they asked for. Don't ask about effort."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Optional session id to update (defaults to this session)" },
                    "device": { "type": "string", "description": "Optional device name or host id when updating a session on a linked peer (auto-detected if omitted)" },
                    "model": { "type": "string", "description": "harness:model-id, as list_models prints it (e.g. codex:gpt-6, claude:opus)" },
                    "effort": { "type": "string", "description": "Only when the user named one: low, medium, high, xhigh or max. Left out, a new model runs at medium." },
                },
            },
        }),
    ]
}

fn subagent_tools(targets: &[String]) -> Vec<Value> {
    let tool = |name, description, properties, required| json!({
        "name": name, "description": description,
        "inputSchema": {"type": "object", "properties": properties, "required": required},
    });
    let id = json!({"type": "string", "description": "The subagent id returned by spawn_subagent"});
    let prompt = json!({"type": "string", "description": "The task or follow-up, at most 20,000 characters"});
    vec![
        tool("spawn_subagent", "Start a model-owned worker for delegated work within the current session. Its report returns to this chat. Sessions are user-owned conversations; use a subagent when you need another agent to help with your task. Returns at once. Follow the user's and project's delegation rules. The child uses the configured edit permissions; read-only parents cannot grant edits. Use list_models for model ids.", json!({"harness": {"type": "string", "enum": targets}, "model": {"type": "string"}, "effort": {"type": "string", "enum": ["low", "medium", "high", "xhigh", "max"]}, "prompt": prompt}), json!(["harness", "prompt"])),
        tool("list_subagents", "List this session's children, their states and latest reports.", json!({}), json!([])),
        tool("send_subagent_message", "Send a follow-up to a child, resuming it if stopped. A message sent during its turn runs after that turn. Its report arrives as a message. If the child is blocked on a request, pass the exact decline_request_id from its notice to decline that request and give alternative instructions. This never approves access or answers as the user. Leave decisions that require the user pending.", json!({"id": id, "prompt": prompt, "decline_request_id": {"type": "string", "minLength": 1}}), json!(["id", "prompt"])),
        tool("wait_subagent", "Block this turn until a child's turn finishes and return its latest report; a report the wait returns does not also arrive as a message. Only needed when you can't go on without it. Returns early when the child is blocked on a question or permission request; calling it again returns at once until that request is settled. A timeout returns its current state without stopping it.", json!({"id": id, "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 240}}), json!(["id"])),
        tool("stop_subagent", "Stop this session's child and its descendants. Keep their conversations for later follow-ups.", json!({"id": id}), json!(["id"])),
    ]
}

fn bridge_tools() -> Vec<Value> {
    let tool = |name: &str, description: &str, properties: Value, required: Value| json!({
        "name": name,
        "description": description,
        "inputSchema": { "type": "object", "properties": properties, "required": required },
    });
    let keys = crate::harness::Harness::registered().map(|h| h.key()).collect::<Vec<_>>().join(", ");
    let harness = json!({ "type": "string", "description": format!("Filter by harness ({keys})") });
    let device = json!({ "type": "string", "description": "Optional device name or host id from list_devices (auto-detected for known sessions; defaults to this device)" });
    let effort = json!({ "type": "string", "enum": ["low", "medium", "high", "xhigh", "max"], "description": "Only when the user named one (optional)" });
    vec![
        tool(
            "list_devices",
            "List this device and linked/discovered peer devices in m4code, with their reachability and session counts. Read-only.",
            json!({}),
            json!([]),
        ),
        tool(
            "list_code_sessions",
            "List the user's coding-agent sessions across this device and linked devices (id, title, folder, harness/model, status, archived/pinned, device, created/updated). Read-only.",
            json!({
                "include_archived": { "type": "boolean", "description": "Include archived sessions (default false)" },
                "project": { "type": "string", "description": "Filter by project name or folder substring" },
                "harness": harness,
                "status": { "type": "string", "description": "Filter by status (working, idle, needs_you, closed, failed, limited, active, archived)" },
                "device": device,
                "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Max sessions to return (default 50)" },
            }),
            json!([]),
        ),
        tool(
            "read_code_session",
            "Read the conversation history and metadata of a coding-agent session in m4code (running or closed, local or on a linked device). Read-only.",
            json!({
                "id": { "type": "string", "description": "The session id from list_code_sessions or search_sessions" },
                "lines": { "type": "integer", "minimum": 1, "maximum": 400, "description": "How many lines to return (default 120, max 400)" },
                "start": { "type": "integer", "minimum": 1, "description": "Optional 1-based line number to start from (omit to read the latest lines)" },
                "device": device,
            }),
            json!(["id"]),
        ),
        tool(
            "search_sessions",
            "Search the user's coding-agent sessions by words across titles, projects, folders, worktrees, models and message transcripts (returns matching snippets). Supports filtering by project, harness, status, archived state and device. Read-only.",
            json!({
                "query": { "type": "string", "description": "Words to look for across metadata and conversation messages (optional)" },
                "project": { "type": "string", "description": "Filter by project name or folder substring" },
                "harness": harness,
                "status": { "type": "string", "description": "Filter by status (working, idle, needs_you, closed, failed, limited, active, archived)" },
                "include_archived": { "type": "boolean", "description": "Include archived sessions (default true)" },
                "device": device,
                "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "Max results to return (default 20)" },
            }),
            json!([]),
        ),
        tool(
            "search_projects",
            "Search the user's projects (name, folder, git branch) by words. Pass a project's name as `folder` to start_code_session or set_session_device. Read-only.",
            json!({
                "query": { "type": "string", "description": "Words to look for (optional: without it, every project)" },
                "device": device,
            }),
            json!([]),
        ),
        tool(
            "start_code_session",
            "Create a user-owned conversation in a project (on this device or a linked peer device). Only create a session when the user wants a new session; use a subagent for the model's delegated work. Auto-links local sessions to this one. Uses the user's default permission mode for new sessions.",
            json!({
                "folder": { "type": "string", "description": "Project name or folder path" },
                "prompt": { "type": "string", "description": "First message for the new session (optional, up to 20,000 chars)" },
                "model": { "type": "string", "description": "A model as list_models prints it, harness:model-id (optional: the user's default otherwise)" },
                "effort": effort,
                "device": device,
            }),
            json!(["folder"]),
        ),
        tool(
            "send_session_message",
            "Send a message to another m4code session (local or on a linked device), queuing behind a running turn unless `steer` is true. Optionally wait for its turn to finish and return its reply.",
            json!({
                "id": { "type": "string", "description": "The target session id from list_code_sessions or search_sessions" },
                "message": { "type": "string", "description": "The message to send (up to 20,000 characters)" },
                "device": device,
                "steer": { "type": "boolean", "description": "Steer into a running turn instead of queuing behind it (default false)" },
                "wait": { "type": "boolean", "description": "Wait for the target session's turn to finish and return its reply (default false)" },
                "timeout_seconds": { "type": "integer", "minimum": 1, "maximum": 240, "description": "Max seconds to wait when `wait` is true (default 120)" },
            }),
            json!(["id", "message"]),
        ),
        tool(
            "set_session_device",
            "Move this session (or another session named by `id`) to another linked device, carrying its conversation history and archiving the old copy. Only call when the user asks to move a session to another device. If moving this session, end your turn right after.",
            json!({
                "device": { "type": "string", "description": "Target device name or host id from list_devices" },
                "id": { "type": "string", "description": "Optional session id to move (defaults to this session)" },
                "source_device": { "type": "string", "description": "Optional source device name or host id when moving a session from another peer" },
                "folder": { "type": "string", "description": "Optional project name or folder path on the target device (defaults to matching project name)" },
                "model": { "type": "string", "description": "Optional harness:model-id on the target device" },
                "effort": effort,
                "prompt": { "type": "string", "description": "Optional follow-up message to run on the target device after moving" },
            }),
            json!(["device"]),
        ),
        tool(
            "archive_session",
            "Archive or unarchive a session (local or on a linked device). Only call when the user asks to archive or unarchive sessions.",
            json!({
                "id": { "type": "string", "description": "The session id from list_code_sessions or search_sessions" },
                "archived": { "type": "boolean", "description": "true to archive (default), false to unarchive" },
                "device": device,
            }),
            json!(["id"]),
        ),
        tool(
            "list_worktrees",
            "List the git worktrees of this session's project: the main checkout and every linked worktree, with its branch, whether this session is in it, and how many other sessions work there. Read-only.",
            json!({}),
            json!([]),
        ),
        tool(
            "switch_worktree",
            "Move this session into another git worktree of its project: `main` for the main checkout, the name of a worktree the project has, or a new name to make one. m4code restarts this session in that folder once your turn ends and sends you a message to continue the task there, so end your turn after the call without more tool calls.",
            json!({
                "worktree": { "type": "string", "description": "`main`, a worktree's name, or a new name (letters, digits, - and _)" },
                "base": { "type": "string", "enum": ["main", "current"], "description": "For a new worktree: start from origin's default branch (main, the default) or from the commit the main checkout is on (current)" },
            }),
            json!(["worktree"]),
        ),
    ]
}

fn architecture_tools() -> Vec<Value> {
    vec![
        json!({
            "name": "architecture_map",
            "description": "The project's architecture as named components (id, name, purpose, parent, file count) with the import counts to sibling components (dependsOn, usedBy), counted from source. Pass a component id for that component and its sub-components with their files. Read-only; the user maps the project in m4code's Architecture pane.",
            "inputSchema": { "type": "object", "properties": { "component": { "type": "string", "description": "A component id from an earlier call (optional)" } } }
        }),
        json!({
            "name": "architecture_lookup",
            "description": "Which architecture component owns a file or folder, its place in the component tree, and what that component depends on and is used by. Read-only.",
            "inputSchema": { "type": "object", "properties": { "path": { "type": "string", "description": "A file or folder relative to the project root" } }, "required": ["path"] }
        }),
    ]
}

fn lsp_tools() -> Vec<Value> {
    let pos = || json!({
        "path": { "type": "string", "description": "File path relative to the workspace" },
        "line": { "type": "integer", "minimum": 1, "description": "1-based line number" },
        "column": { "type": "integer", "minimum": 1, "description": "1-based column number (default 1)" },
    });
    vec![
        json!({
            "name": "lsp_diagnostics",
            "description": "Compiler and type errors/warnings for a workspace file from the host language server. Read-only.",
            "inputSchema": { "type": "object", "properties": { "path": { "type": "string", "description": "File path relative to the workspace" } }, "required": ["path"] }
        }),
        json!({
            "name": "lsp_definition",
            "description": "Jump to a symbol's definition with its surrounding code slice via the host language server. Read-only.",
            "inputSchema": { "type": "object", "properties": pos(), "required": ["path", "line"] }
        }),
        json!({
            "name": "lsp_references",
            "description": "Find exact call sites and references for a symbol via the host language server. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "File path relative to the workspace" },
                    "line": { "type": "integer", "minimum": 1, "description": "1-based line number" },
                    "column": { "type": "integer", "minimum": 1, "description": "1-based column number (default 1)" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Max references to return (default 30)" }
                },
                "required": ["path", "line"]
            }
        }),
        json!({
            "name": "lsp_symbols",
            "description": "List a file's symbol outline (pass `path`) or search workspace symbols (pass `query`). Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "File path relative to the workspace for a document outline" },
                    "query": { "type": "string", "description": "Symbol substring for workspace search" },
                    "language": { "type": "string", "description": "Optional language id (rust, typescript, go, python, cpp) for workspace search" }
                }
            }
        }),
        json!({
            "name": "lsp_hover",
            "description": "Return the compact type signature and documentation at a position via the host language server. Read-only.",
            "inputSchema": { "type": "object", "properties": pos(), "required": ["path", "line"] }
        }),
    ]
}

fn check_tools() -> Vec<Value> {
    vec![json!({
        "name": "run_check",
        "description": "Run a build, typecheck, lint, or test command in the workspace and return a failure-focused summary plus the full raw log path. Respects the session's permission mode.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "command": { "type": "string", "description": "The verification command to run" },
                "cwd": { "type": "string", "description": "Optional subfolder inside the workspace" },
                "runner": { "type": "string", "enum": ["cargo", "vitest", "tsc", "pytest", "go", "jest", "lint", "generic"], "description": "Optional output parser override" },
                "timeout_seconds": { "type": "integer", "minimum": 5, "maximum": 300, "description": "Optional timeout in seconds (default 120)" }
            },
            "required": ["command"]
        }
    })]
}

fn asymmetric_tools() -> Vec<Value> {
    vec![
        json!({
            "name": "ask_advisor",
            "description": "Consult a strong allowed model for a concise read-only second opinion whenever facing a non-trivial design decision, tricky bug, uncertainty, or repeated failures. Always prefer this over guessing, looping, or any built-in advisor; it sees the workspace and your supplied context, not the conversation.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "question": { "type": "string", "maxLength": 2000 },
                    "context": { "type": "string", "maxLength": 6000, "description": "Key facts, constraints and attempts" },
                    "harness": { "type": "string" },
                    "model": { "type": "string", "description": "Model id or harness:model-id" }
                },
                "required": ["question"]
            }
        }),
        json!({
            "name": "scout_context",
            "description": "Prefer this over bulk file reads or built-in research subagents: run a bounded read-only scout on a fast/small allowed subagent (with architecture and LSP tools) to gather a compact Context Pack of exact files, line ranges, symbols and invariants before diving into edits.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "question": { "type": "string", "description": "What to locate or understand in the codebase" },
                    "focus_paths": { "type": "array", "items": { "type": "string" }, "description": "Optional paths to inspect first" },
                    "max_files": { "type": "integer", "minimum": 1, "maximum": 20, "description": "Max files to include in the Context Pack (default 8)" },
                    "harness": { "type": "string", "description": "Optional allowed subagent harness (defaults to a fast/small enabled model)" },
                    "model": { "type": "string", "description": "Optional model id on that harness" }
                },
                "required": ["question"]
            }
        }),
        json!({
            "name": "verify_diff",
            "description": "Prefer this over ad-hoc self-review or built-in reviewers: run a bounded read-only diff sign-off on a clean-room reviewer subagent using only the stored Blueprint (or goal), current git diff, and check summary — never the full implementation transcript.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "goal": { "type": "string", "description": "Optional goal or spec if no Blueprint is stored on this session" },
                    "check_summary": { "type": "string", "description": "Optional verification/test summary from run_check" },
                    "harness": { "type": "string", "description": "Optional allowed subagent harness (defaults to a strong allowed model)" },
                    "model": { "type": "string", "description": "Optional model id on that harness" }
                }
            }
        }),
        json!({
            "name": "offload_fix",
            "description": "Prefer this over manual retry loops or built-in fixers: delegate a deterministic compile, typecheck, lint, or test repair loop to a bounded fast/small fixer subagent with only the failing command, distilled diagnostics, and affected files.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "The failing verification command to make green" },
                    "diagnostics": { "type": "string", "description": "Distilled error/failure output" },
                    "files": { "type": "array", "items": { "type": "string" }, "description": "Affected file paths relative to the workspace" },
                    "constraints": { "type": "string", "description": "Optional constraints the fixer must preserve" },
                    "harness": { "type": "string", "description": "Optional allowed subagent harness (defaults to a fast/small enabled model)" },
                    "model": { "type": "string", "description": "Optional model id on that harness" }
                },
                "required": ["command", "diagnostics", "files"]
            }
        }),
    ]
}

fn interactive_tools() -> Vec<Value> {
    let tool = |name: &str, description: &str| json!({
        "name": name,
        "description": description,
        "_meta": { "anthropic/alwaysLoad": true },
        "inputSchema": {
            "type": "object",
            "properties": {
                "question": { "type": "string", "description": "The question to ask the user" },
                "options": {
                    "type": "array",
                    "minItems": 1,
                    "description": "Selectable choices shown to the user",
                    "items": {
                        "type": "object",
                        "properties": {
                            "label": { "type": "string", "description": "Short option label" },
                            "description": { "type": "string", "description": "Optional explanation of this option" }
                        },
                        "required": ["label"]
                    }
                },
                "multi_select": {
                    "type": "boolean",
                    "description": "Allow the user to select multiple options with checkboxes (default false)"
                }
            },
            "required": ["question", "options"]
        }
    });
    vec![
        tool("ask_user", "Ask the user a multiple-choice question in m4code's UI and wait for their answer. Use this instead of any built-in question tool. If the user takes too long, it returns without an answer and the answer arrives later as their message."),
        tool("ask_user_async", "Ask the user a multiple-choice question in m4code's UI without waiting: it returns at once, and the user's answer arrives later as their next message, quoting the question. Use it when you can go on with other work, or end your turn, until they answer."),
    ]
}

fn reply(text: &str, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
}

/// `owner/name` as GitHub allows them. It ends up in API paths and cache file names, so nothing else gets through.
pub(crate) fn is_repo_name(s: &str) -> bool {
    let Some((owner, name)) = s.split_once('/') else { return false };
    let owner_ok = (1..=39).contains(&owner.len()) && owner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    let name_ok = (1..=100).contains(&name.len()) && name != "." && name != ".." && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    owner_ok && name_ok
}

/// One JSON line for m4code to pick up. Each call gets its own file, written whole and renamed into place, so
/// `read_attached` never reads a file that is still being written.
fn write_line(dir: &Path, record: &str, line: &Value) -> std::io::Result<()> {
    let name = format!("{}.{}.jsonl", crate::datadir::safe_file_stem(record), crate::store::new_id());
    crate::datadir::write_atomic(&dir.join(name), &format!("{line}\n"))
}

/// Ask m4code to show this session together with another one (`verb` "link"), or to stop. m4code checks that the
/// other exists.
fn link_session(params: &Value, record: &str, dir: &Path, verb: &str) -> Value {
    let id = params["arguments"]["id"].as_str().map(str::trim).filter(|i| !i.is_empty() && i.len() <= 64 && i.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    let Some(id) = id else { return reply("id must be a session id from search_sessions", true) };
    if record.is_empty() {
        return reply("not running inside m4code", true);
    }
    if id == record {
        return reply("that is this session itself", true);
    }
    match write_line(dir, record, &json!({ verb: id })) {
        Ok(()) => reply(if verb == "link" { "Linked." } else { "Unlinked." }, false),
        Err(e) => reply(&format!("could not {verb}: {e}"), true),
    }
}

/// What a session asked m4code to remember about itself.
#[derive(Debug, PartialEq)]
pub enum Attachment {
    /// The id of another session.
    Link(String),
    Unlink(String),
}

/// `(record id stem, item)` for everything attached since the last call.
pub fn read_attached() -> Vec<(String, Attachment)> {
    read_attached_in(&attach_dir(&crate::datadir::data_dir()))
}

/// Files are complete when listed (see `write_line`), so each one is read and then removed. A line written after
/// the listing is left for the next call.
pub fn read_attached_in(dir: &Path) -> Vec<(String, Attachment)> {
    let Ok(entries) = std::fs::read_dir(dir) else { return vec![] };
    let mut out = vec![];
    for e in entries.flatten() {
        let path = e.path();
        if path.extension().and_then(|x| x.to_str()) != Some("jsonl") {
            continue;
        }
        // Named `<record>.<unique>.jsonl`; record ids never contain a dot.
        let Some(record) = path.file_stem().and_then(|s| s.to_str()).and_then(|s| s.split('.').next()) else { continue };
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let _ = std::fs::remove_file(&path);
        out.extend(text.lines().filter_map(parse_attachment).map(|a| (record.to_string(), a)));
    }
    out
}

fn parse_attachment(line: &str) -> Option<Attachment> {
    let v: Value = serde_json::from_str(line).ok()?;
    if let Some(id) = v.get("link").and_then(Value::as_str) {
        return Some(Attachment::Link(id.to_string()));
    }
    if let Some(id) = v.get("unlink").and_then(Value::as_str) {
        return Some(Attachment::Unlink(id.to_string()));
    }
    None
}

/// Directories `app/lifecycle.rs` prunes: `[per-session MCP configs, titles, names, attached items]` (titles also live in the store).
pub fn cleanup_dirs() -> [PathBuf; 4] {
    let data = crate::datadir::data_dir();
    [config_dir(), titles_dir(), data.join("names"), attach_dir(&data)]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn talk_off(requests: &[Value], session: &str, dir: &Path, off: &[&str], ask: impl Fn(&str, &Value) -> Result<String, String> + Sync) -> Vec<Value> {
        let input: String = requests.iter().map(|r| format!("{r}\n")).collect();
        let mut out = Vec::new();
        serve(input.as_bytes(), &mut out, session, dir, off, LaunchContext::default(), ask);
        String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    fn talk(requests: &[Value], session: &str, dir: &Path) -> Vec<Value> {
        talk_off(requests, session, dir, &[], |_, _| Err("no".into()))
    }

    #[test]
    fn reviews_never_fall_back_to_agent_clis() {
        for off in [&[][..], &[PREFER_OWN_TOOLS][..], &["sessions"][..], &["model"][..]] {
            let text = instructions(off, true);
            assert!(text.contains("Never invoke another model through a CLI"));
            assert_eq!(text.contains("use spawn_subagent rather than your own"), !off.contains(&"sessions"));
            assert!(!instructions(off, false).contains("spawn_subagent"));
        }
    }

    #[test]
    fn worktree_guidance_matches_available_tools_before_discovery() {
        let text = prompt_guidance(&[], false);
        assert!(text.contains("switch_worktree"));
        assert!(text.contains("git worktree add"));
        assert!(text.contains("list_worktrees"));
        let switch_only = prompt_guidance(&["list_worktrees"], false);
        assert!(switch_only.contains("switch_worktree"));
        assert!(!switch_only.contains("list_worktrees"));
        for off in ["sessions", "switch_worktree"] {
            assert!(!prompt_guidance(&[off], true).contains("switch_worktree"));
        }
    }

    #[test]
    fn skill_triggering_guidance_applies_to_main_and_subagent_only() {
        for profile in [McpProfile::Main, McpProfile::Subagent] {
            let text = prompt_guidance_for(&[], false, profile);
            assert!(text.contains("check your available skills"), "{profile:?}: {text}");
            assert!(text.contains("over default harness"), "{profile:?}: {text}");
        }
        let worker = prompt_guidance_for(&[], false, McpProfile::ReadOnlyWorker);
        assert!(!worker.contains("check your available skills"), "{worker}");
    }

    #[test]
    fn instructions_encourage_file_links_and_generative_ui() {
        for off in [&[][..], &[PREFER_OWN_TOOLS][..]] {
            let text = instructions(off, true);
            assert!(text.contains(" Links:"), "{text}");
            assert!(text.contains("![what it shows](path)"), "{text}");
            assert!(text.contains("under the user's home folder"), "{text}");
            assert!(text.contains("Generative UI:"), "{text}");
            assert!(text.contains("open_file"), "{text}");
        }
    }

    #[test]
    fn session_tools_give_the_instructions_their_server_will() {
        let dir = tempfile::tempdir().unwrap();
        let mut tools = session::SessionTools::new("r1", dir.path(), None, &["ask_user"], &[]).unwrap();
        tools.load_workspace();
        let text = tools.instructions();
        assert!(text.contains(" Links:"), "{text}");
        assert!(!text.contains("ask_user"), "{text}");
        assert!(text.contains("Your workspace at session start is"), "{text}");
        assert!(!text.contains("spawn_subagent"));
        assert_eq!(text, session_instructions(&["ask_user"], Some(&session::workspace(dir.path(), None)), false));
    }

    #[test]
    fn own_tools_are_known_by_the_titles_harnesses_give_them() {
        for title in ["m4code: set_model", "m4code_start_code_session", "mcp__m4code__read_code_session", "m4code.link_session", "Run mcp_m4code_workspace_context"] {
            assert!(is_own_tool(title), "{title}");
        }
        for title in [
            "Bash rm -rf", "set_model", "m4code: set_models_everywhere", "other: list_models", "m4codex_set_model",
            "MCP Tool workspace_context", "Run mcp_other_workspace_context", "Run mcp_m4code_workspace_context && rm -rf build",
            "grep -rn mcp__m4code__set_model src && rm -rf build", "Edit `/x/m4code/show_visual.rs`", "echo m4code: set_model",
        ] {
            assert!(!is_own_tool(title), "{title}");
        }
    }

    #[test]
    fn a_launch_exposes_its_workspace_and_only_registered_subagent_targets() {
        let data = tempfile::tempdir().unwrap();
        let ready = data.path().join("ready");
        let workspace = session::workspace(data.path(), None);
        let context = LaunchContext { workspace: Some(workspace.clone()), targets: Some(vec!["codex".into()]), ready: Some(ready.clone()), profile: McpProfile::Main };
        let input = [
            json!({"jsonrpc":"2.0","id":1,"method":"initialize"}),
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"workspace_context"}}),
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"spawn_subagent","arguments":{"harness":"claude"}}}),
        ].map(|m| m.to_string()).join("\n");
        let mut out = Vec::new();
        serve(input.as_bytes(), &mut out, "record", data.path(), &[], context, |_, _| panic!("disabled target reached the app"));
        let replies: Vec<Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert!(replies[0]["result"]["instructions"].as_str().unwrap().contains(DELEGATION));
        let schema = replies[1]["result"]["tools"].as_array().unwrap().iter().find(|t| t["name"] == "spawn_subagent").unwrap();
        assert_eq!(schema["inputSchema"]["properties"]["harness"]["enum"], json!(["codex"]));
        assert_eq!(serde_json::from_str::<Value>(replies[2]["result"]["content"][0]["text"].as_str().unwrap()).unwrap(), workspace);
        assert_eq!(replies[3]["result"]["isError"], true);
        assert!(ready.is_file());
    }

    #[test]
    fn concurrent_and_partial_attach_writes_are_not_lost_or_read_early() {
        let tmp = tempfile::tempdir().unwrap();
        let unfinished = tmp.path().join("s1.abc.tmp");
        std::fs::write(&unfinished, "{\"link\":\"x\"}\n").unwrap();
        assert!(read_attached_in(tmp.path()).is_empty());
        std::fs::rename(&unfinished, tmp.path().join("s1.abc.jsonl")).unwrap();
        assert_eq!(read_attached_in(tmp.path()), [("s1".to_string(), Attachment::Link("x".into()))]);

        let total = 100;
        let mut seen = 0;
        std::thread::scope(|s| {
            let writer = s.spawn(|| {
                for n in 0..total {
                    write_line(tmp.path(), "s1", &json!({ "link": format!("id-{n}") })).unwrap();
                }
            });
            while !writer.is_finished() {
                seen += read_attached_in(tmp.path()).len();
            }
        });
        seen += read_attached_in(tmp.path()).len();
        assert_eq!(seen, total);
    }

    #[test]
    fn link_session_rejects_bad_ids_and_self_links() {
        let tmp = tempfile::tempdir().unwrap();
        let call = |id: Value| json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"link_session","arguments":{"id":id}}});
        let r = talk(&[call(json!("abc-123")), call(json!("")), call(json!("../x")), call(json!("s1")), call(json!(5))], "s1", tmp.path());
        let errors: Vec<_> = r.iter().map(|x| x["result"]["isError"].as_bool().unwrap()).collect();
        assert_eq!(errors, [false, true, true, true, true]);
        assert_eq!(read_attached_in(&tmp.path().join("attach")), [("s1".to_string(), Attachment::Link("abc-123".into()))]);
    }

    #[test]
    fn architecture_tools_are_listed_and_answered_by_the_host_even_with_sessions_off() {
        let tmp = tempfile::tempdir().unwrap();
        let list = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        let call = json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"architecture_lookup","arguments":{"path":"src/a.rs"}}});
        let r = talk_off(&[list, call], "s", tmp.path(), &["sessions"], |tool, args| Ok(format!("{tool} {}", args["path"])));
        let names: Vec<&str> = r[0]["result"]["tools"].as_array().unwrap().iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(names.contains(&"architecture_map") && names.contains(&"architecture_lookup"), "{names:?}");
        assert_eq!(r[1]["result"]["content"][0]["text"], "architecture_lookup \"src/a.rs\"");
    }

    #[test]
    fn github_items_are_not_mcp_tools() {
        let tmp = tempfile::tempdir().unwrap();
        let r = talk(&[json!({"jsonrpc":"2.0","id":1,"method":"tools/list"})], "s", tmp.path());
        let names: Vec<&str> = r[0]["result"]["tools"].as_array().unwrap().iter().filter_map(|t| t["name"].as_str()).collect();
        assert!(!names.contains(&"attach_github"), "{names:?}");
        assert!(!names.contains(&"detach_github"), "{names:?}");
    }

    #[test]
    fn off_features_hide_tools_and_block_calls_from_reaching_host() {
        let tmp = tempfile::tempdir().unwrap();
        let call = |name: &str| json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":{"id":"x"}}});
        let r = talk_off(&[call("list_code_sessions"), call("link_session")], "s", tmp.path(), &["sessions"], |_, _| panic!("ask must not be called"));
        for reply in &r {
            assert_eq!((reply["result"]["isError"].as_bool(), reply["result"]["content"][0]["text"].as_str()), (Some(true), Some("unknown tool")));
        }
        assert!(!tmp.path().join("attach").exists());
        assert_eq!(
            allowed_tools(&["github", "sessions", "model"]),
            [
                "mcp__m4code__ask_user",
                "mcp__m4code__ask_user_async",
                "mcp__m4code__architecture_map",
                "mcp__m4code__architecture_lookup",
                "mcp__m4code__lsp_diagnostics",
                "mcp__m4code__lsp_definition",
                "mcp__m4code__lsp_references",
                "mcp__m4code__lsp_symbols",
                "mcp__m4code__lsp_hover",
            ],
        );
        // Security invariant: run_check must never be silently auto-approved.
        assert!(!allowed_tools(&[]).iter().any(|t| t.contains("run_check")));
        assert!(!is_own_tool("m4code: run_check"));
        assert!(!is_own_tool("mcp__m4code__run_check"));
    }

    #[test]
    fn slim_profiles_strip_bloat_and_reduce_serialized_payload_size() {
        let tmp = tempfile::tempdir().unwrap();
        let reqs = [
            json!({"jsonrpc":"2.0","id":1,"method":"initialize"}),
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        ];
        let run = |profile: McpProfile, off: &[&str]| -> (usize, Vec<String>, String) {
            let input: String = reqs.iter().map(|r| format!("{r}\n")).collect();
            let mut out = Vec::new();
            serve(input.as_bytes(), &mut out, "s", tmp.path(), off, LaunchContext { profile, ..Default::default() }, |_, _| Ok(String::new()));
            let raw = String::from_utf8(out).unwrap();
            let replies: Vec<Value> = raw.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
            let names: Vec<String> = replies[1]["result"]["tools"].as_array().unwrap().iter().filter_map(|t| t["name"].as_str().map(str::to_owned)).collect();
            let inst = replies[0]["result"]["instructions"].as_str().unwrap_or_default().to_owned();
            (raw.len(), names, inst)
        };
        let (main_bytes, main_tools, main_inst) = run(McpProfile::Main, &[]);
        let (sub_bytes, sub_tools, sub_inst) = run(McpProfile::Subagent, &[]);
        let (ro_bytes, ro_tools, ro_inst) = run(McpProfile::ReadOnlyWorker, &[]);

        assert!(main_tools.contains(&"start_code_session".to_string()));
        assert!(main_inst.contains("Generative UI:"));
        for tool in ASYMMETRIC_TOOLS {
            assert!(main_tools.iter().any(|name| name == tool) && main_inst.contains(tool));
            assert!(!ro_tools.iter().any(|name| name == tool));
            assert!(!instructions(&[], false).contains(tool));
        }

        assert!(sub_bytes < main_bytes / 2, "subagent payload ({sub_bytes}) should be less than half of main ({main_bytes})");
        assert!(!sub_inst.contains("Generative UI:"));
        assert!(sub_tools.contains(&"lsp_diagnostics".to_string()) && sub_tools.contains(&"run_check".to_string()));
        for forbidden in ["start_code_session", "set_session_device", "archive_session", "list_devices", "ask_user", "spawn_subagent", "scout_context", "ask_advisor", "verify_diff", "offload_fix"] {
            assert!(!sub_tools.contains(&forbidden.to_string()), "subagent should omit {forbidden}");
        }

        assert!(ro_bytes < sub_bytes, "readonly worker ({ro_bytes}) should be even slimmer than subagent ({sub_bytes})");
        assert!(!ro_inst.contains("Generative UI:"));
        assert!(!ro_tools.contains(&"run_check".to_string()));
        assert!(ro_tools.contains(&"lsp_definition".to_string()) && ro_tools.contains(&"architecture_map".to_string()));

        // Main contextual pruning hides unused device, architecture, and LSP tools.
        let (_, pruned_tools, pruned_inst) = run(McpProfile::Main, &["list_devices", "set_session_device", "architecture", "lsp"]);
        for omitted in ["list_devices", "set_session_device", "architecture_map", "lsp_hover"] {
            assert!(!pruned_tools.contains(&omitted.to_string()), "pruned main should omit {omitted}");
        }
        assert!(!pruned_inst.contains("architecture_map"));
        assert!(!pruned_inst.contains("lsp_diagnostics"));
    }

    #[test]
    fn instructions_encourage_advisor_and_always_prefer_m4code_tools() {
        for off in [&[][..], &[PREFER_OWN_TOOLS][..]] {
            let text = instructions(off, true);
            assert!(text.contains("Always prefer m4code's MCP tools"), "{text}");
            assert!(text.contains("Always prefer m4code's workflow tools"), "{text}");
            assert!(text.contains("Proactively consult ask_advisor"), "{text}");
            assert!(text.contains("Always prefer run_check"), "{text}");
            assert!(text.contains("Always prefer lsp_diagnostics"), "{text}");
            assert!(text.contains("always prefer architecture_map"), "{text}");
        }
        for tool in asymmetric_tools() {
            let desc = tool["description"].as_str().unwrap();
            assert!(desc.to_ascii_lowercase().contains("prefer"), "missing preference wording on {}: {desc}", tool["name"]);
        }
        assert!(is_named_tool("m4code: ask_advisor", "ask_advisor"));
        assert!(is_named_tool("mcp__m4code__ask_advisor", "ask_advisor"));
        assert!(is_named_tool("mcp_m4code.ask_advisor", "ask_advisor"));
        assert!(!is_named_tool("Bash ask_advisor", "ask_advisor"));

        for title in [
            "mcp__m4code__ask_advisor",
            "mcp_m4code.ask_advisor",
            "mcp_m4code_ask_advisor",
            "Run mcp_m4code_ask_advisor",
            "Run mcp_m4code.ask_advisor",
            "mcp.m4code.ask_advisor",
            "m4code: ask_advisor",
            "m4code_ask_advisor",
            "m4code.ask_advisor",
            "m4code/ask_advisor",
            "m4code__ask_advisor",
        ] {
            assert_eq!(m4code_tool_name(title), Some("ask_advisor"), "{title}");
        }
        assert_eq!(m4code_tool_name("mcp_m4code.run_check"), Some("run_check"));
        assert!(is_own_tool("mcp_m4code.list_models"));
        assert!(!is_own_tool("mcp_m4code.run_check"));
        assert_eq!(m4code_tool_name("m4code.rs"), None);
        assert_eq!(m4code_tool_name("m4code/src/main.rs"), None);
    }
}
