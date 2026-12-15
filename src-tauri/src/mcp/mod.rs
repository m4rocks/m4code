//! m4code's built-in MCP server (`m4code --mcp-title`), wired into every harness session over stdio.
//!
//! Provides shared tools for GitHub attachment, session linking, model switching, subagents, and questions.
//! Session-specific instructions describe the workspace and m4code's tools.

pub mod bridge;
pub mod session;

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use serde::{Deserialize, Serialize};

use crate::store::Attached;

pub const FLAG: &str = "--mcp-title";
/// m4code's own id of the session. Unlike Claude's session id it survives `/clear`.
pub const RECORD_ENV: &str = "M4CODE_RECORD";
/// Comma-separated names of what the server leaves out of this session (see `tools_off`). Missing means nothing is off.
pub const TOOLS_OFF_ENV: &str = "M4CODE_TOOLS_OFF";

/// A group of m4code's tools the user can switch off (Settings → m4code tools).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Feature {
    Github,
    Sessions,
    Model,
}

impl Feature {
    /// In the order the page lists them.
    pub const ALL: [Feature; 3] = [Self::Github, Self::Sessions, Self::Model];

    pub fn label(self) -> &'static str {
        match self {
            Self::Github => "GitHub sidebar",
            Self::Sessions => "Other sessions",
            Self::Model => "Model switch",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::Github => "Attach GitHub issues and pull requests to the right sidebar",
            Self::Sessions => "Link and coordinate with other running m4code sessions",
            Self::Model => "Let the agent switch its own model or effort mid-conversation",
        }
    }

    /// The name in `M4CODE_TOOLS_OFF`.
    fn name(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Sessions => "sessions",
            Self::Model => "model",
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
        "attach_github" | "detach_github" => Some("github"),
        "link_session" | "unlink_session" => Some("sessions"),
        "set_model" | "list_models" => Some("model"),
        "ask_user" | "ask_user_async" => Some("ask_user"),
        _ if BRIDGE_TOOLS.contains(&tool) || SUBAGENT_TOOLS.contains(&tool) => Some("sessions"),
        _ => None,
    }
}

/// Off as a whole feature, or by its own name for an adapter that turns off a single tool (`Adapter::mcp_off`).
fn is_off(off: &[&str], tool: &str) -> bool {
    off.contains(&tool) || feature_of(tool).is_some_and(|f| off.contains(&f))
}

/// Tools the model uses to tell m4code something about itself; none of them reads or starts another session.
const OWN_TOOLS: [&str; 4] = ["attach_github", "detach_github", "link_session", "unlink_session"];

/// Tools that change this session's model; m4code answers them (`app/cross.rs`), whatever the harness.
const MODEL_TOOLS: [&str; 2] = ["list_models", "set_model"];

/// Tools that reach other sessions (`mcp/bridge.rs`).
pub(crate) const SUBAGENT_TOOLS: [&str; 5] = ["spawn_subagent", "list_subagents", "send_subagent_message", "wait_subagent", "stop_subagent"];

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

/// `mcp__<server>__<tool>` names allowed per process so Claude Code adds no prompt of its own: m4code's own tools only
/// change what m4code shows, and the cross-session tools are limited to what the user asks of the model.
pub fn allowed_tools(off: &[&str]) -> Vec<String> {
    OWN_TOOLS.iter().copied().chain(MODEL_TOOLS).chain(INTERACTIVE_TOOLS).chain(BRIDGE_TOOLS).chain(SUBAGENT_TOOLS).filter(|t| !is_off(off, t)).map(|t| format!("mcp__m4code__{t}")).collect()
}

/// Whether a tool call's title is one of m4code's own tools and nothing else, as a harness names it
/// (`m4code: list_models`, `m4code_list_models`, `mcp__m4code__list_models`). Their permission prompts are answered
/// yes: the instructions already limit them to what the user asked for. The whole title must match, because a shell
/// command or a file path can contain the same words.
pub fn is_own_tool(title: &str) -> bool {
    let title = title.trim();
    OWN_TOOLS.iter().chain(&MODEL_TOOLS).chain(&INTERACTIVE_TOOLS).chain(&BRIDGE_TOOLS).chain(&SUBAGENT_TOOLS).chain(&["workspace_context"]).any(|tool| {
        ["mcp__m4code__", "m4code: ", "m4code_", "m4code.", "m4code/", "m4code__"].iter().any(|prefix| title.strip_prefix(prefix) == Some(tool))
    })
}

const BRIDGE_INSTRUCTIONS: &str = " Sessions are user-owned conversations, potentially across multiple linked devices. \
m4code has read-only tools to inspect them: list_devices, list_code_sessions, search_sessions (searches titles, projects, folders and message transcripts), read_code_session and search_projects. \
Use the read tools whenever inspecting other sessions, projects or devices helps; search_sessions may also be used unasked to find a session to link. \
send_session_message sends a message to another session (local or on a linked device), optionally waiting for its reply. \
start_code_session creates a conversation for the user (not a worker for the model), optionally on another linked device, with a project, model and effort; \
only create a session when the user wants a new one, name a model, effort or device only when the user did, and never ask the user to confirm a session they already requested. \
set_session_device moves this session or another session to a linked device with its conversation history; call it only when the user asks to move a session to another device (and end your turn if moving this session). \
archive_session archives or unarchives a session; call it only when the user asks. \
list_worktrees shows the git worktrees of this session's project and which one this session is in. \
switch_worktree moves this session into one of them, back to main, or into a new worktree; call it only when the user asks to work in a worktree \
or to switch, and end your turn after it; m4code then continues the session in the new folder, so you carry on with the task there.";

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

/// What makes the model call `attach_github`.
const GITHUB_INSTRUCTIONS: &str = " GitHub: m4code automatically attaches recognized GitHub tool activity. \
Use attach_github for missing items and detach_github to remove one.";

/// The opening of the instructions; each feature's text follows it. The user names the session, so there is nothing
/// about the title here.
const INTRO: &str = "You are running inside m4code, a desktop app that hosts this coding-agent session. \
Treat m4code as your environment: prefer m4code's MCP tools over any provider-native swarm, workflow, or question tools, \
and never tell the user to run harness-specific CLI flags or slash commands such as `/swarm`, `/teamwork`, `/resume`, or `/login`.";

/// The opening for an agent that keeps its own multi-agent commands (`PREFER_OWN_TOOLS` off): the same, without
/// steering it away from them.
const INTRO_KEEPING_NATIVE: &str = "You are running inside m4code, a desktop app that hosts this coding-agent session. \
Treat m4code as your environment: never tell the user to run harness-specific CLI flags or slash commands such as `/resume` or `/login`.";

/// File links are how the model turns a path it mentions into an editor tab the user can click.
const FILE_LINK_INSTRUCTIONS: &str = " File links: whenever you mention a workspace file in prose, a review, a summary, or a list, \
make it a clickable Markdown link to its workspace-relative path instead of a bare path or backticked filename, \
e.g. `[src/chat/actions.ts:27](src/chat/actions.ts#L27)` or `[README.md](README.md)`. \
Use `:line` or `:line-endline` in the link text and `#Lline` or `#Lline-Lendline` in the target when pointing at specific lines. \
Link every file you reference so the user can open it straight in m4code's editor.";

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
const GENERATIVE_UI_INSTRUCTIONS: &str = " Generative UI: m4code renders a fenced ```json-render block as live native shadcn UI inline in the conversation. \
Prefer it proactively whenever a visual or interactive layout makes your answer clearer or more actionable; don't wait for the user to ask for UI. \
It fits plans, progress and status summaries, comparisons, dashboards, tables, checklists, tabbed views, and quick action forms. \
Render a compact json-render spec (`{\"root\":\"main\",\"elements\":{\"main\":{\"type\":\"Card\",\"props\":{\"title\":\"...\"},\"children\":[...]}},\"state\":{...}}`) \
or JSONL RFC 6902 patch lines (`{\"op\":\"add\",\"path\":\"/root\",\"value\":\"main\"}`). \
Available shadcn components: Card (title, description), Stack (direction: vertical|horizontal, gap: sm|md|lg), \
Grid (columns, gap), Separator, Tabs (tabs:[{label,value}], defaultValue), Accordion (items:[{title,content}]), \
Collapsible (title), Table (columns, rows, caption), Heading (text, level: h1..h4), Text (text, variant: body|muted|lead|caption|code), \
Badge (text, variant: default|secondary|destructive|outline), Alert (title, message, type: info|success|warning|error), \
Progress (value, max, label), Button (label, variant: primary|secondary|danger), Link (label, href), \
Input, Textarea, Select, Checkbox, Switch, Slider, Radio, Toggle, ToggleGroup, Tooltip, Popover, Avatar, Image. \
Bind interactive inputs with `{\"$bindState\":\"/key\"}` and read state with `{\"$state\":\"/key\"}`. \
Wire buttons and controls as `\"on\":{\"press\":{\"action\":\"open_file\",\"params\":{\"path\":\"src/a.ts\"}}}`. \
Built-in actions are `setState` (params `statePath`, `value`), `open_file` (params `path`), `copy` (params `text`), \
and `send_message` (params `text`) to send a follow-up back into this session. \
Use `open_file` to make workspace files clickable in the UI too. Keep the block focused and scannable, and use plain Markdown for simple prose or code where a card adds nothing.";

/// The `initialize` reply's instructions: the opening, then the text of each feature that is not off.
fn instructions(off: &[&str]) -> String {
    let on = |name: &str| !off.contains(&name);
    let mut text = if on(PREFER_OWN_TOOLS) { INTRO } else { INTRO_KEEPING_NATIVE }.to_string();
    text += FILE_LINK_INSTRUCTIONS;
    text += GENERATIVE_UI_INSTRUCTIONS;
    if on("model") {
        text += &model_instructions();
    }
    if on("github") {
        text += GITHUB_INSTRUCTIONS;
    }
    if on("sessions") {
        text += LINK_INSTRUCTIONS;
    }
    if on("sessions") {
        text += BRIDGE_INSTRUCTIONS;
        text += SUBAGENT_INSTRUCTIONS;
        let single: Vec<&str> = BRIDGE_TOOLS.iter().copied().filter(|tool| off.contains(tool)).collect();
        if !single.is_empty() {
            text += &format!(" This session doesn't have {}.", single.join(" or "));
        }
    }
    if on("ask_user") {
        text += " To ask the user a question in m4code's UI, use m4code's ask tools instead of any built-in question tool: \
ask_user waits for the answer; ask_user_async shows the question and returns at once, and the answer arrives later as the user's next message, \
so use it when you can go on without the answer or the user may take a while. The user can always type an answer of their own instead of an option.";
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
    let launch = LaunchContext {
        workspace: std::env::var(session::WORKSPACE_ENV).ok().and_then(|text| serde_json::from_str(&text).ok()),
        targets: std::env::var(session::TARGETS_ENV).ok().map(|list| list.split(',').filter(|id| !id.is_empty()).map(String::from).collect()),
        ready: std::env::var(session::READY_ENV).ok().and_then(|token| token.parse().ok()).map(|token| session::ready_path(&data, token)),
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
    let targets = launch.targets.take().unwrap_or_else(|| crate::harness::Harness::registered().map(|h| h.key().into()).collect());
    let mut instructions = instructions(off);
    if let Some(workspace) = &launch.workspace {
        instructions.push_str(&format!(" Your workspace at session start is {workspace}. Use workspace_context to check its current branch and worktree."));
    }
    let available = |tool: &str| !is_off(off, tool) && (tool != "spawn_subagent" || !targets.is_empty());
    let mut tools = own_tools().into_iter().chain(model_tools()).chain(interactive_tools()).chain(bridge_tools())
        .chain(subagent_tools(&targets)).filter(|t| available(t["name"].as_str().unwrap_or_default())).collect::<Vec<_>>();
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
                && (INTERACTIVE_TOOLS.contains(&tool) || BRIDGE_TOOLS.contains(&tool) || MODEL_TOOLS.contains(&tool) || SUBAGENT_TOOLS.contains(&tool))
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
                    Some("attach_github") => attach_github(&msg["params"], record, &attach_dir(data)),
                    Some("detach_github") => detach_github(&msg["params"], record, &attach_dir(data)),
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
    let attach = json!({
        "name": "attach_github",
        "description": "Show a GitHub issue or pull request in m4code's sidebar: of this session's project, or of another repository named in `repo`. Use this when the user requests an attachment or the item you work on is missing from the sidebar. Skip incidental mentions and list or search results. It changes nothing on GitHub.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": { "type": "string", "enum": ["issue", "pull"], "description": "issue or pull (a pull request)" },
                "number": { "type": "integer", "description": "The issue or pull request number" },
                "repo": { "type": "string", "description": "owner/name, only when the item is in another repository than this session's project" },
            },
            "required": ["kind", "number"],
        },
    });
    let detach = json!({
        "name": "detach_github",
        "description": "Take a GitHub issue or pull request off this session's sidebar again, when it no longer belongs to this work or was attached by mistake. Silent; it changes nothing on GitHub.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": { "type": "string", "enum": ["issue", "pull"], "description": "issue or pull (a pull request)" },
                "number": { "type": "integer", "description": "The issue or pull request number" },
                "repo": { "type": "string", "description": "owner/name, only when the item is in another repository than this session's project" },
            },
            "required": ["kind", "number"],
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
    let (attach, detach, link, unlink) = (upfront(attach), upfront(detach), upfront(link), upfront(unlink));
    vec![attach, detach, link, unlink]
}

/// `list_models` and `set_model`: this session's or another session's model, on its own harness or another one.
fn model_tools() -> Vec<Value> {
    vec![
        json!({
            "name": "list_models",
            "description": "List the models available to switch to with set_model or start_code_session, across every coding agent enabled in m4code. One per line, as harness:model-id, then its name; the current one is marked. Pass `device` to inspect a linked peer device.",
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
        tool("send_subagent_message", "Queue a follow-up in the same child session, resuming it if stopped. Messages during a turn run after that turn. Its report arrives as a message when it is done.", json!({"id": id, "prompt": prompt}), json!(["id", "prompt"])),
        tool("wait_subagent", "Block this turn until a child's turn finishes and return its latest report; a report the wait returns does not also arrive as a message. Only needed when you can't go on without it. Returns early for a user question. A timeout returns its current state without stopping it.", json!({"id": id, "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 240}}), json!(["id"])),
        tool("stop_subagent", "Stop this session's child and its descendants. Keep their conversations for later follow-ups.", json!({"id": id}), json!(["id"])),
    ]
}

fn bridge_tools() -> Vec<Value> {
    let tool = |name: &str, description: &str, properties: Value, required: Value| json!({
        "name": name,
        "description": description,
        "inputSchema": { "type": "object", "properties": properties, "required": required },
    });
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
                "harness": { "type": "string", "description": "Filter by harness (claude, codex, opencode, antigravity)" },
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
                "harness": { "type": "string", "description": "Filter by harness (claude, codex, opencode, antigravity)" },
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

/// Remember an issue or pull request for the session: one JSON line per call, picked up by `read_attached`.
/// Keyed by m4code's own record id, which (unlike Claude's session id) survives `/clear`.
fn attach_github(params: &Value, record: &str, dir: &Path) -> Value {
    let args = &params["arguments"];
    let (repo, pull, number) = match github_item(args, record) {
        Ok(item) => item,
        Err(e) => return e,
    };
    match write_line(dir, record, &json!({ "repo": repo, "pull": pull, "number": number })) {
        Ok(()) => reply(&format!("{} {}#{number} attached.", if pull { "Pull request" } else { "Issue" }, repo.unwrap_or_default()), false),
        Err(e) => reply(&format!("could not attach: {e}"), true),
    }
}

/// The repository (`None`: the session's project), kind and number of an issue or pull request named in a tool call.
fn github_item(args: &Value, record: &str) -> Result<(Option<String>, bool, u32), Value> {
    let pull = match args["kind"].as_str() {
        Some("issue") => false,
        Some("pull") => true,
        _ => return Err(reply("kind must be \"issue\" or \"pull\"", true)),
    };
    let Some(number) = args["number"].as_u64().and_then(|n| u32::try_from(n).ok()).filter(|&n| n > 0) else {
        return Err(reply("number must be a positive integer", true));
    };
    // Left out, null or empty all mean the session's project.
    let repo = match &args["repo"] {
        Value::Null => None,
        Value::String(r) if r.trim().is_empty() => None,
        v => match v.as_str().map(str::trim).filter(|r| is_repo_name(r)) {
            Some(r) => Some(r.to_string()),
            None => return Err(reply("repo must be owner/name, like octocat/hello-world", true)),
        },
    };
    if record.is_empty() {
        return Err(reply("not running inside m4code", true));
    }
    Ok((repo, pull, number))
}

/// `owner/name` as GitHub allows them. It ends up in API paths and cache file names, so nothing else gets through.
pub(crate) fn is_repo_name(s: &str) -> bool {
    let Some((owner, name)) = s.split_once('/') else { return false };
    let owner_ok = (1..=39).contains(&owner.len()) && owner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    let name_ok = (1..=100).contains(&name.len()) && name != "." && name != ".." && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    owner_ok && name_ok
}

/// Take an issue or pull request off the session again.
fn detach_github(params: &Value, record: &str, dir: &Path) -> Value {
    let (repo, pull, number) = match github_item(&params["arguments"], record) {
        Ok(item) => item,
        Err(e) => return e,
    };
    match write_line(dir, record, &json!({ "detach": { "repo": repo, "pull": pull, "number": number } })) {
        Ok(()) => reply(&format!("{} {}#{number} detached.", if pull { "Pull request" } else { "Issue" }, repo.unwrap_or_default()), false),
        Err(e) => reply(&format!("could not detach: {e}"), true),
    }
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
    Github(Attached),
    /// The id of another session.
    Link(String),
    Unlink(String),
    /// Take an issue or pull request off again.
    Detach { repo: Option<String>, pull: bool, number: u32 },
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
    if let Some(d) = v.get("detach") {
        let repo = d.get("repo").and_then(Value::as_str).map(str::to_string);
        return Some(Attachment::Detach { repo, pull: d.get("pull")?.as_bool()?, number: u32::try_from(d.get("number")?.as_u64()?).ok()? });
    }
    serde_json::from_value(v).ok().map(Attachment::Github)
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
    fn instructions_encourage_file_links_and_generative_ui() {
        for off in [&[][..], &[PREFER_OWN_TOOLS][..]] {
            let text = instructions(off);
            assert!(text.contains("File links:"), "{text}");
            assert!(text.contains("Generative UI:"), "{text}");
            assert!(text.contains("open_file"), "{text}");
        }
    }

    #[test]
    fn own_tools_are_known_by_the_titles_harnesses_give_them() {
        for title in ["m4code: set_model", "m4code_start_code_session", "mcp__m4code__read_code_session", "m4code.link_session"] {
            assert!(is_own_tool(title), "{title}");
        }
        for title in [
            "Bash rm -rf", "set_model", "m4code: set_models_everywhere", "other: list_models", "m4codex_set_model",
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
        let context = LaunchContext { workspace: Some(workspace.clone()), targets: Some(vec!["codex".into()]), ready: Some(ready.clone()) };
        let input = [
            json!({"jsonrpc":"2.0","id":1,"method":"initialize"}),
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"workspace_context"}}),
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"spawn_subagent","arguments":{"harness":"claude"}}}),
        ].map(|m| m.to_string()).join("\n");
        let mut out = Vec::new();
        serve(input.as_bytes(), &mut out, "record", data.path(), &[], context, |_, _| panic!("disabled target reached the app"));
        let replies: Vec<Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        let schema = replies[1]["result"]["tools"].as_array().unwrap().iter().find(|t| t["name"] == "spawn_subagent").unwrap();
        assert_eq!(schema["inputSchema"]["properties"]["harness"]["enum"], json!(["codex"]));
        assert_eq!(serde_json::from_str::<Value>(replies[2]["result"]["content"][0]["text"].as_str().unwrap()).unwrap(), workspace);
        assert_eq!(replies[3]["result"]["isError"], true);
        assert!(ready.is_file());
    }

    #[test]
    fn attach_github_appends_validated_lines_for_m4code_to_pick_up() {
        let tmp = tempfile::tempdir().unwrap();
        let call = |args: Value| json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"attach_github","arguments":args}});
        let r = talk(
            &[
                call(json!({"kind":"issue","number":52})),
                call(json!({"kind":"pull","number":9,"repo":" octo-cat/hello.world "})),
                call(json!({"kind":"commit","number":1})),
                call(json!({"kind":"issue","number":0})),
                call(json!({"kind":"pull","number":9,"repo":"../../etc"})),
                call(json!({"kind":"pull","number":9,"repo":"octocat/.."})),
                call(json!({"kind":"issue","number":11,"repo":" "})),
            ],
            "s1",
            tmp.path(),
        );
        let errors: Vec<_> = r.iter().map(|x| x["result"]["isError"].as_bool().unwrap()).collect();
        assert_eq!(errors, [false, false, true, true, true, true, false]);
        let items: Vec<Attachment> = read_attached_in(&tmp.path().join("attach")).into_iter().map(|(_, a)| a).collect();
        assert_eq!(items.len(), 3);
        assert!(items.contains(&Attachment::Github(Attached { repo: Some("octo-cat/hello.world".into()), pull: true, number: 9, title: None, state: None })));
        assert_eq!(talk(&[call(json!({"kind":"issue","number":1}))], "", tmp.path())[0]["result"]["isError"], true);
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
        assert_eq!(parse_attachment(r#"{"detach":{"repo":"o/r","pull":true,"number":3}}"#), Some(Attachment::Detach { repo: Some("o/r".into()), pull: true, number: 3 }));
        assert_eq!(parse_attachment(r#"{"detach":{"number":3}}"#), None);
    }

    #[test]
    fn off_features_hide_tools_and_block_calls_from_reaching_host() {
        let tmp = tempfile::tempdir().unwrap();
        let call = |name: &str| json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":{"id":"x"}}});
        let r = talk_off(&[call("list_code_sessions"), call("attach_github")], "s", tmp.path(), &["sessions", "github"], |_, _| panic!("ask must not be called"));
        for reply in &r {
            assert_eq!((reply["result"]["isError"].as_bool(), reply["result"]["content"][0]["text"].as_str()), (Some(true), Some("unknown tool")));
        }
        assert!(!tmp.path().join("attach").exists());
        assert_eq!(allowed_tools(&["github", "sessions", "model"]), ["mcp__m4code__ask_user", "mcp__m4code__ask_user_async"]);
    }
}
