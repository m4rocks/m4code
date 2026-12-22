//! What a harness session has said so far, built from its ACP `session/update` notifications. No GPUI here; the
//! thread view draws it.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One block of the conversation, in the order it arrived.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
pub enum Entry {
    User(String),
    Agent(String),
    Thought(String),
    Tool(ToolCall),
    /// Something m4code says about the session itself: a cancelled turn, a failed prompt.
    Notice {
        text: String,
        error: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        event: Option<NoticeEvent>,
        /// Linked child session id when this notice refers to a subagent.
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "threadId")]
        thread_id: Option<String>,
    },
    /// Marks that the preceding entries were written in another checkout.
    WorkspaceBoundary(PathBuf),
}

impl Entry {
    /// Takes the pictures out of a tool's result, leaving where each one was. They are most of a long conversation's
    /// size and show only once the tool is opened, so a client that says it can asks for each then
    /// (`threads.toolImage`).
    pub fn strip_images(&mut self) {
        let Entry::Tool(call) = self else { return };
        for part in &mut call.content {
            if let ToolContent::Image { data, .. } = part {
                data.clear();
            }
        }
    }
}

/// An operation owns one notice row from start to completion, even across session replacement.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub enum NoticeKind {
    Compaction,
    Handoff,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub struct NoticeEvent {
    pub kind: NoticeKind,
    pub active: bool,
}

/// The id prefix of the synthetic tool call that records a harness adapter starting.
pub const HARNESS_START_ID_PREFIX: &str = "m4code:start:";

impl Entry {
    pub fn notice(text: impl Into<String>, error: bool) -> Self {
        Self::Notice { text: text.into(), error, event: None, thread_id: None }
    }

    pub fn subagent_notice(text: impl Into<String>, thread_id: impl Into<String>) -> Self {
        Self::Notice { text: text.into(), error: false, event: None, thread_id: Some(thread_id.into()) }
    }

    pub fn adapter_started(harness_name: &str) -> Self {
        Self::Tool(ToolCall {
            id: format!("{HARNESS_START_ID_PREFIX}{}", uuid::Uuid::now_v7()),
            title: format!("Starting {harness_name}"),
            kind: "other".into(),
            status: ToolStatus::Done,
            ..Default::default()
        })
    }
}

/// Whether `call` is the host's synthetic record that a harness adapter started.
pub fn is_harness_start(call: &ToolCall) -> bool {
    call.id.starts_with(HARNESS_START_ID_PREFIX)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub enum ToolStatus {
    #[default]
    Pending,
    Running,
    Done,
    Failed,
    Ended,
}

impl ToolStatus {
    fn parse(status: &str) -> Option<Self> {
        Some(match status {
            "pending" => Self::Pending,
            "in_progress" => Self::Running,
            "completed" => Self::Done,
            "failed" => Self::Failed,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
pub enum ToolContent {
    Text(String),
    /// `data` is base64, and empty for a client that asks for pictures one at a time (`Entry::strip_images`).
    Image { mime: String, data: String },
    /// A file the tool changed: its text before (none for a new file) and after.
    Diff { path: PathBuf, old: Option<String>, new: String },
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ts_rs::TS)]
pub struct ToolCall {
    pub id: String,
    pub title: String,
    /// ACP's tool kind: read, edit, execute, search, fetch, think, other.
    pub kind: String,
    pub status: ToolStatus,
    pub content: Vec<ToolContent>,
    /// The files it acts on, with a line when the agent named one.
    pub locations: Vec<(PathBuf, Option<u32>)>,
    /// The agent type, when the call runs one of the harness's own subagents (`subagent_type`).
    #[serde(default)]
    pub subagent: Option<String>,
    /// The child thread projected for this native subagent call, so the UI opens it the same way as a cross-harness child.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_thread_id: Option<String>,
    /// The adapter says the call runs on after its turn ends, until an update says it ended
    /// (`_meta.m4code.background`), as a subagent started in the background does. The turn ending doesn't settle it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub background: bool,
    #[serde(default, skip_serializing_if = "ToolDetails::is_empty")]
    pub details: Box<ToolDetails>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(default)]
pub struct ToolDetails {
    pub command: Option<String>,
    /// Live execution context for resolving relative targets before the call is persisted.
    #[serde(skip)]
    pub(crate) workdir: Option<String>,
    pub stdout: Option<String>,
    pub stderr: Option<String>,
    pub output: Option<String>,
    pub elapsed_ms: Option<u64>,
    pub exit_code: Option<i64>,
    /// A display terminal stays live after its Bash call returns, until `terminal_exit`.
    pub terminal_running: bool,
    pub end_line: Option<u32>,
    pub server: Option<String>,
    pub request: Option<String>,
    pub response: Option<String>,
}

impl ToolDetails {
    fn is_empty(&self) -> bool {
        self == &Self::default()
    }

    fn apply(&mut self, kind: &str, update: &Value) {
        let raw = &update["rawInput"];
        let out = &update["rawOutput"];
        let set_text = |target: &mut Option<String>, value: &Value| {
            if let Some(text) = value.as_str() {
                *target = Some(text.to_string());
            }
        };
        if kind == "execute" {
            let cmd = if raw["command"].is_string() { &raw["command"] } else { &raw["cmd"] };
            set_text(&mut self.command, cmd);
            set_text(&mut self.workdir, raw.get("workdir").unwrap_or(&raw["cwd"]));
            set_text(&mut self.stdout, &out["stdout"]);
            set_text(&mut self.stderr, &out["stderr"]);
            let terminal = &update["_meta"]["terminal_output_delta"];
            if let Some(delta) = terminal["data"].as_str() {
                let stream = match terminal["stream"].as_str() {
                    Some("stdout") => &mut self.stdout,
                    Some("stderr") => &mut self.stderr,
                    _ => &mut self.output,
                };
                stream.get_or_insert_with(String::new).push_str(delta);
            } else if let Some(output) = update["_meta"]["terminal_output"]["data"].as_str() {
                self.output = Some(output.to_string());
            } else if out["stdout"].is_string() || out["stderr"].is_string() {
                self.output = None;
            } else if let Some(output) = out.as_str().or_else(|| out["formatted_output"].as_str()).or_else(|| out["output"].as_str()) {
                self.output = Some(output.to_string());
            }
            if let Some(code) = out["exitCode"].as_i64().or_else(|| out["exit_code"].as_i64()) {
                self.exit_code = Some(code);
            }
        }
        let server = update.pointer("/_meta/claudeCode/mcp/server").and_then(Value::as_str)
            .or_else(|| update["name"].as_str().or_else(|| update["title"].as_str())?.strip_prefix("mcp__")?.split_once("__").map(|(server, _)| server));
        // Adapters that rewrite their MCP calls name the server themselves (`codex::rewrite_update`).
        let server = server.or_else(|| update["_meta"]["m4code"]["mcpServer"].as_str());
        // Antigravity, OpenCode and Vibe pass m4code MCP titles through without `_meta` server fields.
        let server = server.or_else(|| {
            let candidate = update["name"].as_str().or_else(|| update["title"].as_str())?;
            crate::mcp::m4code_tool_name(candidate).map(|_| "m4code")
        });
        if let Some(server) = server {
            self.server = Some(server.to_string());
        }
        if kind == "read" {
            self.end_line = raw["offset"].as_u64().zip(raw["limit"].as_u64())
                .and_then(|(offset, limit)| offset.checked_add(limit.checked_sub(1)?))
                .and_then(|line| u32::try_from(line).ok()).or(self.end_line);
        }
        if let Some(delta) = update["_meta"]["mcp_output_delta"]["data"].as_str() {
            self.response.get_or_insert_with(String::new).push_str(delta);
        }
        if self.server.is_some() || kind == "fetch" {
            for (slot, value) in [(&mut self.request, raw), (&mut self.response, out)] {
                if !value.is_null() {
                    *slot = serde_json::to_string_pretty(value).ok().map(|mut text| {
                        if text.len() > 65_536 {
                            text.truncate(text.floor_char_boundary(65_536));
                            text.push_str("\n[Preview truncated]");
                        }
                        text
                    });
                }
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub struct PlanItem {
    pub text: String,
    /// pending, in_progress or completed.
    pub status: String,
}

/// A slash command the agent offers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub struct Command {
    pub name: String,
    pub description: String,
}

/// A setting the agent lets the client change (`session/set_config_option`), such as the model or the effort.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub struct ConfigOption {
    pub id: String,
    pub name: String,
    /// What it is for, by ACP's categories: model, thought_level, mode, speed, or something else.
    pub category: String,
    pub current: String,
    /// `(value, name)` of each choice.
    pub choices: Vec<(String, String)>,
}

/// Token and prompt-cache counts reported for one completed turn.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub struct TurnUsage {
    /// Total prompt input tokens (including cached reads and writes).
    pub input_tokens: u64,
    pub cached_read_tokens: u64,
    pub cached_write_tokens: u64,
    pub output_tokens: u64,
}

impl TurnUsage {
    /// Omitted cache counters do not establish a cache miss.
    pub fn cache_reads(value: &Value) -> Option<u64> {
        ["cachedReadTokens", "cacheReadTokens", "cached_read_tokens", "cache_read_input_tokens"]
            .iter().find_map(|key| value.get(*key)?.as_u64())
    }

    /// Read token and cache counts from an ACP `PromptResponse.usage` object (or Anthropic snake_case fields).
    pub fn parse(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let num = |keys: &[&str]| keys.iter().find_map(|k| obj.get(*k).and_then(Value::as_u64));
        let cached_read = Self::cache_reads(value).unwrap_or(0);
        let cached_write = num(&["cachedWriteTokens", "cacheWriteTokens", "cached_write_tokens", "cache_creation_input_tokens"]).unwrap_or(0);
        let output_tokens = num(&["outputTokens", "output_tokens"]).unwrap_or(0);
        let input_tokens = if let Some(total_input) = num(&["inputTokens"]) {
            total_input.max(cached_read.saturating_add(cached_write))
        } else if let Some(raw_input) = num(&["input_tokens"]) {
            // Anthropic's snake_case `input_tokens` excludes cache reads and writes.
            raw_input.saturating_add(cached_read).saturating_add(cached_write)
        } else {
            cached_read.saturating_add(cached_write)
        };
        if input_tokens == 0 && output_tokens == 0 && cached_read == 0 && cached_write == 0 {
            return None;
        }
        Some(Self { input_tokens, cached_read_tokens: cached_read, cached_write_tokens: cached_write, output_tokens })
    }
}

/// Cumulative and last-turn prompt-cache measurements for a session.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(default)]
pub struct CacheUsage {
    pub turns: u64,
    pub input_tokens: u64,
    pub cached_read_tokens: u64,
    pub cached_write_tokens: u64,
    pub output_tokens: u64,
    pub last_input_tokens: u64,
    pub last_cached_read_tokens: u64,
    pub last_cached_write_tokens: u64,
}

impl CacheUsage {
    pub fn record(&mut self, turn: TurnUsage) {
        self.turns = self.turns.saturating_add(1);
        self.input_tokens = self.input_tokens.saturating_add(turn.input_tokens);
        self.cached_read_tokens = self.cached_read_tokens.saturating_add(turn.cached_read_tokens);
        self.cached_write_tokens = self.cached_write_tokens.saturating_add(turn.cached_write_tokens);
        self.output_tokens = self.output_tokens.saturating_add(turn.output_tokens);
        self.last_input_tokens = turn.input_tokens;
        self.last_cached_read_tokens = turn.cached_read_tokens;
        self.last_cached_write_tokens = turn.cached_write_tokens;
    }
}

#[derive(Clone, Debug, Default)]
struct ToolIndex(std::cell::RefCell<(usize, std::collections::HashMap<String, usize>)>);
// Derived state must not affect conversation equality.
impl PartialEq for ToolIndex { fn eq(&self, _: &Self) -> bool { true } }

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Thread {
    tool_index: ToolIndex,
    pub entries: Vec<Entry>,
    /// The agent's latest plan; each update replaces the whole list.
    pub plan: Vec<PlanItem>,
    pub commands: Vec<Command>,
    pub title: Option<String>,
    /// The permission modes, as `(id, name)`, and the one in use.
    pub modes: Vec<(String, String)>,
    pub mode: Option<String>,
    pub config: Vec<ConfigOption>,
    /// Tokens of context in use, and how many fit.
    pub context: Option<(u64, u64)>,
    /// Measured prompt-cache usage across turns in this view.
    pub cache_usage: CacheUsage,
    /// The agent message being written, by its ACP `messageId`, and its entry. A message the user steers in while it
    /// streams goes under it, and the rest of the message still joins the entry above.
    speaking: Option<(String, usize)>,
    /// The `messageId` of the user message being replayed: another id starts another message, even right after it.
    hearing: Option<String>,
    /// True once a replayed `user_message_chunk` hits an appended hidden notice (`\n\n[m4code ...]`): subsequent
    /// chunks of the same replayed user message belong to that hidden notice and are dropped.
    suppressing_user_tail: bool,
    /// Several steers can be accepted before the first echo arrives. Keep each unconsumed suffix.
    echoes: Vec<String>,
}

impl Thread {
    /// Take in one `session/update`'s `update` object, and say which entry changed first, if any did; the view
    /// measures that entry and those after it again. Kinds this client didn't ask for are skipped.
    pub fn apply(&mut self, update: &Value) -> Option<usize> {
        let text = || update.pointer("/content/text").and_then(Value::as_str).unwrap_or_default();
        let kind = update["sessionUpdate"].as_str().unwrap_or_default();
        if matches!(kind, "user_message_chunk" | "agent_thought_chunk" | "tool_call") {
            // The agent moved on, so the message it was writing has ended.
            self.speaking = None;
        }
        if kind != "user_message_chunk" {
            self.suppressing_user_tail = false;
        }
        match kind {
            "user_message_chunk" => {
                if !text().is_empty() && self.consume_echo(text()) {
                    self.hearing = update["messageId"].as_str().map(String::from);
                    self.suppressing_user_tail = false;
                    return None;
                }
                let id = update["messageId"].as_str();
                let new_message = id.is_some() && id != self.hearing.as_deref();
                if new_message {
                    self.suppressing_user_tail = false;
                }
                self.hearing = id.map(String::from);
                if self.suppressing_user_tail {
                    return None;
                }
                let at = if new_message && !text().is_empty() {
                    self.entries.push(Entry::User(text().to_string()));
                    Some(self.entries.len() - 1)
                } else {
                    self.append(text(), Entry::User, |e| match e {
                        Entry::User(t) => Some(t),
                        _ => None,
                    })
                };
                // A replayed hand-off or hidden notice arrives in pieces, so the whole message so far is checked each time.
                if let Some(Entry::User(t)) = self.entries.last_mut() {
                    if let Some(typed) = typed_part(t) {
                        if typed.is_empty() {
                            // An agent's own hand-off or standalone hidden notice: nothing the user typed.
                            self.entries.pop();
                            self.suppressing_user_tail = true;
                            return None;
                        }
                        *t = typed.to_string();
                    }
                    if let Some(before) = strip_replayed_hidden_tail(t) {
                        self.suppressing_user_tail = true;
                        if before.is_empty() {
                            self.entries.pop();
                            return None;
                        }
                        *t = before.to_string();
                    }
                }
                return at;
            }
            "agent_message_chunk" => return self.agent_chunk(text(), update["messageId"].as_str()),
            "agent_thought_chunk" => return self.append(text(), Entry::Thought, |e| match e {
                Entry::Thought(t) => Some(t),
                _ => None,
            }),
            "tool_call" => {
                let id = update["toolCallId"].as_str().unwrap_or_default();
                // A repeated `tool_call` for an id it already sent updates that call, as the protocol allows.
                if self.tool_at(id).is_none() {
                    self.entries.push(Entry::Tool(ToolCall { id: id.to_string(), ..Default::default() }));
                }
                return self.update_tool(id, update);
            }
            "tool_call_update" => {
                let id = update["toolCallId"].as_str().unwrap_or_default();
                // An update can come before its call, as during a replay; one that names the call starts it.
                if !id.is_empty() && self.tool_at(id).is_none() && update["title"].as_str().is_some_and(|t| !t.is_empty()) {
                    self.entries.push(Entry::Tool(ToolCall { id: id.to_string(), ..Default::default() }));
                }
                return self.update_tool(id, update);
            }
            "plan" => {
                self.plan = items(update, "entries")
                    .map(|e| PlanItem { text: str_of(e, "content"), status: str_of(e, "status") })
                    .collect();
            }
            "available_commands_update" => {
                self.commands = items(update, "availableCommands")
                    .map(|c| Command { name: str_of(c, "name"), description: str_of(c, "description") })
                    .collect();
            }
            "current_mode_update" => self.mode = update["currentModeId"].as_str().map(String::from),
            "config_option_update" => self.set_config(&update["configOptions"]),
            "session_info_update" => {
                if let Some(title) = update["title"].as_str().filter(|t| !t.is_empty()) {
                    self.title = Some(title.to_string());
                }
            }
            "usage_update" => {
                if let (Some(used), Some(size)) = (update["used"].as_u64(), update["size"].as_u64()) {
                    self.context = Some((used, size));
                }
            }
            _ => {}
        }
        None
    }

    /// Take in what `session/new` or `session/load` answered: the modes and the config options.
    pub fn apply_session(&mut self, result: &Value) {
        if let Some(modes) = result.get("modes").filter(|m| m.is_object()) {
            self.modes = items(modes, "availableModes").map(|m| (str_of(m, "id"), str_of(m, "name"))).collect();
            self.mode = modes["currentModeId"].as_str().map(String::from);
        }
        if result.get("configOptions").is_some() {
            self.set_config(&result["configOptions"]);
        }
    }

    fn set_config(&mut self, options: &Value) {
        self.config = options
            .as_array()
            .into_iter()
            .flatten()
            .map(|o| ConfigOption {
                id: str_of(o, "id"),
                name: str_of(o, "name"),
                category: str_of(o, "category"),
                current: str_of(o, "currentValue"),
                choices: select_choices(o).map(|c| (str_of(c, "value"), str_of(c, "name"))).collect(),
            })
            .collect();
        // Claude's adapter lists the permission mode among its options too; the mode cycle reads it from either.
        if let Some(mode) = self.config.iter().find(|o| o.category == "mode") {
            if self.modes.is_empty() {
                self.modes = mode.choices.clone();
            }
            self.mode = Some(mode.current.clone());
        }
    }

    pub fn option(&self, category: &str) -> Option<&ConfigOption> {
        self.config.iter().find(|o| o.category == category)
    }

    /// Record token/cache usage from a completed turn's `usage` payload.
    pub fn record_usage(&mut self, usage: &Value) -> Option<TurnUsage> {
        let turn = TurnUsage::parse(usage)?;
        self.cache_usage.record(turn);
        Some(turn)
    }

    /// Add something m4code says, and return where it went.
    pub fn notice(&mut self, text: impl Into<String>, error: bool) -> usize {
        let entry = Entry::notice(text, error);
        if self.entries.last() != Some(&entry) { self.entries.push(entry); }
        self.entries.len() - 1
    }

    /// Add a subagent lifecycle notice linked to its child session id.
    pub fn subagent_notice(&mut self, text: impl Into<String>, thread_id: impl Into<String>) -> usize {
        self.entries.push(Entry::subagent_notice(text, thread_id));
        self.entries.len() - 1
    }

    /// A replayed operation belonged to a process that no longer owns it.
    pub fn settle_notices(&mut self) {
        for entry in &mut self.entries {
            if let Entry::Notice { text, error, event: Some(event), .. } = entry
                && event.active
            {
                event.active = false;
                *error = true;
                *text = match event.kind {
                    NoticeKind::Compaction => "Context compaction failed: the session closed before it finished.",
                    NoticeKind::Handoff => "Handoff did not finish.",
                }.into();
            }
        }
    }

    /// A turn whose last words are only the provider saying the usage limit was hit (Claude Code and Antigravity
    /// sometimes end the turn normally with it as the answer, and Codex streams it before failing with a generic
    /// error): take that answer back and return the limit message, so the turn fails as limited instead of looking
    /// finished.
    pub fn take_limit_reply(&mut self) -> Option<String> {
        let Some(Entry::Agent(text)) = self.entries.last() else { return None };
        let message = super::limits::usage_limit_message(text)?;
        self.entries.pop();
        Some(message)
    }

    /// Add what the user sent, and return where it went. Agents don't echo a live prompt back.
    pub fn sent(&mut self, text: impl Into<String>) -> Option<usize> {
        let text = text.into();
        let shown = typed_part(&text).map_or(text.clone(), String::from);
        if shown.is_empty() {
            return None;
        }
        self.entries.push(Entry::User(shown));
        Some(self.entries.len() - 1)
    }

    /// Record that a harness adapter started, shown as the turn's first tool call.
    pub fn harness_started(&mut self, harness_name: &str) -> usize {
        self.entries.push(Entry::adapter_started(harness_name));
        self.entries.len() - 1
    }

    /// Record prompt text we just sent so if the agent echoes it back as `user_message_chunk` during this turn,
    /// the echo is ignored instead of appended onto the user message.
    pub fn expect_echo(&mut self, text: impl Into<String>) {
        let text = text.into();
        if !text.is_empty() {
            self.echoes.push(text);
        }
    }

    /// A message steered into the running turn: added like any sent message, and its echo, if the agent sends one
    /// back, is not added again.
    pub fn steered(&mut self, text: impl Into<String>) -> Option<usize> {
        let text = text.into();
        let at = self.sent(text.clone());
        self.expect_echo(text);
        at
    }

    fn consume_echo(&mut self, chunk: &str) -> bool {
        if let Some(at) = self.echoes.iter().position(|rest| rest.starts_with(chunk)) {
            self.echoes[at].drain(..chunk.len());
            if self.echoes[at].is_empty() {
                self.echoes.remove(at);
            }
            return true;
        }
        // Some ACP agents join multi-block prompts with an extra or missing newline between blocks.
        let trimmed_chunk = chunk.trim_start_matches('\n');
        if !trimmed_chunk.is_empty()
            && chunk.starts_with('\n')
            && let Some(at) = self.echoes.iter().position(|rest| {
                rest.starts_with('\n') && rest.trim_start_matches('\n').starts_with(trimmed_chunk)
            })
        {
            let leading = self.echoes[at].len() - self.echoes[at].trim_start_matches('\n').len();
            self.echoes[at].drain(..leading + trimmed_chunk.len());
            if self.echoes[at].is_empty() {
                self.echoes.remove(at);
            }
            return true;
        }
        false
    }

    /// The turn ended: an echo that never came will not come now, and a later message must not be taken for it.
    pub fn turn_over(&mut self) {
        self.echoes.clear();
    }

    /// The tool call with this id.
    pub fn tool(&self, id: &str) -> Option<&ToolCall> {
        self.entries.iter().find_map(|e| match e {
            Entry::Tool(call) if call.id == id => Some(call),
            _ => None,
        })
    }

    fn tool_at(&self, id: &str) -> Option<usize> {
        let mut cache = self.tool_index.0.borrow_mut();
        if cache.0 > self.entries.len() { cache.0 = 0; cache.1.clear(); }
        for (at, entry) in self.entries.iter().enumerate().skip(cache.0) {
            if let Entry::Tool(call) = entry { cache.1.insert(call.id.clone(), at); }
        }
        cache.0 = self.entries.len();
        if let Some(&at) = cache.1.get(id)
            && matches!(self.entries.get(at), Some(Entry::Tool(call)) if call.id == id) { return Some(at); }
        // History can be replaced directly; repair a stale or missing index on demand.
        let at = self.entries.iter().position(|e| matches!(e, Entry::Tool(call) if call.id == id));
        if let Some(at) = at { cache.1.insert(id.to_string(), at); }
        at
    }

    fn update_tool(&mut self, id: &str, update: &Value) -> Option<usize> {
        let at = self.tool_at(id)?;
        if let Entry::Tool(call) = &mut self.entries[at] {
            merge_tool(call, update);
        }
        Some(at)
    }

    /// Add a chunk to the last entry when it is of the same kind, or start a new one.
    /// Add to the agent's message. With a `messageId`, a new id starts a new message even right after another, and
    /// the message it names keeps growing in its own entry when a steered message was put under it.
    fn agent_chunk(&mut self, chunk: &str, id: Option<&str>) -> Option<usize> {
        if chunk.is_empty() {
            return None;
        }
        let Some(id) = id else {
            self.speaking = None;
            return self.append(chunk, Entry::Agent, |e| match e {
                Entry::Agent(t) => Some(t),
                _ => None,
            });
        };
        if let Some((speaking, at)) = &self.speaking
            && speaking == id
            && let Some(Entry::Agent(text)) = self.entries.get_mut(*at)
        {
            text.push_str(chunk);
            return Some(*at);
        }
        self.entries.push(Entry::Agent(chunk.to_string()));
        let at = self.entries.len() - 1;
        self.speaking = Some((id.to_string(), at));
        Some(at)
    }

    fn append(&mut self, chunk: &str, make: fn(String) -> Entry, same: fn(&mut Entry) -> Option<&mut String>) -> Option<usize> {
        if chunk.is_empty() {
            return None;
        }
        match self.entries.last_mut().and_then(same) {
            Some(text) => text.push_str(chunk),
            None => self.entries.push(make(chunk.to_string())),
        }
        Some(self.entries.len() - 1)
    }

    /// The conversation as plain text, newest last, for another session to read or for a hand-off summary.
    pub fn transcript(&self, last: usize) -> String {
        transcript_of(&self.entries, 0, last)
    }
}

/// `transcript` over entries that are not a live `Thread` (a saved session's, say): the conversation as plain text,
/// newest last, keeping the last `last` entries at or after `after`, without thoughts, notices or boundaries.
pub fn transcript_of(entries: &[Entry], after: usize, last: usize) -> String {
    let after = if after <= entries.len() { after } else { 0 };
    let start = entries.len().saturating_sub(last).max(after);
    entries[start..]
        .iter()
        .filter_map(|e| match e {
            Entry::User(t) => Some(format!("User: {t}")),
            Entry::Agent(t) => Some(format!("Agent: {t}")),
            Entry::Tool(call) if !is_harness_start(call) => Some(format!("[{}: {}]", call.kind, call.title)),
            Entry::Tool(_) | Entry::Thought(_) | Entry::Notice { .. } | Entry::WorkspaceBoundary(_) => None,
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Only the fields an update carries change; the rest of the call stays as it was.
/// How much of the conversation a hand-off carries, newest kept: enough for the plan and recent steps, without
/// filling the new agent's context.
const HANDOFF_MAX_CHARS: usize = 40_000;
const HANDOFF_OPENING: &str = "You are taking over work from a ";
const HANDOFF_NEXT: &str = "\n\nUser's next message:\n";
const HIDDEN_NOTICE_OPENING: &str = "[m4code notice]";
const USAGE_NOTICE_OPENING: &str = "[m4code usage notice]";
/// Appended to user prompts when `disable_agent_attribution` is enabled; stripped from replayed user echoes.
pub const SOURCE_CONTROL_PREFERENCE: &str = "\n\nSource control preference: omit AI co-author trailers, generated-by footers and agent credits from commits, pull requests and merge messages. Preserve human attribution.";

/// Whether `text` is an internal system prompt m4code injects for the model that should stay invisible in the chat
/// transcript (the user sees a compact `Entry::Notice` instead).
pub fn is_hidden_prompt(text: &str) -> bool {
    text.starts_with(HIDDEN_NOTICE_OPENING) || text.starts_with(USAGE_NOTICE_OPENING)
}

/// The first message a hand-off sends the new agent: `transcript` of the conversation so far, then `user_message`,
/// empty when the agent handed over on its own. The chat shows only `user_message` (see `typed_part`).
pub fn handoff_prompt(from: &str, transcript: &str, user_message: &str) -> String {
    let mut start = transcript.len().saturating_sub(HANDOFF_MAX_CHARS);
    while !transcript.is_char_boundary(start) {
        start += 1;
    }
    let cut = if start > 0 { "[earlier messages left out]\n\n" } else { "" };
    format!(
        "{HANDOFF_OPENING}{from} session in this folder. Its conversation so far is below; tool steps show as \
         [kind: title]. Read it, check the current state of the files, then {next}.\n\n\
         <conversation>\n{cut}{}\n</conversation>{HANDOFF_NEXT}{user_message}",
        &transcript[start..],
        next = if user_message.is_empty() { "carry on where the last agent message leaves off" } else { "answer the user's next message" },
    )
}

/// What the user typed, from a message that may be a hand-off prompt or an invisible system notice: the transcript
/// or system prompt in front of it was already on screen (or represented by a compact notice), and copying it into the
/// chat would clutter the transcript or nest it into the next hand-off.
fn typed_part(text: &str) -> Option<&str> {
    if is_hidden_prompt(text) {
        return Some("");
    }
    let mut changed = false;
    let mut rest = text;
    if rest.starts_with(HANDOFF_OPENING)
        && let Some(at) = rest.find(HANDOFF_NEXT)
    {
        rest = &rest[at + HANDOFF_NEXT.len()..];
        changed = true;
    }
    let trimmed_pref = SOURCE_CONTROL_PREFERENCE.trim_start_matches('\n');
    if let Some(before) = rest.strip_suffix(SOURCE_CONTROL_PREFERENCE) {
        rest = before;
        changed = true;
    } else if let Some(before) = rest.strip_suffix(trimmed_pref) {
        rest = before.trim_end_matches('\n');
        changed = true;
    }
    changed.then_some(rest)
}

/// Strips hidden notices (`\n\n[m4code notice]` / `\n\n[m4code usage notice]`) appended by `prompt_blocks`
/// when an adapter replays a user prompt back in `user_message_chunk`s. Never used by `Thread::sent`, so
/// genuine user messages that quote those markers are preserved verbatim.
fn strip_replayed_hidden_tail(text: &str) -> Option<&str> {
    let mut earliest: Option<usize> = None;
    for opening in [HIDDEN_NOTICE_OPENING, USAGE_NOTICE_OPENING] {
        let marker = format!("\n\n{opening}");
        if let Some(at) = text.find(&marker) {
            earliest = Some(earliest.map_or(at, |prev| prev.min(at)));
        }
    }
    earliest.map(|at| &text[..at])
}

fn merge_tool(call: &mut ToolCall, update: &Value) {
    if let Some(title) = update["title"].as_str() {
        call.title = title.to_string();
    }
    if let Some(kind) = update["kind"].as_str() {
        call.kind = kind.to_string();
    }
    if let Some(status) = update["status"].as_str().and_then(ToolStatus::parse) {
        call.status = status;
    }
    if update.get("content").is_some_and(Value::is_array) {
        call.content = items(update, "content").filter_map(tool_content).collect();
    }
    if update.get("locations").is_some_and(Value::is_array) {
        let parsed: Vec<_> = items(update, "locations")
            .filter_map(|l| Some((PathBuf::from(l["path"].as_str()?), l["line"].as_u64().map(|n| n as u32))))
            .collect();
        if !parsed.is_empty() {
            call.locations = parsed;
        }
    }
    call.details.apply(&call.kind, update);
    if call.kind == "execute" {
        if update["_meta"]["terminal_info"].is_object() {
            call.details.terminal_running = true;
        }
        let exit = &update["_meta"]["terminal_exit"];
        if exit.is_object() {
            call.details.exit_code = exit["exit_code"].as_i64().or(call.details.exit_code);
        }
        if exit.is_object() || call.details.exit_code.is_some() {
            call.details.terminal_running = false;
            call.status = if call.details.exit_code.is_some_and(|code| code != 0)
                || exit["signal"].as_str().is_some() || call.status == ToolStatus::Failed
            { ToolStatus::Failed } else { ToolStatus::Done };
        } else if call.details.terminal_running && call.status == ToolStatus::Done {
            // A background Bash call is complete before its command exits.
            call.status = ToolStatus::Running;
        }
    }
    if let Some(agent_type) = subagent_type(update) {
        call.subagent = Some(agent_type);
    }
}

/// The agent type a tool call starts, when it starts one of the harness's own subagents: Claude Code's Agent tool,
/// OpenCode's task tool, Codex's `spawnAgent`, or Antigravity's `invoke_subagent`.
fn subagent_type(update: &Value) -> Option<String> {
    if let Some(agent_type) = update.pointer("/_meta/m4code/subagent").and_then(Value::as_str).filter(|t| !t.is_empty()) {
        return Some(agent_type.to_string());
    }
    let input = &update["rawInput"];
    if let Some(agent_type) = input["subagent_type"].as_str().filter(|t| !t.is_empty()) {
        return Some(agent_type.to_string());
    }
    if let Some(role) = input["Role"].as_str().filter(|t| !t.is_empty())
        && input["Prompt"].is_string()
    {
        return Some(role.to_string());
    }
    if input["Subagents"].is_array() {
        return Some("antigravity".to_string());
    }
    (update["kind"] == "think"
        && input["prompt"].is_string()
        && (input["description"].is_string() || matches!(update["title"].as_str(), Some("Agent" | "Task"))))
        .then(|| "general-purpose".to_string())
}

fn tool_content(item: &Value) -> Option<ToolContent> {
    match item["type"].as_str()? {
        "content" => {
            let content = &item["content"];
            if content["type"] == "image" {
                let mime = content["mimeType"].as_str()?;
                let data = content["data"].as_str()?;
                (matches!(mime, "image/png" | "image/jpeg" | "image/webp") && data.len() <= 8 * 1024 * 1024)
                    .then(|| ToolContent::Image { mime: mime.into(), data: data.into() })
            } else {
                content["text"].as_str().map(|text| ToolContent::Text(text.to_string()))
            }
        }
        "diff" => Some(ToolContent::Diff {
            path: PathBuf::from(item["path"].as_str()?),
            old: item["oldText"].as_str().map(String::from),
            new: item["newText"].as_str().unwrap_or_default().to_string(),
        }),
        _ => None,
    }
}

/// The choices of a `select` config option. ACP lets an agent group them (`{group, name, options}`); m4code lists
/// them in order, without the groups.
pub fn select_choices(option: &Value) -> impl Iterator<Item = &Value> {
    items(option, "options").flat_map(|choice| match choice["options"].as_array() {
        Some(grouped) if choice.get("value").is_none() => grouped.iter().collect::<Vec<_>>(),
        _ => vec![choice],
    })
}

fn items<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}

fn str_of(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_default().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_harness_start_is_left_out_of_the_transcript() {
        let entries = [
            Entry::User("hello".into()),
            Entry::adapter_started("Claude Code"),
            Entry::Agent("hi".into()),
        ];
        assert_eq!(transcript_of(&entries, 0, 10), "User: hello\n\nAgent: hi");
    }

    fn thread(updates: &[Value]) -> Thread {
        let mut t = Thread::default();
        for u in updates {
            t.apply(u);
        }
        t
    }

    fn chunk(kind: &str, text: &str) -> Value {
        json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}})
    }

    #[test]
    fn replay_settles_only_unfinished_operations() {
        let mut t = Thread {
            entries: vec![
                Entry::Notice { text: "Starting".into(), error: false, event: Some(NoticeEvent { kind: NoticeKind::Handoff, active: true }), thread_id: None },
                Entry::Notice { text: "Done".into(), error: false, event: Some(NoticeEvent { kind: NoticeKind::Compaction, active: false }), thread_id: None },
            ],
            ..Default::default()
        };
        t.settle_notices();
        assert!(matches!(&t.entries[0], Entry::Notice { text, error: true, event: Some(e), .. } if text == "Handoff did not finish." && !e.active));
        assert!(matches!(&t.entries[1], Entry::Notice { text, error: false, .. } if text == "Done"));
    }

    #[test]
    fn delayed_steer_echoes_do_not_merge_into_the_last_user_message() {
        let mut live = Thread::default();
        live.steered("first");
        live.steered("second");
        for text in ["fir", "st", "second"] {
            live.apply(&chunk("user_message_chunk", text));
        }
        assert_eq!(live.entries, [Entry::User("first".into()), Entry::User("second".into())]);
    }

    #[test]
    fn a_steered_message_is_not_doubled_by_its_echo() {
        let mut live = Thread::default();
        live.steered("steered in");
        live.apply(&chunk("user_message_chunk", "steered "));
        live.apply(&chunk("user_message_chunk", "in"));
        live.apply(&chunk("agent_message_chunk", "ok"));
        assert_eq!(live.entries, [Entry::User("steered in".into()), Entry::Agent("ok".into())]);

        let mut quiet = Thread::default();
        quiet.steered("again");
        quiet.turn_over();
        quiet.apply(&chunk("agent_message_chunk", "ok"));
        quiet.apply(&chunk("user_message_chunk", "again"));
        assert_eq!(quiet.entries, [Entry::User("again".into()), Entry::Agent("ok".into()), Entry::User("again".into())]);
    }

    #[test]
    fn tool_index_follows_append_truncation_and_replaced_history() {
        let tool = |id: &str| Entry::Tool(ToolCall { id: id.into(), ..Default::default() });
        let mut t = Thread { entries: vec![Entry::User("hello".into()), tool("a")], ..Default::default() };
        assert_eq!(t.tool_at("a"), Some(1));
        t.entries.push(tool("b"));
        assert_eq!(t.tool_at("b"), Some(2));
        t.entries = vec![tool("b"), tool("c"), tool("a")];
        assert_eq!(t.tool_at("a"), Some(2));
        t.entries.truncate(1);
        assert_eq!(t.tool_at("a"), None);
        assert_eq!(t.tool_at("b"), Some(0));
    }

    #[test]
    fn a_hand_off_shows_only_the_message_the_user_typed_and_trims_long_transcripts() {
        let long = format!("User: {}é the end", "x".repeat(HANDOFF_MAX_CHARS));
        let prompt = handoff_prompt("Codex", &long, "finish up");
        assert!(prompt.contains("[earlier messages left out]") && prompt.contains("é the end\n</conversation>"));
        assert!(!prompt.contains("User: x"));

        let mut live = Thread::default();
        live.sent(prompt.clone());
        assert_eq!(live.entries, [Entry::User("finish up".into())]);

        let (head, tail) = prompt.split_at(prompt.len() - 25);
        assert_eq!(thread(&[chunk("user_message_chunk", head), chunk("user_message_chunk", tail)]).entries, [Entry::User("finish up".into())]);

        let by_agent = handoff_prompt("Claude Code", "User: plan it", "");
        assert!(thread(&[chunk("user_message_chunk", &by_agent)]).entries.is_empty());

        let hidden = "[m4code usage notice] 90% used.";
        assert!(Thread::default().sent(hidden).is_none());
        assert!(thread(&[chunk("user_message_chunk", hidden)]).entries.is_empty());
        assert_eq!(thread(&[chunk("user_message_chunk", "What does \"User's next message:\" mean?")]).entries.len(), 1);

        let replayed = format!("change the worktree please{SOURCE_CONTROL_PREFERENCE}");
        assert_eq!(
            thread(&[chunk("user_message_chunk", &replayed)]).entries,
            [Entry::User("change the worktree please".into())]
        );

        let replayed_with_nudges = format!(
            "ship the fix\n\n[m4code usage notice] Ahead of pace.\n\n[m4code notice] Call ask_advisor.{SOURCE_CONTROL_PREFERENCE}"
        );
        assert_eq!(
            thread(&[chunk("user_message_chunk", &replayed_with_nudges)]).entries,
            [Entry::User("ship the fix".into())]
        );

        // Chunked replay keeps suppressing the hidden notice tail across subsequent chunks of the same message.
        assert_eq!(
            thread(&[
                chunk("user_message_chunk", "ship the fix\n\n[m4code "),
                chunk("user_message_chunk", "usage notice] Ahead of pace."),
                chunk("user_message_chunk", "\n- bullet without marker"),
            ]).entries,
            [Entry::User("ship the fix".into())]
        );

        // Genuine user messages sent via `Thread::sent` are never truncated even if they paste a log mentioning `[m4code notice]`.
        let pasted = "look at this log:\n\n[m4code notice] some pasted line\nkeep this too";
        let mut live = Thread::default();
        assert_eq!(live.sent(pasted), Some(0));
        assert_eq!(live.entries, [Entry::User(pasted.into())]);
    }

    #[test]
    fn a_message_steered_in_while_the_agent_writes_goes_under_the_whole_message() {
        let said = |id: &str, text: &str| json!({"sessionUpdate": "agent_message_chunk", "messageId": id, "content": {"type": "text", "text": text}});
        let mut t = thread(&[said("m1", "If the session")]);
        assert_eq!(t.sent("our implementation"), Some(1));
        assert_eq!(t.apply(&said("m1", " sends a title.")), Some(0));
        assert_eq!(t.apply(&said("m2", "Our implementation")), Some(2));
        assert_eq!(t.entries, [
            Entry::Agent("If the session sends a title.".into()),
            Entry::User("our implementation".into()),
            Entry::Agent("Our implementation".into()),
        ]);
    }

    #[test]
    fn shell_deltas_accumulate_and_final_output_replaces_the_snapshot() {
        let mut state = thread(&[
            json!({"sessionUpdate":"tool_call", "toolCallId":"shell", "kind":"execute", "rawInput":{"command":"npm test"}}),
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"shell", "_meta":{"terminal_output_delta":{"data":"first\n"}}}),
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"shell", "_meta":{"terminal_output_delta":{"data":"second\n"}}}),
        ]);
        assert_eq!(state.tool("shell").unwrap().details.output.as_deref(), Some("first\nsecond\n"));
        state.apply(&json!({"sessionUpdate":"tool_call_update", "toolCallId":"shell", "status":"failed",
            "rawOutput":{"formatted_output":"first\nsecond\nfailed\n","exit_code":1}}));
        let tool = state.tool("shell").unwrap();
        assert_eq!(tool.details.output.as_deref(), Some("first\nsecond\nfailed\n"));
        assert_eq!(tool.details.exit_code, Some(1));
    }

    #[test]
    fn acp_terminal_output_stays_live_until_exit_and_maps_exit_status() {
        let mut state = thread(&[
            json!({"sessionUpdate": "tool_call", "toolCallId": "bash", "kind": "execute", "status": "in_progress",
                "rawInput": {"command": "npm run dev"}, "_meta": {"terminal_info": {"terminal_id": "bash"}}}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "bash", "status": "completed",
                "_meta": {"terminal_output_delta": {"terminal_id": "bash", "data": "Starting...\n"}}}),
        ]);
        assert_eq!(state.tool("bash").unwrap().status, ToolStatus::Running);
        state.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "bash",
            "_meta": {"terminal_output": {"terminal_id": "bash", "data": "Stopped\n"},
                "terminal_exit": {"terminal_id": "bash", "exit_code": 0, "signal": null}}}));
        let tool = state.tool("bash").unwrap();
        assert_eq!(tool.status, ToolStatus::Done);
        assert!(!tool.details.terminal_running);

        let killed = thread(&[
            json!({"sessionUpdate": "tool_call", "toolCallId": "b2", "kind": "execute", "status": "in_progress",
                "_meta": {"terminal_info": {"terminal_id": "b2"}}}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "b2",
                "_meta": {"terminal_exit": {"terminal_id": "b2", "exit_code": null, "signal": "SIGTERM"}}}),
        ]);
        assert_eq!(killed.tool("b2").unwrap().status, ToolStatus::Failed);
    }

    #[test]
    fn cache_usage_parses_acp_and_anthropic_shapes() {
        let acp = TurnUsage::parse(&json!({"inputTokens": 10_000, "cachedReadTokens": 8_000, "cachedWriteTokens": 500, "outputTokens": 250})).unwrap();
        assert_eq!(acp, TurnUsage { input_tokens: 10_000, cached_read_tokens: 8_000, cached_write_tokens: 500, output_tokens: 250 });
        let anthropic = TurnUsage::parse(&json!({"input_tokens": 1_000, "cache_read_input_tokens": 7_000, "cache_creation_input_tokens": 2_000, "output_tokens": 300})).unwrap();
        assert_eq!(anthropic, TurnUsage { input_tokens: 10_000, cached_read_tokens: 7_000, cached_write_tokens: 2_000, output_tokens: 300 });
        assert_eq!(TurnUsage::parse(&json!({})), None);
    }

    #[test]
    fn m4code_mcp_titles_from_every_harness_set_server_and_capture_json() {
        for (id, title) in [
            ("claude", "mcp__m4code__ask_advisor"),
            ("antigravity", "mcp_m4code.ask_advisor"),
            ("antigravity_eager", "Run mcp_m4code_list_models"),
            ("codex", "m4code: ask_advisor"),
            ("opencode", "m4code_ask_advisor"),
        ] {
            let state = thread(&[
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": id,
                    "title": title,
                    "kind": "other",
                    "rawInput": {"question": "check"},
                }),
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": id,
                    "status": "completed",
                    "rawOutput": {"answer": "ok"},
                }),
            ]);
            let tool = state.tool(id).unwrap();
            assert_eq!(tool.details.server.as_deref(), Some("m4code"), "{title}");
            assert!(tool.details.request.as_deref().unwrap_or("").contains("check"), "{title}");
            assert!(tool.details.response.as_deref().unwrap_or("").contains("ok"), "{title}");
        }

        let control = thread(&[
            json!({"sessionUpdate": "tool_call", "toolCallId": "file", "title": "m4code.rs", "kind": "read"}),
            json!({"sessionUpdate": "tool_call", "toolCallId": "other_mcp", "title": "mcp__github__list_issues", "kind": "other"}),
        ]);
        assert_eq!(control.tool("file").unwrap().details.server, None);
        assert_eq!(control.tool("other_mcp").unwrap().details.server.as_deref(), Some("github"));
    }
}
