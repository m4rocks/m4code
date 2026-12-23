//! The wire between a client and a host: JSON-RPC 2.0 over one WebSocket. Every type here derives `ts_rs::TS`, and
//! `cargo test` writes the TypeScript to `src/protocol/`. No I/O. The conversation model itself (`Entry`, `ToolCall`,
//! ...) lives in `harness::thread`, where the ACP updates are folded into it, and is re-exported here.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

pub mod github;
pub mod replica;
pub mod harness_config;

pub use crate::harness::{Harness, SteeringMode};
pub use crate::harness::acp::{ElicitationField, ElicitationKind, ElicitationOption};
pub use crate::harness::defaults::Effort;
pub use crate::harness::permission::Permission;
pub use crate::harness::thread::{CacheUsage, Command, ConfigOption, Entry, PlanItem, ToolCall, ToolContent, ToolDetails, ToolStatus, TurnUsage};

/// Bumped only for a breaking wire change. Additive changes add a capability flag instead.
pub const PROTOCOL_VERSION: u32 = 2;

/// What this host can do. A client hides what a host lacks rather than failing on it.
pub const CAPABILITIES: &[&str] = &[
    "threads", "turn-steering", "turn-steer-follow-up", "turn-queue", "approvals", "questions", "plans", "attachments", "compaction",
    "thread.snooze", "thread.pin", "thread.close", "usage.windows", "usage.pace",
    "git.status", "git.diff", "git.commit", "git.push", "git.checkpoints", "git.worktrees", "worktrees.switch", "files.read",
    "files.write", "files.search", "terminal", "skills", "github", "platform", "devices.pair", "peers", "handoff", "side-chat",
    "cards", "lsp", "session-replication-v2",
];

/// `GET /.well-known/m4code/host`, unauthenticated.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostDescriptor {
    pub environment_id: String,
    pub host_name: String,
    #[serde(default)]
    pub address: Option<String>,
    pub protocol_version: u32,
    pub version: String,
    pub capabilities: Vec<String>,
    pub pairing_open: bool,
    /// What sort of computer it runs on. A host from before this field says nothing.
    #[serde(default)]
    pub machine: Option<MachineKind>,
}

/// The sort of computer a host runs on, which a client shows as its icon.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MachineKind {
    Laptop,
    Desktop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ClientKind {
    Desktop,
    Browser,
    Mobile,
}

/// The reply to `host.hello`: everything a client needs to draw the first frame.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Welcome {
    pub host: HostDescriptor,
    pub home: String,
    pub projects: Vec<Project>,
    pub threads: Vec<ThreadSummary>,
    pub harnesses: Vec<HarnessInfo>,
    pub usage: Vec<UsageWindow>,
    pub settings: Value,
    /// Linked and discovered peer hosts known to this machine.
    #[serde(default)]
    pub peers: Vec<PeerSummary>,
    /// The sequence of the last workspace event, so a reconnect can ask for what it missed.
    pub seq: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub branch: Option<String>,
    pub remote: Option<String>,
    pub trusted: bool,
    pub added_at: i64,
}

/// The attention state the session list shows as an icon. Never a sort key or a group (D42).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ThreadStatus {
    /// No agent process; opening the thread or sending starts one.
    #[default]
    Stopped,
    Starting,
    Idle,
    Working,
    /// An approval or a question waits on the user.
    NeedsYou,
    Failed,
    /// A usage window ran out; `limit` says when it resets.
    Limited,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    pub id: String,
    pub project_id: Option<String>,
    pub cwd: String,
    pub title: String,
    pub harness: Harness,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission: Option<Permission>,
    pub status: ThreadStatus,
    /// Why the status is `failed` or `limited`, in a sentence.
    pub status_reason: Option<String>,
    pub created_at: i64,
    pub last_activity: i64,
    pub last_visited_at: Option<i64>,
    pub snoozed_until: Option<i64>,
    pub pinned_at: Option<i64>,
    pub closed_at: Option<i64>,
    /// A child session (a subagent or one an agent started) shows as a card in this thread, never in the list (D46).
    pub parent_id: Option<String>,
    /// A side chat is a second conversation beside `parent_id`, outside the inbox.
    pub side: bool,
    pub worktree: Option<String>,
    pub tokens: u64,
    pub cost_usd: Option<f64>,
    pub context: Option<ContextUse>,
    /// Where the user dragged the session in the list: it sorts as if it had been created at this time (ms). `None`
    /// keeps it at its creation time.
    pub position: Option<i64>,
    /// What a running session is doing right now (e.g. its active tool title or `"Thinking…"`), or what it asks while it
    /// waits on the user. Cleared once idle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub current_step: Option<String>,
    /// While `limited`: when the spent usage window resets, once that is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit_resets_at: Option<i64>,
    /// While `limited`: the turn carries on by itself at that reset, by the setting or because the user asked for this one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub resumes: bool,
    /// True when this child thread is projected from a provider-native subagent rather than spawned by m4code.
    #[serde(default)]
    pub native: bool,
}

impl ThreadSummary {
    /// A thread an agent started for its own work, as opposed to a side chat the user opened from another.
    pub fn is_subagent(&self) -> bool {
        self.parent_id.is_some() && !self.side
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ContextUse {
    pub used: u64,
    pub size: u64,
}

/// What happens when a usage window runs out mid-turn (D48).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum LimitPolicy {
    /// Stop and tell the user.
    #[default]
    Pause,
    /// Wait for the reset, then continue the turn.
    AutoResume,
    /// Hand the conversation to another harness and model.
    Handoff { harness: Harness, model: Option<String> },
}

/// Everything about one thread beyond its row: the conversation and the session's live state.
#[derive(Clone, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDetail {
    pub summary: ThreadSummary,
    pub entries: Vec<Entry>,
    #[serde(default)]
    #[ts(optional)]
    pub entry_timestamps: Option<Vec<Option<i64>>>,
    /// Per entry, how a user message arrived when not the usual way (`EntryOrigin`); `null` elsewhere.
    #[serde(default)]
    #[ts(optional)]
    pub entry_origins: Option<Vec<Option<EntryOrigin>>>,
    pub state: ThreadState,
}

/// The parts of a live session that change as a whole and are cheap to resend.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ThreadState {
    pub plan: Vec<PlanItem>,
    pub commands: Vec<Command>,
    pub config: Vec<ConfigOption>,
    pub modes: Vec<(String, String)>,
    pub mode: Option<String>,
    pub cache_usage: CacheUsage,
    pub pending: Vec<PendingRequest>,
    pub queued: Vec<QueuedMessage>,
    /// When the running turn started, for the live elapsed timer.
    pub turn_started_at: Option<i64>,
    /// Present when the estimated prompt cache window has passed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cache_expired: Option<bool>,
    /// Present when the session is large enough (>= 60k tokens) and its prompt cache has expired,
    /// so starting fresh or switching agents pays no extra cache penalty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cold_pivot: Option<bool>,
    pub checkpoints: Vec<Checkpoint>,
    /// When each turn ran, oldest first, for the "Worked for 42s" a finished turn folds under.
    pub turns: Vec<TurnSpan>,
    /// Config values the harness refused, in words.
    pub config_errors: Vec<String>,
    /// GitHub issues and pull requests attached to this session, oldest first.
    #[serde(default)]
    pub attached_github: Vec<github::AttachedGithub>,
    /// Ids of other sessions linked to this one, oldest first.
    #[serde(default)]
    pub linked_sessions: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum PendingRequest {
    Permission {
        id: String,
        title: String,
        tool: Option<ToolCall>,
        options: Vec<PermissionOption>,
    },
    Question {
        id: String,
        title: String,
        fields: Vec<ElicitationField>,
    },
}

impl PendingRequest {
    pub fn id(&self) -> &str {
        match self {
            Self::Permission { id, .. } | Self::Question { id, .. } => id,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub id: String,
    pub name: String,
    /// ACP's kind: allow_once, allow_always, reject_once, reject_always.
    pub kind: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessage {
    pub id: String,
    pub text: String,
    pub attachments: Vec<String>,
    pub created_at: i64,
    /// Where the message came from, when not straight from the user's composer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin: Option<EntryOrigin>,
    /// The agent that is to read it, when that is not the one the session had: the session moves there first, once the
    /// message's turn comes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub handoff: Option<HandoffTarget>,
}

impl QueuedMessage {
    pub(crate) fn is_follow_up(&self) -> bool {
        matches!(self.origin, Some(EntryOrigin::Steer | EntryOrigin::Answer))
    }
}

/// How a user message reached the conversation, when it was not typed into the composer and sent the usual way. The
/// client draws it as a small note above the message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum EntryOrigin {
    /// Sent into the running turn instead of waiting for it to end.
    #[serde(alias = "steerRestart")]
    Steer,
    /// Sent by another session's agent, such as the first message of a session it started.
    Session { id: String, title: String },
    /// The user's answer to a question the agent asked without waiting for it; the message quotes the question.
    Answer,
    /// m4code's word to carry on after `switch_worktree` moved the session into `label`.
    Worktree { label: String },
    /// m4code's word to carry on after it handed the conversation to `harness` (its display name) because the usage
    /// limit ran out.
    LimitHandoff { harness: String },
    /// m4code's word to carry on once the usage window that ran out reset.
    LimitResume,
    /// A final cleanup turn after GitHub confirms that every attached item has closed.
    GithubCleanup,
    /// The user's retry of an earlier turn, on another `model` or at a higher `thinking` level when set (display names).
    /// The message keeps the retry prefix the agent reads; the client hides it behind this note.
    Retry { model: Option<String>, thinking: Option<String> },
}

impl EntryOrigin {
    /// Whether a client may claim this origin in `message.send`. The others name sessions or things m4code did, which
    /// only the host may say.
    pub fn from_client(&self) -> bool {
        matches!(self, Self::Retry { .. })
    }
}

/// One turn's run: where in the conversation it started and how long it took.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TurnSpan {
    /// The first entry the turn added: its message, or what the agent wrote when it took up work on its own.
    pub entry_index: u32,
    pub started_at: i64,
    /// Unset while the turn runs.
    pub ended_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub ordinal: u32,
    /// The hidden ref holding the tree as it was before turn `ordinal`.
    pub git_ref: String,
    /// The conversation length when the turn started, so a rewind knows where to cut.
    pub entry_index: u32,
    pub created_at: i64,
    pub prompt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HarnessInfo {
    pub harness: Harness,
    pub name: String,
    pub enabled: bool,
    /// Why it cannot run, in words: a missing CLI, no sign-in, an old Node.
    pub problem: Option<String>,
    pub models: Vec<ModelInfo>,
    pub efforts: Vec<Effort>,
    pub permissions: Vec<Permission>,
    pub capabilities: Vec<String>,
    /// How this harness handles a message steered into a running turn.
    #[serde(default)]
    pub steering: SteeringMode,
    /// Whether active steering interrupts in-flight tool calls.
    #[serde(default)]
    pub steering_interrupts_tools: bool,
    /// Whether active steering accepts attachments; when false, attachments wait for the next prompt.
    #[serde(default)]
    pub steering_accepts_attachments: bool,
    /// Shown in the composer when `steering` is `queueOnly`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub steering_reason: Option<String>,
    /// The slash commands this harness's last session advertised; empty until one has run.
    pub commands: Vec<Command>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub efforts: Option<Vec<Effort>>,
    pub id: String,
    pub name: String,
}

/// One usage window of one harness, such as Claude's five-hour or weekly limit.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub harness: Harness,
    pub id: String,
    pub label: String,
    pub used_pct: Option<f32>,
    pub resets_at: Option<i64>,
    pub window_duration_mins: Option<u32>,
    pub checked_at: i64,
    pub pace: Pace,
}

/// How spending compares with the share of the window that has passed, with a five-point deadband.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum Pace {
    #[default]
    Unknown,
    OnPace,
    Ahead { points: f32 },
    Behind { points: f32 },
}

/// A host-to-client notification: `{"jsonrpc":"2.0","method":"event","params":Event}`.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "type")]
pub enum Event {
    Thread { seq: u64, thread: ThreadSummary },
    ThreadRemoved { seq: u64, id: String },
    Projects { seq: u64, projects: Vec<Project> },
    Harnesses { harnesses: Vec<HarnessInfo> },
    Usage { windows: Vec<UsageWindow> },
    Settings { settings: Value },
    Peers { peers: Vec<PeerSummary> },
    /// A session of another desktop, which is away, was closed or reopened from one of this host's clients. The others
    /// show it at once; its own desktop takes it when it is back (`replicas.apply`).
    CloseChange { change: replica::CloseChange },
    /// One conversation entry changed or was appended (`index == len`). Only sent to subscribers of the thread.
    Entry {
        thread_id: String,
        index: u32,
        entry: Entry,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        origin: Option<EntryOrigin>,
    },
    /// Text added to the end of a message or a thought that is still being written. `at` is the length in UTF-16 units of
    /// the text it follows: a client with more keeps that much of its own, and one with less has missed an event. Only
    /// sent to a client that asked for it at `host.hello`.
    Append { thread_id: String, index: u32, at: u32, text: String },
    /// The conversation was cut (a rewind) or replaced (a reload); the client drops what it has past `len`.
    Truncate { thread_id: String, len: u32 },
    State { thread_id: String, state: ThreadState },
    Terminal { id: String, data: String },
    TerminalExit { id: String, code: Option<i32> },
    /// One JSON-RPC message from a language server (`lsp.start`), delivered only to the socket that started it.
    Lsp { id: String, message: Value },
    /// The language server ended; its id is gone.
    LspExit { id: String },
    FilesChanged { root: String, paths: Vec<String> },
    /// A component mapping for `project` (`Architecture::project`) started or ended.
    Architecture { project: String, job: ArchitectureJob },
    Notify { thread_id: Option<String>, title: String, body: String, kind: NotifyKind },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum NotifyKind {
    NeedsYou,
    Finished,
    Failed,
    Limited,
    Info,
}

/// Stable failure codes; the message is shown verbatim.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    BadRequest,
    NotFound,
    Unauthorized,
    Forbidden,
    Conflict,
    Unsupported,
    TooLarge,
    Failed,
}

impl ErrorCode {
    pub fn rpc_code(self) -> i64 {
        match self {
            Self::BadRequest => -32602,
            Self::NotFound => -32004,
            Self::Unauthorized => -32001,
            Self::Forbidden => -32003,
            Self::Conflict => -32009,
            Self::Unsupported => -32010,
            Self::TooLarge => -32013,
            Self::Failed => -32000,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RpcError {
    pub code: ErrorCode,
    pub message: String,
}

impl RpcError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

impl<E: std::fmt::Display> From<E> for RpcError {
    fn from(error: E) -> Self {
        Self::new(ErrorCode::Failed, error.to_string())
    }
}

/// Missing versions predate negotiation and are therefore protocol 1. Check the raw JSON before deserializing
/// versioned payload types, whose shapes may be incompatible across versions.
pub fn ensure_protocol_version(value: &Value) -> Result<(), RpcError> {
    let version = value.get("protocolVersion").and_then(Value::as_u64).unwrap_or(1);
    if version == u64::from(PROTOCOL_VERSION) {
        Ok(())
    } else {
        Err(RpcError::new(ErrorCode::Unsupported, "Update m4code"))
    }
}

/// `threads.create`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreateThread {
    pub cwd: String,
    pub harness: Option<Harness>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission: Option<Permission>,
    pub prompt: Option<String>,
    pub attachments: Vec<String>,
    pub parent_id: Option<String>,
    pub side: bool,
    pub worktree: bool,
    /// An existing worktree of the project to start in (its folder name, or `main`), or the name for a new one, which
    /// starts from `worktree_base`. Overrides `worktree`.
    #[serde(default)]
    #[ts(optional)]
    pub worktree_name: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub worktree_base: Option<WorktreeBase>,
    /// Set by the host for a session another session's agent started; never read from the wire.
    #[serde(skip)]
    #[ts(skip)]
    pub origin: Option<EntryOrigin>,
}

/// Target harness (and optional model/effort) for a cross-harness handoff staged in the composer until send.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HandoffTarget {
    pub harness: Harness,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
}

/// `message.send`. `steer` delivers it into the running turn where the harness can take that; otherwise it queues.
#[derive(Clone, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SendMessage {
    pub thread_id: String,
    pub text: String,
    pub attachments: Vec<String>,
    pub steer: bool,
    /// When set, move the thread to this harness before delivering the message (waiting for the running turn if queued).
    #[serde(default)]
    #[ts(optional)]
    pub handoff: Option<HandoffTarget>,
    /// How the message came about when the user did not type it, such as a retry. Only origins a client may claim
    /// (`EntryOrigin::from_client`) are kept.
    #[serde(default)]
    #[ts(optional)]
    pub origin: Option<EntryOrigin>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    /// Git ignores it. The editor's tree still lists it, greyed out; a host from before this field sends none.
    #[serde(default)]
    pub ignored: bool,
}

/// Saved source indexed for the architecture pane. Paths use project-relative forward slashes,
/// are sorted, and are sent once: symbols and imports refer to them by index into `files`.
#[derive(Default, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Architecture {
    pub files: Vec<String>,
    pub symbols: Vec<SourceSymbol>,
    pub imports: Vec<SourceImport>,
    /// A cap or the walk limit cut the scan short.
    pub truncated: bool,
    /// Files passed over: links, non-text, too large or unreadable.
    pub skipped: u32,
    /// The project's named components, parents before their children. Empty until a model has mapped the project.
    pub components: Vec<Component>,
    /// For each of `files`, the deepest component that owns it, by index into `components`; `null` is unassigned.
    /// Every component owns a subset of its parent's files, so the tree partitions the files at every level.
    pub owners: Vec<Option<u32>>,
    /// Groups the sessions of one repository, its worktrees included; `architecture` events name it.
    pub project: String,
    /// The mapping running for this project, so a pane opened mid-run shows it.
    pub job: Option<ArchitectureJob>,
}

/// A part of the project a model named and the scan confirmed: it owns at least one file.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Component {
    /// A slug that stays the same when the project is mapped again, so references to it survive.
    pub id: String,
    pub name: String,
    pub purpose: String,
    /// Index into `components`.
    pub parent: Option<u32>,
    /// A model has broken it down; its children, if any, follow it.
    pub explored: bool,
    /// The user named it; mapping again keeps its name and files.
    pub pinned: bool,
}

/// A mapping in progress, or how the last one ended.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "state")]
pub enum ArchitectureJob {
    /// `component` is the id being broken down; none maps the whole project.
    Running { component: Option<String> },
    Finished { component: Option<String> },
    Failed { component: Option<String>, message: String },
}

/// A definition in `files[file]`. Line numbers start at one.
#[derive(Serialize, TS)]
pub struct SourceSymbol {
    pub file: u32,
    pub line: u32,
    pub name: String,
    pub kind: String,
}

/// A candidate import from `files[from]` whose target `files[to]` is in this snapshot.
#[derive(Serialize, TS)]
pub struct SourceImport {
    pub from: u32,
    pub to: u32,
    pub line: u32,
    pub specifier: String,
}

/// A definition `files.symbols` found: a function, type or constant, where it is, and what kind it is.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CodeSymbol {
    pub name: String,
    /// The keyword it was declared with: `fn`, `class`, `struct`, `interface`, `def`, …
    pub kind: String,
    /// Relative to the root that was searched, with `/` separators.
    pub path: String,
    /// 1-based.
    pub line: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<GitFile>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitFile {
    pub path: String,
    /// Porcelain-style two letters: index then worktree.
    pub status: String,
    pub added: u32,
    pub removed: u32,
}

/// What a new worktree's branch starts from: origin's default branch (fetched first), or the commit the main checkout
/// is on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeBase {
    #[default]
    Main,
    Current,
}

/// A session working in a worktree, as the worktree list names it.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSession {
    pub id: String,
    pub title: String,
    pub status: ThreadStatus,
}

/// One working tree of a repository.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub folder: String,
    /// "main checkout" for the main one, else the folder's name.
    pub label: String,
    pub branch: Option<String>,
    pub main: bool,
    /// The folder the list was asked about is in this tree.
    pub current: bool,
    /// Git lists it, but the folder is gone.
    pub missing: bool,
    /// m4code made it, so removing it may delete its merged branch too.
    pub created_by_m4code: bool,
    /// The sessions (not closed) whose folder is this tree.
    pub sessions: Vec<WorktreeSession>,
}

/// `worktrees.list`: the working trees of the repository that holds `cwd`, the main checkout first.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeList {
    pub main_checkout: String,
    pub worktrees: Vec<WorktreeInfo>,
    /// Why no new worktree can be made here (no commits yet), or null.
    pub cannot_create: Option<String>,
    /// A free two-word name for a new worktree, such as `bright-fox`.
    pub suggested_name: String,
}

/// `worktrees.inspect`: what removing a worktree would throw away, and who still works in it.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeLeftovers {
    pub folder: String,
    /// Changed or new files, deleted with the worktree.
    pub files: u32,
    /// Commits no remote branch has; they stay on the worktree's branch.
    pub unpushed: u32,
    pub created_by_m4code: bool,
    /// A running session in the folder, which has to leave before the worktree can go.
    pub running: Option<WorktreeSession>,
}

/// A worktree folder in m4code's data folder, for Settings.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StoredWorktree {
    pub folder: String,
    pub name: String,
    /// The repository's main checkout; null when it is gone or git no longer lists the folder.
    pub main_checkout: Option<String>,
    pub branch: Option<String>,
    pub sessions: Vec<WorktreeSession>,
}

/// `worktrees.switch`: the session moved, or it would leave uncommitted files behind and the client asks first.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum WorktreeSwitch {
    Switched { folder: String, label: String },
    Uncommitted { files: u32, from: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub old: Option<String>,
    pub new: Option<String>,
    pub binary: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub scopes: Vec<String>,
    pub paired_at: i64,
    pub last_seen_at: Option<i64>,
    pub current: bool,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub client_kind: Option<ClientKind>,
    /// The id the client keeps across every host it pairs with, so one browser paired with three desktops is one client.
    #[serde(default)]
    pub client_id: Option<String>,
    /// Whether this device is a linked peer's callback token (`peers.return_device_id`), rather than an interactive client.
    #[serde(default)]
    pub peer_link: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub code: String,
    pub expires_at: i64,
    pub url: String,
}

/// Another m4code host linked directly to this host or discovered through a linked peer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PeerSummary {
    pub host_id: String,
    pub host_name: String,
    pub address: String,
    pub linked: bool,
    pub reachable: bool,
    pub last_reached_at: Option<i64>,
    pub last_error: Option<String>,
    pub via_host_id: Option<String>,
    #[serde(default)]
    pub machine: Option<MachineKind>,
    #[serde(default)]
    pub clients: Vec<Device>,
    /// Its recent sessions as of its last sync, for a client that cannot reach it to list them anyway.
    #[serde(default)]
    pub threads: Vec<ThreadSummary>,
}

/// A short-lived pairing invitation brokered by a linked peer so another client can connect directly.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PeerInvite {
    pub host_id: String,
    pub host_name: String,
    pub address: String,
    pub code: String,
    pub expires_at: i64,
}

/// One editor "Open in …" can launch, and whether it is on this machine.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EditorChoice {
    /// `vscode` or `zed`.
    pub id: String,
    pub label: String,
    pub available: bool,
    /// The one a plain click uses: the remembered pick, else the first installed.
    pub preferred: bool,
}

/// One CLI prerequisite checked by the desktop setup wizard (`git`, `gh`, `node`).
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ToolCheck {
    pub id: String,
    pub label: String,
    pub installed: bool,
    pub authenticated: Option<bool>,
    pub version: Option<String>,
    pub detail: Option<String>,
}

/// Tailscale connectivity and HTTPS Serve status on this host.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleCheck {
    pub installed: bool,
    pub connected: bool,
    pub dns_name: Option<String>,
    pub ipv4: Option<String>,
    pub https_url: Option<String>,
    pub https_error: Option<String>,
}

/// Snapshot of local CLIs, editors, and Tailscale status returned by `platform.checks`.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SystemChecks {
    pub tools: Vec<ToolCheck>,
    pub tailscale: TailscaleCheck,
    pub editors: Vec<EditorChoice>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillInfo {
    pub name: String,
    pub source: String,
    pub skill_id: String,
    pub description: String,
    pub path: String,
    pub enabled: bool,
    pub global_enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillCatalogEntry {
    pub source: String,
    pub skill_id: String,
    pub name: String,
    pub installs: u64,
    pub is_official: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RepoSkillInfo {
    pub name: String,
    pub description: String,
    pub folder: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillsUpdateResult {
    pub updated: u32,
    pub failures: Vec<String>,
}
