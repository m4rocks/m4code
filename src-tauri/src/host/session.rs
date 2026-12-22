//! One live agent session, owned by the host and independent of any window. Each thread
//! with a running agent has one actor task: it owns the ACP connection and the conversation model, takes commands
//! from the RPC layer, and publishes entry, state and summary events.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::StreamExt;
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::harness::acp::{
    self, Connection, ElicitationField, ElicitationKind, Event as AcpEvent, Launch,
};
use crate::harness::permission::Permission;
use crate::harness::thread::{Entry, NoticeEvent, NoticeKind, Thread, ToolStatus};
use crate::harness::{Adapter, Harness, LiveSteering, Reopen, SteeringMode};
use crate::protocol::{
    Checkpoint, ContextUse, EntryOrigin, Event, NotifyKind, PendingRequest, PermissionOption,
    QueuedMessage, ThreadState, ThreadStatus,
};
use crate::store::db::{Tokens, now_ms};

use super::Host;

/// How often a running session looks at the stored usage windows, as the old app's poll did.
const LIMITS_TICK: Duration = Duration::from_secs(60);

/// How long entry changes gather before they go out. An agent streams a reply in tens of chunks a second; each entry
/// that changed is published once per interval, with its whole text, instead of once per chunk.
const PUBLISH_INTERVAL: Duration = Duration::from_millis(40);

/// How long an agent that resumed after its prompt answered (`Hold`) must go quiet once it has closed its step before
/// its turn counts as over: three seconds is the subagent runner's rule for agy.
const RESUMED_QUIET: Duration = Duration::from_secs(3);
/// A step that never sends its closing mark ends after this much silence with no tool running.
const SILENCE_LIMIT: Duration = Duration::from_secs(60);
/// A hold lets go after this whatever the agent says: one that lost a command's wake would otherwise keep the session
/// working forever. Thirty minutes still leaves a long build room, as t3code's hold for agy does.
const HOLD_LIMIT: Duration = Duration::from_secs(30 * 60);

/// How a steering request executes for a given adapter and message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SteerPlan {
    /// Inject into the running turn via native steering (or fall back to interrupt-restart if negotiated).
    Active,
    /// Cancel the running turn and immediately start the steered prompt (e.g. attachments on text-only steering).
    InterruptRestart,
    /// Deliver before ordinary queued messages at the next prompt boundary.
    FollowUp,
    /// Steering is unavailable for this adapter; refuse with the adapter's explanation.
    Refuse(&'static str),
}

/// Decides how a steer executes purely from the adapter's declared capabilities (never by harness name).
pub(crate) fn decide_steer(adapter: &Adapter, has_attachments: bool) -> SteerPlan {
    match adapter.steering {
        SteeringMode::QueueOnly => SteerPlan::Refuse(
            adapter
                .steering_reason
                .unwrap_or("This harness does not support steering a running turn."),
        ),
        SteeringMode::FollowUp => SteerPlan::FollowUp,
        SteeringMode::Active => {
            if has_attachments && !adapter.steering_accepts_attachments {
                SteerPlan::InterruptRestart
            } else {
                SteerPlan::Active
            }
        }
    }
}

/// Concatenates the text blocks of a prompt so live `user_message_chunk` echoes can be suppressed.
fn prompt_text(blocks: &[Value]) -> String {
    blocks
        .iter()
        .filter_map(|b| (b["type"] == "text").then(|| b["text"].as_str()).flatten())
        .collect()
}

#[derive(Debug)]
pub enum Command {
    StopIfIdle(oneshot::Sender<bool>),
    Worker {
        message: QueuedMessage,
        /// Fired once `open()` has finished and the actor begins running this worker turn.
        started: oneshot::Sender<()>,
        reply: oneshot::Sender<Result<String, String>>,
    },
    Brief(oneshot::Sender<Option<String>>),
    Send(QueuedMessage, bool),
    Interrupt,
    /// Only decline a specific outstanding request; never grant a permission on the parent's behalf.
    RedirectChild {
        request_id: String,
        message: QueuedMessage,
        accepted: oneshot::Sender<bool>,
    },
    Approve {
        request_id: String,
        option_id: Option<String>,
    },
    Answer {
        request_id: String,
        answers: Option<Map<String, Value>>,
    },
    SetOption {
        category: String,
        value: String,
    },
    SetPermission(Permission),
    Compact,
    RemoveQueued(String),
    SendQueued(String),
    /// Deferred work that held the queue is done (`Host::release_queue` came first): send `message`, if any, ahead of
    /// everything waiting, then carry on with the queue.
    Release(Option<QueuedMessage>),
    /// Cut the conversation to `len` entries (a rewind); the agent's own history is reset with a fresh session.
    Truncate(usize),
    /// A question from one of m4code's own tools (`ask_user`, `ask_user_async`), not from ACP; `asker` says who reads
    /// the answer.
    Ask {
        shown: PendingRequest,
        asker: Asker,
    },
    /// An `ask_user` question whose tool stopped waiting: it stays open and its answer goes out as the user's message.
    Defer(String),
    /// The conversation as the actor holds it, which is newer than the store by up to one save.
    Snapshot(oneshot::Sender<Snapshot>),
    /// Rename the live session in its harness when supported (e.g. Claude Code's `renameSession`).
    Rename(String),
    /// Append a notice through the live actor so its in-memory entry list stays in sync with SQLite.
    Notice(String),
    /// Append a subagent notice linked to its child session id.
    SubagentNotice { text: String, thread_id: String },
    /// A subagent's report the parent should hear now: steered into the running turn where the harness can take it
    /// without an interrupt, with `notice` as the line the timeline shows; queued like any message otherwise.
    ReportLive { message: QueuedMessage, notice: Option<String> },
    /// Record a user message in the timeline ahead of its submission, so notices that precede the
    /// submission (the turn-0 scout) land below it. `id` matches the QueuedMessage that submits it later.
    RecordSent { id: String, text: String, origin: Option<EntryOrigin> },
    Stop(Option<String>),
}

/// Claude Code's own worktree tools, which move its process into another folder (`EnterWorktree`, `ExitWorktree`).
pub(crate) fn is_native_worktree_tool(title: &str) -> bool {
    let name = title.trim();
    ["EnterWorktree", "ExitWorktree"].iter().any(|tool| name == *tool || name.strip_prefix(tool).is_some_and(|rest| rest.starts_with(' ')))
}

/// What a running session holds of its conversation (`Command::Snapshot`).
#[derive(Debug)]
pub struct Snapshot {
    pub entries: Vec<Entry>,
    pub origins: Vec<Option<EntryOrigin>>,
    pub state: ThreadState,
}

/// How long `threads.get` waits for a busy actor before it reads the store instead. An actor still opening its agent,
/// or taking a checkpoint, answers late; the store is current for those, since nothing has streamed since its save.
const SNAPSHOT_WAIT: Duration = Duration::from_millis(250);

#[derive(Clone)]
pub struct Handle {
    tx: mpsc::UnboundedSender<Command>,
    /// Quits waiting for this actor to finish saving, fired when it lets go of its thread.
    waiters: Arc<Mutex<Vec<oneshot::Sender<()>>>>,
}

impl Handle {
    pub(super) async fn stop_if_idle(&self) -> bool {
        let (reply, result) = oneshot::channel();
        if self.send(Command::StopIfIdle(reply)) && !matches!(result.await, Ok(true)) {
            return false;
        }
        // The reply precedes the final save and unregistering the actor.
        self.tx.closed().await;
        true
    }

    pub fn send(&self, command: Command) -> bool {
        self.offer(command).is_ok()
    }

    /// Like `send`, giving the command back when the actor has already let go of its thread.
    pub(super) fn offer(&self, command: Command) -> Result<(), Box<Command>> {
        self.tx.send(command).map_err(|refused| Box::new(refused.0))
    }

    pub(super) fn is_closed(&self) -> bool {
        self.tx.is_closed()
    }

    /// The conversation as the actor holds it now, or `None` when the actor is gone or too busy to answer in time.
    pub async fn snapshot(&self) -> Option<Snapshot> {
        let (tx, rx) = oneshot::channel();
        if !self.send(Command::Snapshot(tx)) {
            return None;
        }
        tokio::time::timeout(SNAPSHOT_WAIT, rx).await.ok()?.ok()
    }

    /// Stop the actor and get a receiver that fires once it has saved its work and released its thread, so a quit can
    /// wait for the sessions it is closing (`Host::stop_all`).
    pub fn stop(&self) -> oneshot::Receiver<()> {
        self.stop_inner(None)
    }

    /// Like `stop`, recording `reason` on the thread if a turn was still active (e.g. `"Timed out"` for bounded workers).
    pub(super) fn stop_with_reason(&self, reason: impl Into<String>) -> oneshot::Receiver<()> {
        self.stop_inner(Some(reason.into()))
    }

    fn stop_inner(&self, reason: Option<String>) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        self.waiters.lock().unwrap().push(tx);
        if self.tx.send(Command::Stop(reason)).is_err() {
            // The actor is already gone, so nothing is left to fire this; answer at once rather than hang the quit.
            fire_waiters(&self.waiters);
        }
        rx
    }
}

/// Answer every quit waiting on a stopped actor: it has saved what it had.
fn fire_waiters(waiters: &Mutex<Vec<oneshot::Sender<()>>>) {
    for waiter in waiters.lock().unwrap().drain(..) {
        let _ = waiter.send(());
    }
}

/// Who reads the answer to a request.
#[derive(Debug)]
pub enum Asker {
    /// The agent, over ACP.
    Agent,
    /// One of m4code's own tools, waiting on the answer (`ask_user`). A dismissal or an interrupt drops the sender.
    Tool(oneshot::Sender<Map<String, Value>>),
    /// Nobody waits: the answer reaches the agent as the user's next message (`ask_user_async`, or an `ask_user` that
    /// stopped waiting). Such a question outlives the turn that asked it.
    Message,
}

/// A request the agent made and is waiting on.
struct Waiting {
    shown: PendingRequest,
    acp_id: Value,
    /// For a question: the field names in order, to build the reply's `content`.
    fields: Vec<ElicitationField>,
    asker: Asker,
}

struct Turn {
    run: i64,
    ordinal: u32,
    generation: u64,
    /// The first entry this turn added: its message, or the first thing the agent wrote unprompted.
    from: usize,
    /// A regular prompt may be invisible in the transcript, as after a worktree switch.
    prompted: bool,
    /// Only a new context reading can trigger token compaction. A native compaction consumes it.
    context_updated: bool,
    /// The prompt has answered but the agent is still working (`Hold`); the turn ends when the hold lets go.
    hold: Option<Hold>,
    /// A command that leaves the context alone (`/context`, `/status`) pauses the idle compaction timer instead of
    /// clearing it, and it resumes when the command ends.
    paused_idle: Option<tokio::time::Instant>,
}

/// A turn whose prompt answered while the agent still had work going, kept open until that work settles so the session
/// is not shown, or announced, as finished while the agent goes on. Two cases make one: agy ends its prompt when it
/// moves a slow command to the background and resumes on its own once the command is done, and agy and Claude Code
/// start turns of their own after one ends (a background task's report), with no prompt asking (`works_unprompted`).
struct Hold {
    /// The prompt's answer, applied when the hold lets go.
    result: Value,
    /// Tools from this entry on must have settled before the hold lets go.
    from: usize,
    /// When the agent last sent anything.
    heard: tokio::time::Instant,
    /// Whether the last thing the agent sent closes a step: a usage report from agy, and the usage report with the
    /// turn's cost that claude-agent-acp sends after each result, its own turns included.
    closed: bool,
    until: tokio::time::Instant,
}

impl Hold {
    fn new(result: Value, from: usize) -> Self {
        let now = tokio::time::Instant::now();
        Self {
            result,
            from,
            heard: now,
            closed: false,
            until: now + HOLD_LIMIT,
        }
    }

    /// The step is over: closed and quiet since, or silent for long enough with nothing running.
    fn settled(&self, tool_running: bool, now: tokio::time::Instant) -> bool {
        !tool_running
            && ((self.closed && now >= self.heard + RESUMED_QUIET)
                || now >= self.heard + SILENCE_LIMIT)
    }

    /// When `settled` can next turn true, if nothing more arrives.
    fn due(&self, tool_running: bool) -> tokio::time::Instant {
        let due = if tool_running {
            self.until
        } else if self.closed {
            self.heard + RESUMED_QUIET
        } else {
            self.heard + SILENCE_LIMIT
        };
        due.min(self.until)
    }
}

/// A provider-native subagent projected into a real child thread (`native = true`) so it renders identically to a
/// cross-harness child session in the sidebar and split pane.
struct NativeSubagent {
    thread_id: String,
    thread: Thread,
    status: ThreadStatus,
    dirty: Option<usize>,
    pub_dirty: BTreeSet<usize>,
    published_len: usize,
    background: bool,
    /// External conversation/task id for async native subagents (e.g. Antigravity's `invoke_subagent`),
    /// so later messages or kill calls can settle this child thread when it actually finishes.
    external_id: Option<String>,
}

struct Compaction {
    at: usize,
    automatic: bool,
    /// Why m4code started an automatic one (`compact_automatically`).
    reason: Option<String>,
    /// Started by the agent mid-turn rather than by a compact command, so it ends on the agent's own signal and the
    /// turn's reply is not swallowed as a summary.
    native: bool,
    reply: String,
    /// Why the agent said its compaction failed, when the turn around it still ends normally.
    failure: Option<String>,
    /// The tool call an agent shows its compaction as (Codex), whose update ends it.
    call: Option<String>,
}

#[derive(Clone, Debug)]
struct PendingAdvisorNudge {
    prompt: String,
    notice: String,
}

struct PreparedPrompt {
    blocks: Vec<Value>,
    advisor_nudge: Option<PendingAdvisorNudge>,
    pace_nudge: Option<crate::harness::limits::PaceNudge>,
}

struct Actor {
    host: Arc<Host>,
    id: String,
    harness: Harness,
    cwd: PathBuf,
    thread: Thread,
    connection: Option<Arc<Connection>>,
    session_id: Option<String>,
    capabilities: Value,
    waiting: Vec<Waiting>,
    /// How the user messages that did not come from the composer arrived, by entry index (`EntryOrigin`).
    origins: BTreeMap<usize, EntryOrigin>,
    queue: VecDeque<QueuedMessage>,
    /// User entries recorded ahead of their submission (the turn-0 scout), by message id and entry index.
    /// send_next starts such a turn at the recorded index instead of appending a duplicate, and nothing
    /// overtakes it while it is pending. A rewind tail-cut invalidates the record by removing the entry.
    prerecorded: HashMap<String, usize>,
    turn: Option<Turn>,
    turn_started_at: Option<i64>,
    compaction: Option<Compaction>,
    worker: Option<oneshot::Sender<Result<String, String>>>,
    brief: Option<(oneshot::Sender<Option<String>>, String)>,
    cache_deadline: Option<i64>,
    idle_due: Option<tokio::time::Instant>,
    reported_minutes: Option<i64>,
    /// Entries changed since the last save.
    dirty: Option<usize>,
    /// Entries below `published_len` changed since the last publish. Rows past it go out as appends.
    pub_dirty: BTreeSet<usize>,
    /// How many entries subscribers have been told about.
    published_len: usize,
    /// When the gathered entry changes go out (`PUBLISH_INTERVAL` after the first one).
    publish_due: Option<tokio::time::Instant>,
    /// The conversation changed since the row's `last_activity` was written.
    active: bool,
    /// The thread's checkpoints, kept with the turns that add them and reread after a rewind, so the state compare
    /// after every event costs no query.
    checkpoints: Vec<Checkpoint>,
    /// When each turn ran (`TurnSpan`), reread whenever a run starts or ends.
    spans: Vec<crate::protocol::TurnSpan>,
    config_errors: Vec<String>,
    last_state: Option<ThreadState>,
    events_tx: futures::channel::mpsc::UnboundedSender<AcpEvent>,
    events: futures::channel::mpsc::UnboundedReceiver<AcpEvent>,
    /// Prompt results, tagged with the turn that asked for them: a rewind drops its turn, and the prompt it cancelled
    /// answers later.
    turns_tx: mpsc::UnboundedSender<(u64, Result<Value, String>)>,
    turns: mpsc::UnboundedReceiver<(u64, Result<Value, String>)>,
    /// Bumped for every turn, so a result can be matched against the turn that is current now.
    generation: u64,
    /// A prompt answered on dead pipes: the exit event that follows, once the agent's stderr has been read, ends this
    /// actor, and nothing can be sent until it has.
    gone: bool,
    /// The connection is gone for good: the actor ends, and the next send starts a fresh one.
    finished: bool,
    /// Seed the next prompt with the transcript, because the agent's own memory of it was lost (a rewind or a handoff).
    seed_history: bool,
    /// The adapter started since the last turn: the next turn records it as its first tool call.
    started_adapter: bool,
    /// Included before deferred MCP tools are visible, including after a context reset.
    prompt_guidance: Option<String>,
    guidance_pending: bool,
    /// The permission the user last picked. An agent's mode alone can't say Full Access where the mode it maps to
    /// is the adapter's ordinary prompting one (Antigravity's `default`), so prompts are approved only on this.
    chosen_permission: Option<Permission>,
    /// The usage windows this session has watched, so the model is nudged once per window as it nears the limit.
    runway: crate::harness::limits::RunwayTracker,
    /// Tracks usage pacing so m4code can warn the model early when spending runs ahead of the window clock.
    pace_tracker: crate::harness::limits::PaceTracker,
    /// Native subagents projected as real child threads, keyed by their parent tool call id.
    native_subagents: HashMap<String, NativeSubagent>,
    pending_stops: HashMap<String, Value>,
    /// How this agent session executes active mid-turn steering, negotiated at `initialize`.
    live_steering: LiveSteering,
    /// True when the running turn was cancelled by a steer so `turn_ended` immediately dispatches the steered prompt.
    steer_restarting: bool,
    /// Watches live tool calls for failure streaks or loops so m4code can nudge `ask_advisor`.
    advisor_monitor: super::intelligence::asymmetric::AdvisorMonitor,
    /// Deferred hidden `[m4code notice]` advisor nudge for adapters without live non-interrupting steering.
    pending_advisor_nudge: Option<PendingAdvisorNudge>,
}

/// `ahead` starts the agent before there is anything to send it (`Host::warm`): the session goes on reading as closed
/// until a message comes in or the agent is up, and an agent that cannot start is left for the send to report.
pub fn spawn(host: Arc<Host>, id: String, ahead: bool) -> Handle {
    let (tx, rx) = mpsc::unbounded_channel();
    let waiters: Arc<Mutex<Vec<oneshot::Sender<()>>>> = Default::default();
    let handle = Handle {
        tx,
        waiters: waiters.clone(),
    };
    tokio::spawn(run(host, id, rx, waiters, ahead));
    handle
}

async fn run(
    host: Arc<Host>,
    id: String,
    mut commands: mpsc::UnboundedReceiver<Command>,
    waiters: Arc<Mutex<Vec<oneshot::Sender<()>>>>,
    mut ahead: bool,
) {
    let Some(summary) = host.db.thread(&id) else {
        // A bogus or deleted thread id leaves nothing to own, and a handle kept in the map would swallow every later
        // send instead of letting a fresh actor start.
        host.forget_session(&id);
        return;
    };
    super::workers::sync_skills(host.clone(), Some(summary.harness));
    let (events_tx, events) = futures::channel::mpsc::unbounded();
    let (turns_tx, turns) = mpsc::unbounded_channel();
    let mut thread = Thread::default();
    thread.entries = host.db.entries(&id);
    thread.settle_notices();
    let published_len = thread.entries.len();
    let mut actor = Actor {
        host: host.clone(),
        id: id.clone(),
        harness: summary.harness,
        cwd: PathBuf::from(&summary.cwd),
        thread,
        connection: None,
        session_id: host.db.session_id(&id),
        capabilities: Value::Null,
        waiting: vec![],
        origins: host
            .db
            .entry_origins(&id)
            .into_iter()
            .enumerate()
            .filter_map(|(at, origin)| Some((at, origin?)))
            .collect(),
        queue: host.db.queued(&id).into(),
        prerecorded: HashMap::new(),
        turn: None,
        turn_started_at: None,
        compaction: None,
        worker: None,
        brief: None,
        cache_deadline: None,
        idle_due: None,
        reported_minutes: None,
        dirty: None,
        pub_dirty: BTreeSet::new(),
        published_len,
        publish_due: None,
        active: false,
        checkpoints: host.db.checkpoints(&id),
        spans: host.db.turn_spans(&id),
        config_errors: vec![],
        last_state: None,
        events_tx,
        events,
        turns_tx,
        turns,
        generation: 0,
        gone: false,
        finished: false,
        seed_history: false,
        started_adapter: false,
        prompt_guidance: None,
        guidance_pending: true,
        chosen_permission: None,
        runway: Default::default(),
        pace_tracker: Default::default(),
        native_subagents: HashMap::new(),
        pending_stops: HashMap::new(),
        live_steering: LiveSteering::FollowUp,
        steer_restarting: false,
        advisor_monitor: Default::default(),
        pending_advisor_nudge: None,
    };
    let seeded = host.db.thread_meta(&id)["seedHistory"].as_bool() == Some(true);
    actor.seed_history = seeded;
    actor.settle_running_tools(true);
    let mut failed = false;
    let mut stopping = false;
    let mut stop_reason = None;
    // Commands that come in while the session opens wait for it, except a stop: starting an agent can take many
    // seconds, and a session being deleted, moved or closed must not finish that and then send its first message.
    let mut early = Vec::new();
    if !ahead {
        actor.set_status(ThreadStatus::Starting, None);
    }
    let opened = {
        let opening = actor.open(&summary);
        tokio::pin!(opening);
        loop {
            tokio::select! {
                biased;
                command = commands.recv() => match command {
                    Some(Command::Stop(reason)) => {
                        stop_reason = reason;
                        break None;
                    }
                    Some(command) => {
                        // Someone is waiting for the agent now, so its start shows, and so does its failure.
                        if std::mem::take(&mut ahead) {
                            host.db.set_status(&id, ThreadStatus::Starting, None, false);
                            host.publish_row(&id);
                        }
                        early.push(command);
                    }
                    None => break None,
                },
                opened = &mut opening => break Some(opened),
            }
        }
    };
    match opened {
        None => {
            stopping = true;
            for command in early {
                actor.keep_command(command);
            }
        }
        Some(Ok(())) => {
            actor.set_status(ThreadStatus::Idle, None);
            // What waited when the user pressed Stop stays put until they send again.
            let mut sends = !queue_stopped(&host, &id);
            // A "send now" among the early commands names what goes first, so it moves to the front before the queue's
            // head is sent; the rest follow in order once it is.
            early.retain(|command| {
                if let Command::SendQueued(chosen) = command
                    && let Some(at) = actor.queue.iter().position(|m| &m.id == chosen)
                {
                    let message = actor.queue.remove(at).unwrap();
                    host.db.promote_queued(&id, &message.id);
                    actor.queue.push_front(message);
                    sends = true;
                    return false;
                }
                // Taken back while the agent was starting: gone before the queue's head is sent.
                if let Command::RemoveQueued(removed) = command
                    && let Some(at) = actor.queue.iter().position(|m| &m.id == removed)
                {
                    actor.queue.remove(at);
                    actor.prerecorded.remove(removed);
                    host.db.set_queued(removed, "cancelled", None);
                    return false;
                }
                true
            });
            if sends {
                actor.send_next().await;
            }
            for command in early {
                actor.on_command(command).await;
            }
        }
        Some(Err(why)) => {
            for command in early {
                actor.keep_command(command);
            }
            if ahead {
                tracing::info!(thread = %id, %why, "could not start the agent ahead of a message");
            } else {
                actor.fail(why);
            }
            failed = true;
            // A failed session reads no commands, so no `Release` would ever lift a hold on its queue.
            host.clear_queue_holds(&id);
        }
    }
    actor.publish_state();
    let mut flush = tokio::time::interval(Duration::from_millis(250));
    flush.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The usage foot is polled by the host's jobs; this reads what that stored, a minute apart, as the old app did.
    let mut limits = tokio::time::interval(LIMITS_TICK);
    limits.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    if !failed && !stopping {
        loop {
            let due = actor.publish_due;
            let hold_due = actor.hold_due();
            let idle_due = actor.idle_due;
            tokio::select! {
                command = commands.recv() => {
                    let Some(command) = command else { break };
                    if let Command::Stop(reason) = command {
                        stopping = true;
                        stop_reason = reason;
                        break;
                    }
                    if let Command::StopIfIdle(reply) = command {
                        // A recorded message still waiting for its submission (the turn-0 scout) keeps the
                        // actor busy: stopping now would lose the record and duplicate the entry on return.
                        let idle = actor.turn.is_none() && actor.queue.is_empty() && actor.waiting.is_empty()
                            && !actor.has_pending_prerecorded();
                        if reply.send(idle).is_ok() && idle {
                            stopping = true;
                            break;
                        }
                        continue;
                    }
                    actor.on_command(command).await;
                }
                event = actor.events.next() => {
                    let Some(event) = event else { break };
                    actor.on_event(event).await;
                }
                turn = actor.turns.recv() => {
                    let Some((generation, result)) = turn else { break };
                    actor.turn_ended(generation, result).await;
                }
                _ = limits.tick() => actor.nudge_usage().await,
                _ = flush.tick() => actor.save(),
                _ = tokio::time::sleep_until(idle_due.unwrap_or_else(tokio::time::Instant::now)), if idle_due.is_some() => {
                    // Let queued commands run first without consuming the one-shot timer.
                    if commands.is_empty() {
                        actor.idle_due = None;
                        actor.check_idle(now_ms()).await;
                    }
                }
                _ = tokio::time::sleep_until(due.unwrap_or_else(tokio::time::Instant::now)), if due.is_some() => actor.flush_publish(),
                _ = tokio::time::sleep_until(hold_due.unwrap_or_else(tokio::time::Instant::now)), if hold_due.is_some() => actor.check_hold().await,
            }
            // The connection died for good: stop here, so the next send starts a fresh actor that resumes the thread
            // instead of queueing into this one forever.
            if actor.finished {
                break;
            }
            actor.publish_state();
        }
    }
    actor.shutdown(stop_reason);
    actor.drain_commands(&mut commands);
    // A message handed over as the actor stopped, or while its agent failed to start, waits in the store's queue: show
    // it there, beside any failure, where it can be edited or removed.
    actor.queue = host.db.queued(&id).into();
    actor.publish_state();
    // Whatever is sent up to here is kept, and whatever is sent after finds the actor gone and starts another: the
    // channel closes and the thread is let go of under one lock (`Host::tell`).
    let handed = host.retire_session(&id, || {
        commands.close();
        actor.drain_commands(&mut commands)
    });
    if handed && (failed || stopping) {
        host.publish_attached_state(&id);
    }
    fire_waiters(&waiters);
    // A message handed over as the agent died, or as this actor stopped, is in the store's queue: start the actor that
    // will send it. Not after a stop (the user asked for quiet) and not for a session that cannot start at all, unless
    // nobody has been told so yet.
    if (!failed || ahead) && !stopping && !queue_stopped(&host, &id) && !host.db.queued(&id).is_empty() && host.db.thread(&id).is_some() {
        host.session(&id);
    }
}

/// Whether the user stopped this session with messages still waiting: they stay in the queue, across a restart too,
/// until the user sends something.
pub(super) fn queue_stopped(host: &Host, id: &str) -> bool {
    host.db.thread_meta(id)[QUEUE_STOPPED] == true
}

fn set_queue_stopped(host: &Host, id: &str, stopped: bool) {
    host.db.update_thread_meta(id, |meta| {
        if stopped {
            meta[QUEUE_STOPPED] = json!(true);
        } else if let Some(fields) = meta.as_object_mut() {
            fields.remove(QUEUE_STOPPED);
        }
    });
}

const QUEUE_STOPPED: &str = "queueStopped";

/// Whether a session that could not apply its requested options fails its start: bounded workers and delegated
/// children answer to someone, so the refusal reaches them (the parent, as the child's failure reason), while a
/// main session keeps running and shows it in its own state. Native children are managed by their harness and
/// never apply options here.
fn fails_start_on_config_errors(mcp_profile: crate::mcp::McpProfile, summary: &crate::protocol::ThreadSummary) -> bool {
    mcp_profile != crate::mcp::McpProfile::Main || (summary.is_subagent() && !summary.native)
}
impl Actor {
    // ---- startup ------------------------------------------------------------------------------------------------

    async fn open(&mut self, summary: &crate::protocol::ThreadSummary) -> Result<(), String> {
        let settings = self.host.settings();
        let adapter = self.harness.adapter();
        let mut plan = crate::harness::SessionPlan {
            off: crate::mcp::tools_off(&settings.m4code_tools_off, adapter.mcp_off),
            ..Default::default()
        };
        // The setting is only an override: with nothing set, the harness's own discovery finds its CLI, which is how
        // a machine with `claude` in `~/.local/bin` starts a session without configuring anything.
        let discovered = (adapter.discover)(settings.executable_path(self.harness));
        let child_edits = summary.is_subagent().then(|| {
            summary.permission != Some(Permission::ReadOnly)
                && settings.subagent_access(self.harness).edits
        });
        let input = crate::harness::SessionInput {
            record: &self.id,
            cwd: &self.cwd,
            session_id: self.session_id.as_deref(),
            name: Some(summary.title.clone()),
            child_edits,
            settings: &settings,
            executable_override: discovered.as_deref(),
            chrome: settings.chrome_default,
        };
        // Tests and the dev runner point every harness at one fake agent, which needs none of the harness's setup.
        let override_server = std::env::var("M4CODE_ACP_SERVER")
            .ok()
            .filter(|s| !s.is_empty());
        if override_server.is_none() {
            (adapter.prepare)(&input, &mut plan)?;
        }
        // Contextual MCP pruning: hide tools that cannot do anything in this session to keep prompt overhead lean.
        if self.host.db.peers().is_empty() && self.host.discovered_peers().is_empty() {
            for name in ["list_devices", "set_session_device"] {
                if !plan.off.contains(&name) {
                    plan.off.push(name);
                }
            }
        }
        if !super::workers::architecture::has_map(&self.host, std::path::Path::new(&self.cwd))
            && !plan.off.contains(&"architecture")
        {
            plan.off.push("architecture");
        }
        if !super::lsp::pool::has_available_server(std::path::Path::new(&self.cwd))
            && !plan.off.contains(&"lsp")
        {
            plan.off.push("lsp");
        }
        let effective_permission = summary.permission.or(settings.new_session.permission_mode).unwrap_or(Permission::Auto);
        if effective_permission == Permission::ReadOnly && !plan.off.contains(&"check") {
            plan.off.push("check");
        }
        let thread_meta = self.host.db.thread_meta(&self.id);
        let mcp_profile = thread_meta["mcpProfile"]
            .as_str()
            .map(crate::mcp::McpProfile::parse)
            .unwrap_or(crate::mcp::McpProfile::Main);
        // Without its targets the MCP server leaves `spawn_subagent` out, whatever the harness.
        let targets = if mcp_profile == crate::mcp::McpProfile::Main {
            super::subagents::targets(&settings, self.harness)
        } else {
            Vec::new()
        };
        let tools =
            crate::mcp::session::SessionTools::new(&self.id, &self.cwd, None, &plan.off, &targets);
        let mut instructions = None;
        if override_server.is_none()
            && let Ok(mut tools) = tools
        {
            tools.set_profile(mcp_profile);
            tools.load_workspace();
            (adapter.configure_mcp)(&tools, &mut plan)?;
            instructions = Some(tools.instructions());
        }
        self.guidance_pending = true;
        self.prompt_guidance = override_server.is_none().then(|| {
            let off = if instructions.is_some() { plan.off.as_slice() } else { &["sessions"] };
            crate::mcp::prompt_guidance_for(off, !targets.is_empty(), mcp_profile)
        });
        let mut options: Vec<(String, String)> = vec![];
        if let Some(model) = summary.model.clone().filter(|m| !m.is_empty()) {
            options.push(("model".into(), model));
        }
        if let Some(effort) = summary.effort.clone() {
            options.push(("thought_level".into(), effort));
        }
        options.extend(plan.options.iter().map(|(k, v)| (k.to_string(), v.clone())));
        let permission = plan.permission.or(summary.permission);
        let model = options
            .iter()
            .find(|(k, _)| k == "model")
            .map(|(_, v)| v.as_str());
        let mut args = plan.args.clone();
        args.extend((adapter.launch_args)(model));
        let (program, mut server_args) = match override_server {
            Some(server) => {
                let mut parts = server.split_whitespace().map(String::from);
                (
                    PathBuf::from(parts.next().unwrap_or_default()),
                    parts.collect(),
                )
            }
            None => (adapter.server)()?,
        };
        server_args.extend(args);
        let launch = Launch {
            program,
            args: server_args,
            cwd: self.cwd.clone(),
            env: plan.env.clone(),
        };
        let connection = Arc::new(Connection::start(&launch, self.events_tx.clone())?);
        self.connection = Some(connection.clone());
        let initialized = deadline(
            "starting the agent",
            connection.request("initialize", acp::initialize_params_with(&(adapter.protocol.client_meta)())),
        )
        .await
        .map_err(|e| format!("{} didn't start: {e}", self.harness.name()))?;
        self.capabilities = initialized["agentCapabilities"].clone();
        self.live_steering = (adapter.protocol.live_steering)(&initialized);
        let mut params =
            json!({"cwd": self.cwd, "mcpServers": plan.mcp_servers, "_meta": plan.meta});
        // The same params open a new, loaded or resumed session, so the agent gets the instructions every time.
        if let Some(extra) = instructions
            .as_deref()
            .and_then(|text| (adapter.protocol.session_meta)(&initialized, text))
        {
            merge_meta(&mut params["_meta"], extra);
        }
        acp::set_initial_mode(
            &mut params,
            &self.capabilities,
            permission.and_then(|p| p.native(self.harness)),
        );
        let result = match self.session_id.clone() {
            Some(id) => {
                params["sessionId"] = json!(id);
                let method = match acp::reopen_method(&self.capabilities, adapter.reopen) {
                    Ok(Reopen::Load) => "session/load",
                    Ok(Reopen::Resume) => "session/resume",
                    Err(why) => {
                        return Err(format!(
                            "{} cannot reopen this session: {why}.",
                            self.harness.name()
                        ));
                    }
                };
                // A load replays history the store already holds; drop the replay.
                let before = self.thread.entries.clone();
                let result = deadline(
                    "opening the session",
                    connection.request(method, params.clone()),
                )
                .await;
                match result {
                    Ok(result) => {
                        self.drain_replay(before).await;
                        result
                    }
                    Err(why) => {
                        // The harness lost the session (deleted, expired); start a fresh one and seed it with the transcript.
                        tracing::warn!(thread = %self.id, "reopen failed, starting fresh: {why}");
                        self.drain_replay(before).await;
                        params.as_object_mut().unwrap().remove("sessionId");
                        self.seed_history = !self.thread.entries.is_empty();
                        let result = deadline(
                            "starting a session",
                            connection.request("session/new", params),
                        )
                        .await
                        .map_err(|e| {
                            format!("{} couldn't start a session: {e}", self.harness.name())
                        })?;
                        self.adopt_session(&result)?;
                        result
                    }
                }
            }
            None => {
                let result = deadline(
                    "starting a session",
                    connection.request("session/new", params),
                )
                .await
                .map_err(|e| format!("{} couldn't start a session: {e}", self.harness.name()))?;
                self.adopt_session(&result)?;
                result
            }
        };
        self.drain_startup_updates().await;
        self.thread.apply_session(&result);
        self.record_catalog();
        if !self.thread.commands.is_empty() {
            self.record_commands();
        }
        options.sort_by_key(|(category, _)| category != "model");
        for (category, value) in options {
            self.apply_option(&category, &value).await;
        }
        if let Some(permission) = permission {
            self.apply_permission(permission).await;
        }
        // A delegated child that could not apply what it was spawned with fails its start, so its parent hears
        // the reason instead of the child running silently on the harness's defaults. A main session keeps
        // running and shows the refusal in its own state.
        if fails_start_on_config_errors(mcp_profile, summary) && !self.config_errors.is_empty() {
            return Err(self.config_errors.join(" "));
        }
        if mcp_profile != crate::mcp::McpProfile::Main && self.permission() != summary.permission {
            return Err("The worker could not apply the requested permissions.".into());
        }
        self.sync_summary_options();
        self.started_adapter = true;
        Ok(())
    }

    fn adopt_session(&mut self, result: &Value) -> Result<(), String> {
        let id = result["sessionId"]
            .as_str()
            .ok_or("the agent named no session")?
            .to_string();
        self.host.db.set_session_id(&self.id, Some(&id));
        self.session_id = Some(id);
        Ok(())
    }

    /// Swallow the history a `session/load` replays: the store's copy is the canonical one.
    async fn drain_replay(&mut self, before: Vec<Entry>) {
        // Updates are queued before the load's reply, so whatever is already in the channel is the replay. Keep what
        // is not conversation (commands, modes, usage); drop the replayed messages.
        let mut deferred = vec![];
        while let Ok(event) = self.events.try_recv() {
            match event {
                AcpEvent::Update { session_id, .. } if session_id.as_deref() != self.session_id.as_deref() => {}
                AcpEvent::Update { update, .. } if is_conversation_update(&update) => {}
                AcpEvent::Update { update, .. } => {
                    self.thread.apply(&update);
                }
                other => deferred.push(other),
            }
        }
        self.thread.entries = before;
        for event in deferred {
            Box::pin(self.on_event(event)).await;
        }
    }

    /// Drain non-conversation updates queued during `session/new` (such as an initial `current_mode_update` with the
    /// adapter's default mode) before applying the thread's saved options and permission, so they cannot briefly
    /// overwrite the thread's permission mode once the main loop starts.
    async fn drain_startup_updates(&mut self) {
        let mut deferred = vec![];
        while let Ok(event) = self.events.try_recv() {
            match event {
                AcpEvent::Update { session_id, .. } if session_id.as_deref() != self.session_id.as_deref() => {}
                AcpEvent::Update { update, .. } if !is_conversation_update(&update) => {
                    self.thread.apply(&update);
                }
                other => deferred.push(other),
            }
        }
        for event in deferred {
            Box::pin(self.on_event(event)).await;
        }
    }

    /// What `session/new` answered about the harness's models and permission modes is the freshest catalog there is:
    /// keep it in the settings, where the harness page and the model picker read it.
    fn record_catalog(&self) {
        let saved = self.host.edit_settings(|settings| {
            if let Some(option) = self.thread.option("model") {
                let models: Vec<crate::harness::subagents::AgentModel> = option
                    .choices
                    .iter()
                    // Claude Code's `default` ("Default (recommended)") names no model, so it is no choice in the catalog.
                    .filter(|(id, _)| !id.is_empty() && id != "default")
                    .map(|(id, name)| crate::harness::subagents::AgentModel {
                        id: id.clone(),
                        name: name.clone(),
                        efforts: settings.harness_models(self.harness).iter().find(|model| &model.id == id).and_then(|model| model.efforts.clone()),
                    })
                    .collect();
                settings.set_harness_models(self.harness, models);
            }
            settings.set_harness_modes(self.harness, self.thread.modes.clone());
        });
        if let Err(why) = saved {
            eprintln!(
                "the models {} reported were not saved: {why}",
                self.harness.name()
            );
        }
    }

    /// The commands a session advertised, kept for the harness so a box with no session yet can offer them too.
    fn record_commands(&self) {
        let saved = self.host.edit_settings(|settings| {
            settings.set_harness_commands(self.harness, self.thread.commands.clone());
        });
        if let Err(why) = saved {
            eprintln!(
                "the commands {} reported were not saved: {why}",
                self.harness.name()
            );
        }
    }

    async fn apply_option(&mut self, category: &str, value: &str) {
        let Some(option) = self.thread.option(category).cloned() else {
            if category == "model" && !value.is_empty() {
                // Older adapters take the model through `session/set_model`.
                if let (Some(c), Some(sid)) = (&self.connection, &self.session_id)
                    && c.request(
                        "session/set_model",
                        json!({"sessionId": sid, "modelId": value}),
                    )
                    .await
                    .is_err()
                {
                    self.config_errors.push(format!(
                        "{} kept its own model instead of {value}.",
                        self.harness.name()
                    ));
                }
            }
            if category == "mode" && !value.is_empty() {
                // Agents that report only ACP modes switch through `session/set_mode`.
                if let (Some(c), Some(sid)) = (&self.connection, &self.session_id)
                    && c.request(
                        "session/set_mode",
                        json!({"sessionId": sid, "modeId": value}),
                    )
                    .await
                    .is_ok()
                {
                    self.thread.mode = Some(value.to_string());
                    self.publish_state();
                }
            }
            return;
        };
        if option.current == value {
            return;
        }
        let (Some(connection), Some(sid)) = (self.connection.clone(), self.session_id.clone())
        else {
            return;
        };
        let reply = deadline(
            "applying session options",
            connection.request(
                "session/set_config_option",
                json!({"sessionId": sid, "configId": option.id, "value": value}),
            ),
        )
        .await;
        match reply {
            Ok(result) => {
                self.thread.apply_session(&result);
                if result.get("configOptions").is_none()
                    && let Some(o) = self.thread.config.iter_mut().find(|o| o.id == option.id)
                {
                    o.current = value.to_string();
                }
                self.config_errors.retain(|e| !e.starts_with(&option.name));
            }
            Err(why) => self.config_errors.push(format!(
                "{} could not be set to {value}: {why}",
                option.name
            )),
        }
    }

    async fn apply_permission(&mut self, permission: Permission) {
        self.chosen_permission = Some(permission);
        let mode = match permission.available(self.harness, &self.thread.modes) {
            Ok(mode) => mode,
            Err(why) => {
                self.config_errors.push(format!("{} is unavailable: {why}", permission.label()));
                return;
            }
        };
        if self.thread.mode.as_deref() == Some(mode) {
            return;
        }
        let (Some(connection), Some(sid)) = (self.connection.clone(), self.session_id.clone())
        else {
            return;
        };
        let config = self.thread.option("mode").map(|o| o.id.clone());
        let request = match config {
            Some(id) => connection.request(
                "session/set_config_option",
                json!({"sessionId": sid, "configId": id, "value": mode}),
            ),
            None => connection.request(
                "session/set_mode",
                json!({"sessionId": sid, "modeId": mode}),
            ),
        };
        match deadline("applying permissions", request).await {
            Ok(result) => {
                self.thread.apply_session(&result);
                self.thread.mode = Some(mode.to_string());
            }
            Err(why) => self
                .config_errors
                .push(format!("Permissions stayed as they were: {why}")),
        }
    }

    fn read_only_worker(&self) -> bool {
        self.worker.is_some() && self.chosen_permission == Some(Permission::ReadOnly)
    }

    /// The permission the agent's live mode stands for. Where two permissions share a mode and the host tells them
    /// apart (Full Access it approves for), the user's pick decides; a host-approved one is never read from the mode
    /// alone, so the row keeps what the user chose rather than taking Full Access from it.
    fn permission(&self) -> Option<Permission> {
        let mode = self.thread.mode.as_deref()?;
        if let Some(chosen) = self.chosen_permission
            && chosen.native(self.harness) == Some(mode)
        {
            return Some(chosen);
        }
        Permission::of(self.harness, mode).filter(|p| !p.host_approved(self.harness))
    }

    /// Mirror the live model, effort and permission onto the thread's row.
    fn sync_summary_options(&mut self) {
        let model = self
            .thread
            .option("model")
            .map(|option| option.current.clone());
        let effort = self
            .thread
            .option("thought_level")
            .map(|option| option.current.clone());
        let permission = self.permission();
        self.host
            .db
            .set_options(&self.id, model.as_deref(), effort.as_deref(), permission);
        self.host.publish_row(&self.id);
    }

    // ---- commands -----------------------------------------------------------------------------------------------

    async fn on_command(&mut self, command: Command) {
        match command {
            Command::Brief(reply) => {
                if reply.is_closed() || self.turn.is_some() || self.gone || !self.queue.is_empty()
                    || !self.waiting.is_empty() || self.connection.is_none() || self.session_id.is_none()
                    || self.seed_history || self.has_pending_prerecorded()
                    || self.cache_deadline.is_some_and(|end| end <= now_ms())
                {
                    let _ = reply.send(None);
                    return;
                }
                self.brief = Some((reply, String::new()));
                self.queue.push_front(QueuedMessage {
                    id: uuid::Uuid::now_v7().to_string(),
                    text: super::fresh::LIVE_BRIEF.into(),
                    attachments: vec![], created_at: now_ms(), origin: None,
                });
                self.send_next().await;
            }
            Command::Worker { message, started, reply } => {
                if !reply.is_closed() {
                    let _ = started.send(());
                    self.worker = Some(reply);
                    self.submit(message, false, false).await;
                }
            }
            Command::Send(message, steer) => {
                if matches!(message.origin, Some(EntryOrigin::GithubCleanup)) {
                    // Cleanup is conditional on the current GitHub check. Never persist it in the user queue.
                    if !self.gone && self.connection.is_some() && self.session_id.is_some()
                        && self.turn.is_none() && self.queue.is_empty() && self.waiting.is_empty()
                        && !self.has_pending_prerecorded()
                        && self.host.settings().auto_archive_github
                    {
                        if self.host.thread_is_viewed(&self.id) {
                            self.host.defer_github_automation(&self.id);
                        } else if self.host.db.advance_cleanup(&self.id, Some("pending"), "running") {
                            self.queue.push_back(message);
                            self.send_next().await;
                        }
                    }
                    return;
                }
                // A message recorded ahead of its submission (the turn-0 scout) goes to the front, so
                // nothing queued while it was pending overtakes it. It is persisted here because
                // submit's promoted path skips the store, which only already holds SendQueued items.
                let recorded = self.prerecorded_at(&message.id).is_some();
                if recorded {
                    self.host.db.enqueue(&self.id, &message);
                }
                self.submit(message, steer, recorded).await;
            }
            Command::Interrupt => {
                self.steer_restarting = false;
                self.interrupt();
                // A held turn has no prompt left for the cancel to answer, so it ends here, as stopped.
                if self.holding()
                    && let Some(hold) = self.turn.as_mut().and_then(|turn| turn.hold.as_mut())
                {
                    hold.result = json!({"stopReason": "cancelled"});
                    self.let_go().await;
                }
            }
            Command::RedirectChild { request_id, message, accepted } => {
                if accepted.is_closed() || self.turn.is_none() {
                    let _ = accepted.send(false);
                    return;
                }
                let Some(request) = self.waiting.iter().find(|w| w.shown.id() == request_id) else {
                    let _ = accepted.send(false);
                    return;
                };
                // Only ever decline. A one-time rejection when the agent offers one, so the turn carries on with the
                // guidance; otherwise "cancelled". Never an allow option, and never reject_always, which would change
                // the user's saved choice.
                let decline = match &request.shown {
                    PendingRequest::Permission { options, .. } => Command::Approve {
                        option_id: options.iter().find(|o| o.kind == "reject_once").map(|o| o.id.clone()),
                        request_id,
                    },
                    PendingRequest::Question { .. } => Command::Answer { request_id, answers: None },
                };
                Box::pin(self.on_command(decline)).await;
                // Steering can wait on an adapter. The caller only needs to know
                // whether this actor accepted the redirect before a user answered.
                let _ = accepted.send(true);
                Box::pin(self.on_command(Command::Send(message, true))).await;
            }
            Command::Approve {
                request_id,
                option_id,
            } => {
                if let Some(at) = self.waiting.iter().position(|w| w.shown.id() == request_id) {
                    let waiting = self.waiting.remove(at);
                    if let Some(c) = &self.connection {
                        c.respond(
                            waiting.acp_id,
                            acp::permission_outcome(option_id.as_deref()),
                        );
                    }
                    self.after_answer().await;
                }
            }
            Command::Answer {
                request_id,
                answers,
            } => {
                if let Some(at) = self.waiting.iter().position(|w| w.shown.id() == request_id) {
                    let waiting = self.waiting.remove(at);
                    match waiting.asker {
                        Asker::Agent => {}
                        Asker::Tool(reply) => {
                            if let Some(answers) = answers {
                                let _ = reply.send(answers);
                            }
                            self.after_answer().await;
                            return;
                        }
                        Asker::Message => {
                            self.after_answer().await;
                            if let Some(text) = answers
                                .as_ref()
                                .and_then(|answers| answer_message(&waiting.shown, answers))
                            {
                                let message = QueuedMessage {
                                    id: uuid::Uuid::now_v7().to_string(),
                                    text,
                                    attachments: vec![],
                                    created_at: now_ms(),
                                    origin: Some(EntryOrigin::Answer),
                                };
                                Box::pin(self.on_command(Command::Send(message, true))).await;
                            }
                            return;
                        }
                    }
                    let reply = match answers {
                        None => acp::elicitation_cancel(),
                        Some(answers) => {
                            let mut content = Map::new();
                            for field in &waiting.fields {
                                if field.kind == ElicitationKind::MultiChoice
                                    && let Some(note) = &field.note
                                    && let Some(typed) = answers.get(&note.field).and_then(Value::as_str)
                                {
                                    let mut selected = answers.get(&field.field).and_then(Value::as_array).cloned().unwrap_or_default();
                                    if let Some(other) = &note.value && !selected.contains(&json!(other)) {
                                        selected.push(json!(other));
                                    }
                                    content.insert(field.field.clone(), Value::Array(selected));
                                    content.insert(note.field.clone(), json!(typed));
                                    continue;
                                }
                                // An answer of the user's own to a choice goes to the field the agent gave for it, and
                                // the choice takes the option that says so ("None of the above").
                                if let (Some(note), Some(Value::String(typed))) =
                                    (&field.note, answers.get(&field.field))
                                    && field.kind == ElicitationKind::Choice
                                    && !field.options.iter().any(|option| &option.value == typed)
                                {
                                    content.insert(note.field.clone(), json!(typed));
                                    if let Some(value) = &note.value {
                                        content.insert(field.field.clone(), json!(value));
                                    }
                                    continue;
                                }
                                if let Some(value) = answers.get(&field.field) {
                                    content.insert(
                                        field.field.clone(),
                                        match field.kind {
                                            ElicitationKind::Boolean => json!(
                                                value
                                                    .as_bool()
                                                    .or_else(|| value.as_str().map(|s| s == "true"))
                                                    .unwrap_or(false)
                                            ),
                                            // A typed number arrives as the text the user typed.
                                            ElicitationKind::Number { .. } => {
                                                match value.as_str() {
                                                    Some(text) => {
                                                        field.kind.to_json_values(&[text])
                                                    }
                                                    None => value.clone(),
                                                }
                                            }
                                            _ => value.clone(),
                                        },
                                    );
                                }
                            }
                            acp::elicitation_accept(content)
                        }
                    };
                    if let Some(c) = &self.connection {
                        c.respond(waiting.acp_id, reply);
                    }
                    self.after_answer().await;
                }
            }
            Command::SetOption { category, value } => {
                if self.connection.is_some() {
                    if matches!(category.as_str(), "model" | "thought_level") {
                        self.idle_due = None;
                        self.set_cache_deadline(None);
                        self.reported_minutes = None;
                    }
                    // A harness can reset the thinking level to the new model's own default; the user's level stays
                    // wherever the new model offers it, as it does when a session starts (model first, then effort).
                    let effort = (category == "model")
                        .then(|| self.thread.option("thought_level").map(|o| o.current.clone()))
                        .flatten();
                    self.apply_option(&category, &value).await;
                    if let Some(effort) = effort
                        && self
                            .thread
                            .option("thought_level")
                            .is_some_and(|o| o.choices.iter().any(|(v, _)| *v == effort))
                    {
                        self.apply_option("thought_level", &effort).await;
                    }
                    self.sync_summary_options();
                }
            }
            Command::SetPermission(permission) => {
                if self.connection.is_some() {
                    self.apply_permission(permission).await;
                    self.sync_summary_options();
                }
            }
            Command::Compact => self.compact().await,
            Command::Rename(title) => {
                if self.harness == Harness::Claude
                    && let (Some(connection), Some(sid)) = (self.connection.clone(), self.session_id.clone())
                {
                    let _ = deadline(
                        "renaming the session",
                        connection.request("_claude/rename_session", json!({"sessionId": sid, "title": title})),
                    )
                    .await;
                }
            }
            Command::Notice(text) => {
                let at = self.thread.notice(text, false);
                self.changed(at);
                self.save();
            }
            Command::ReportLive { message, notice } => {
                if super::subagents::begin_live(&message.id)
                    && !self.deliver_hidden_nudge(message.text.clone(), notice).await
                    && super::subagents::not_live(&message.id)
                {
                    self.submit(message, false, false).await;
                }
            }
            Command::SubagentNotice { text, thread_id } => {
                let at = self.thread.subagent_notice(text, thread_id);
                self.changed(at);
                self.save();
            }
            Command::RecordSent { id, text, origin } => {
                // The turn-0 scout records the user's message before its own notice, so the card lands
                // below the message; the submission that follows reuses the recorded entry.
                if let Some(at) = self.sent(text, origin, None) {
                    self.prerecorded.insert(id, at);
                    self.save();
                }
            }
            Command::SendQueued(id) => {
                let Some(at) = self.queue.iter().position(|m| m.id == id) else { return };
                let message = self.queue.remove(at).unwrap();
                self.submit(message, true, true).await;
            }
            Command::Release(message) => {
                // The hold lifts here, not where the deferred work ended: a session that restarted for it would
                // otherwise send what waits in its stored queue ahead of `message` while it opens.
                self.host.release_queue(&self.id);
                match message {
                    Some(message) => {
                        self.queue.retain(|m| m.id != message.id);
                        self.host.db.enqueue(&self.id, &message);
                        self.host.db.promote_queued(&self.id, &message.id);
                        // A queued handoff's own record goes once its message is in the stored queue.
                        self.host.db.remove_pending_handoff(&message.id);
                        self.submit(message, false, true).await;
                    }
                    None if self.holding() => self.let_go().await,
                    None => self.send_next().await,
                }
            }
            Command::RemoveQueued(id) => {
                self.queue.retain(|m| m.id != id);
                // Removing the pending recorded message lifts the gate that waits for it, releasing
                // whatever the gate was holding.
                let lifted = self.prerecorded.remove(&id).is_some();
                self.host.db.set_queued(&id, "cancelled", None);
                if lifted {
                    self.send_next().await;
                }
            }
            Command::Truncate(len) => {
                self.interrupt();
                // The prompt in flight is cancelled with the session that asked for it; end its run here, and forget
                // the turn, so the result it eventually answers cannot mark the reopened thread failed.
                if let Some(turn) = self.turn.take() {
                    self.host.db.end_run(turn.run, "cancelled", None, None);
                }
                self.end_compaction(Some("the conversation was rewound."));
                self.brief.take();
                super::intelligence::rewound(&self.host, &self.id, len);
                self.idle_due = None;
                self.set_cache_deadline(None);
                self.host.db.unplace_runs_from(&self.id, len);
                self.spans = self.host.db.turn_spans(&self.id);
                self.turn_started_at = None;
                self.generation += 1;
                // What the rows below the cut still owe goes out first, so the truncate lands after it.
                self.flush_publish();
                self.cut_entries(len);
                self.dirty = Some(self.dirty.map_or(len, |d| d.min(len)));
                self.save();
                self.host.publish_thread(
                    Event::Truncate {
                        thread_id: self.id.clone(),
                        len: len as u32,
                    },
                    &self.id,
                );
                self.published_len = self.published_len.min(len);
                // The rewind dropped the later checkpoints before it asked for this cut.
                self.checkpoints = self.host.db.checkpoints(&self.id);
                self.seed_history = !self.thread.entries.is_empty();
                self.host.db.set_session_id(&self.id, None);
                // A fresh session forgets what was cut; the next prompt carries what is left.
                if let Some(c) = self.connection.take() {
                    c.terminate();
                }
                self.session_id = None;
                let seed = self.seed_history;
                self.host.db.update_thread_meta(&self.id, |meta| meta["seedHistory"] = json!(seed));
                self.set_status(ThreadStatus::Starting, None);
                if let Some(summary) = self.host.db.thread(&self.id)
                    && let Err(why) = self.open(&summary).await
                {
                    self.fail(why);
                    // Nothing is left to send to: end the actor so the thread reopens when it is used again.
                    self.finished = true;
                    return;
                }
                self.set_status(ThreadStatus::Idle, None);
            }
            Command::Ask { shown, asker } => {
                let fields = match &shown {
                    PendingRequest::Question { fields, .. } => fields.clone(),
                    PendingRequest::Permission { .. } => vec![],
                };
                self.wait_on(shown, Value::Null, fields, asker);
            }
            Command::Defer(request_id) => {
                if let Some(waiting) = self.waiting.iter_mut().find(|w| w.shown.id() == request_id)
                {
                    waiting.asker = Asker::Message;
                }
            }
            Command::Snapshot(reply) => {
                // What is owed goes out first, so the snapshot and the events after it agree on where the thread is.
                self.publish_state();
                self.flush_publish();
                let origins = (0..self.thread.entries.len())
                    .map(|at| self.origins.get(&at).cloned())
                    .collect();
                let state = self.last_state.clone().unwrap_or_else(|| self.state());
                let _ = reply.send(Snapshot {
                    entries: self.thread.entries.clone(),
                    origins,
                    state,
                });
            }
            Command::Stop(_) | Command::StopIfIdle(_) => {}
        }
    }

    /// Promotion takes the existing queue item before deciding whether it can join the live turn.
    async fn submit(&mut self, message: QueuedMessage, steer: bool, promoted: bool) {
        let steer = steer && self.brief.is_none() && self.compaction.is_none() && !message.text.trim_start().starts_with('/');
        if self.turn.is_some() && steer && self.can_steer() && !self.holding() {
            let id = promoted.then(|| message.id.clone());
            self.steer(message).await;
            if let Some(id) = id && !self.queue.iter().any(|m| m.id == id) {
                self.host.db.set_queued(&id, "sent", None);
            }
            return;
        }
        if promoted {
            self.queue.push_front(message);
        } else {
            self.host.db.enqueue(&self.id, &message);
            self.queue.push_back(message);
        }
        // A held turn has no prompt left to steer. Release it to send the next prompt now.
        if self.holding() {
            self.let_go().await;
        } else {
            self.send_next().await;
        }
    }

    /// Whether this actor has a live agent session to steer.
    fn can_steer(&self) -> bool {
        self.connection.is_some() && !self.gone
    }

    fn resets_context(&self, text: &str) -> bool {
        text.split_whitespace().next().and_then(|word| word.strip_prefix('/'))
            .is_some_and(|command| self.harness.adapter().reset_commands.contains(&command))
    }

    fn prompt_blocks(&mut self, text: &str) -> Vec<Value> {
        let prepared = self.build_prompt_blocks(text);
        self.commit_prepared_prompt(&prepared);
        prepared.blocks
    }

    fn build_prompt_blocks(&mut self, text: &str) -> PreparedPrompt {
        let mut blocks = vec![json!({"type": "text", "text": text})];
        if text.starts_with('/') {
            if self.resets_context(text) {
                self.guidance_pending = true;
                self.pending_advisor_nudge = None;
                self.advisor_monitor.reset_turn();
            }
            return PreparedPrompt { blocks, advisor_nudge: None, pace_nudge: None };
        }
        if self.guidance_pending && let Some(guidance) = &self.prompt_guidance {
            self.guidance_pending = false;
            blocks.push(json!({"type": "text", "text": format!("\n\nm4code: {guidance}")}));
        }
        if let Some(pack) = self.take_scout_pack() {
            blocks.push(json!({"type": "text", "text": format!("\n\n{pack}")}));
        }
        let advisor_nudge = self.pending_advisor_nudge.take();
        if let Some(nudge) = &advisor_nudge {
            blocks.push(json!({"type": "text", "text": format!("\n\n{}", nudge.prompt)}));
        }
        // Re-evaluate usage pace fresh at dispatch time so settings changes, window resets, or
        // changed subagent permissions are always honored and no stale pace text is ever sent.
        let pace_nudge = self.evaluate_usage_pace();
        if let Some(nudge) = &pace_nudge {
            blocks.push(json!({"type": "text", "text": format!("\n\n{}", nudge.message)}));
        }
        if self.host.settings().disable_agent_attribution {
            blocks.push(json!({"type": "text", "text": crate::harness::thread::SOURCE_CONTROL_PREFERENCE}));
        }
        PreparedPrompt { blocks, advisor_nudge, pace_nudge }
    }

    fn commit_prepared_prompt(&mut self, prepared: &PreparedPrompt) {
        if let Some(nudge) = &prepared.advisor_nudge {
            let at = self.thread.notice(nudge.notice.clone(), false);
            self.changed(at);
        }
        if let Some(nudge) = &prepared.pace_nudge {
            self.pace_tracker.commit(nudge);
            let at = self.thread.notice(nudge.notice.clone(), false);
            self.changed(at);
        }
    }

    async fn steer(&mut self, message: QueuedMessage) {
        let adapter = self.harness.adapter();
        match decide_steer(adapter, !message.attachments.is_empty()) {
            SteerPlan::Refuse(_) => {
                self.host.db.enqueue(&self.id, &message);
                self.queue.push_back(message);
            }
            SteerPlan::FollowUp => {
                self.defer_steer(message);
            }
            SteerPlan::InterruptRestart => {
                self.interrupt_restart_steer(message);
            }
            SteerPlan::Active => {
                let (Some(connection), Some(sid)) =
                    (self.connection.clone(), self.session_id.clone())
                else {
                    return;
                };
                match self.live_steering {
                    LiveSteering::FollowUp => self.defer_steer(message),
                    LiveSteering::InterruptRestart => self.interrupt_restart_steer(message),
                    LiveSteering::Prompt => {
                        // agy rejects concurrent prompts while waiting on a permission or question; defer until answered.
                        if !self.waiting.is_empty() || self.turn.is_none() {
                            self.defer_steer(message);
                            return;
                        }
                        let mut prompt = self.prompt_blocks(&message.text);
                        if adapter.steering_accepts_attachments {
                            for attachment in &message.attachments {
                                if let Some(block) = self.host.attachment_block(attachment, &self.id) {
                                    prompt.push(block);
                                }
                            }
                        }
                        self.generation += 1;
                        let generation = self.generation;
                        if let Some(turn) = self.turn.as_mut() {
                            turn.generation = generation;
                        }
                        let at = self.sent(
                            message.text.clone(),
                            Some(message.origin.clone().unwrap_or(EntryOrigin::Steer)),
                            Some(prompt_text(&prompt)),
                        );
                        if let Some(at) = at {
                            self.host.db.set_entry_attachments(&self.id, at, &message.attachments);
                        }
                        let request = connection.request(
                            "session/prompt",
                            json!({"sessionId": sid, "prompt": prompt}),
                        );
                        let turns = self.turns_tx.clone();
                        tokio::spawn(async move {
                            let _ = turns.send((generation, request.await));
                        });
                    }
                    LiveSteering::SessionSteering => {
                        let mut prepared = self.build_prompt_blocks(&message.text);
                        if adapter.steering_accepts_attachments {
                            for attachment in &message.attachments {
                                if let Some(block) = self.host.attachment_block(attachment, &self.id) {
                                    prepared.blocks.push(block);
                                }
                            }
                        }
                        // Snapshot requests fall back to the store while the adapter answers.
                        self.save();
                        let reply = connection.request(
                            "_session/steering",
                            json!({
                                "sessionId": sid,
                                "prompt": prepared.blocks,
                                "_meta": {"steering": {"idleBehavior": "promptRequired"}}
                            }),
                        );
                        match deadline("steering the session", reply).await {
                            Ok(result) if result["outcome"] == "injected" => {
                                // A message from another session keeps saying so; otherwise it reads as steered in.
                                let at = self.sent(
                                    message.text.clone(),
                                    Some(message.origin.clone().unwrap_or(EntryOrigin::Steer)),
                                    Some(prompt_text(&prepared.blocks)),
                                );
                                if let Some(at) = at {
                                    self.host.db.set_entry_attachments(&self.id, at, &message.attachments);
                                }
                                self.commit_prepared_prompt(&prepared);
                            }
                            _ => {
                                if let Some(advisor) = prepared.advisor_nudge {
                                    self.pending_advisor_nudge = Some(advisor);
                                }
                                if self.turn.is_some() {
                                    self.interrupt_restart_steer(message);
                                } else {
                                    self.defer_steer(message);
                                    Box::pin(self.send_next()).await;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    fn interrupt_restart_steer(&mut self, message: QueuedMessage) {
        self.defer_steer(message);
        if self.turn.is_some() && !self.steer_restarting {
            self.steer_restarting = true;
            self.interrupt();
        }
    }

    fn defer_steer(&mut self, mut message: QueuedMessage) {
        message.origin.get_or_insert(EntryOrigin::Steer);
        self.host.db.enqueue(&self.id, &message);
        let at = self.queue.iter().take_while(|m| m.is_follow_up()).count();
        self.queue.insert(at, message);
        self.publish_state();
    }

    fn interrupt(&mut self) {
        if let (Some(c), Some(sid)) = (&self.connection, &self.session_id)
            && self.turn.is_some()
        {
            c.notify("session/cancel", json!({"sessionId": sid}));
        }
        // A tool's own question is dismissed by dropping its reply; one answered by a later message stays open.
        let (later, dropped): (Vec<_>, Vec<_>) = self
            .waiting
            .drain(..)
            .partition(|w| matches!(w.asker, Asker::Message));
        self.waiting = later;
        for waiting in dropped
            .into_iter()
            .filter(|w| matches!(w.asker, Asker::Agent))
        {
            if let Some(c) = &self.connection {
                let reply = match waiting.shown {
                    PendingRequest::Permission { .. } => acp::permission_outcome(None),
                    PendingRequest::Question { .. } => acp::elicitation_cancel(),
                };
                c.respond(waiting.acp_id, reply);
            }
        }
    }

    async fn after_answer(&mut self) {
        if self.waiting.is_empty() && self.turn.is_some() {
            self.set_status(ThreadStatus::Working, None);
            // A steer sent while waiting on a permission/question (e.g. Antigravity `LiveSteering::Prompt`)
            // was deferred into the queue; inject it now that the turn can accept live steering again.
            if self.can_steer()
                && !self.holding()
                && self.brief.is_none()
                && self.compaction.is_none()
                && matches!(
                    self.live_steering,
                    LiveSteering::Prompt | LiveSteering::SessionSteering
                )
            {
                let mut deferred = Vec::new();
                let mut i = 0;
                while i < self.queue.len() {
                    if self.queue[i].origin == Some(EntryOrigin::Steer) {
                        if let Some(msg) = self.queue.remove(i) {
                            deferred.push(msg);
                        }
                    } else {
                        i += 1;
                    }
                }
                if !deferred.is_empty() {
                    self.publish_state();
                    for message in deferred {
                        let id = message.id.clone();
                        Box::pin(self.steer(message)).await;
                        if !self.queue.iter().any(|m| m.id == id) {
                            self.host.db.set_queued(&id, "sent", None);
                        }
                    }
                }
            }
        } else if self.waiting.is_empty()
            && self.turn.is_none()
            && self.host.db.thread(&self.id).is_some_and(|thread| thread.status == ThreadStatus::NeedsYou)
        {
            // The last open question outlived the turn that asked it (the turn ended at Needs You). With it answered
            // or dismissed, nothing is left to need the user.
            self.set_status(ThreadStatus::Idle, None);
        }
    }

    async fn compact(&mut self) {
        let Some(command) = self.harness.adapter().capabilities.compact_command() else { return };
        let message = QueuedMessage {
            id: uuid::Uuid::now_v7().to_string(),
            text: format!("/{command}"),
            attachments: vec![],
            created_at: now_ms(),
            origin: None,
        };
        self.queue.push_front(message);
        self.send_next().await;
    }

    fn begin_compaction(&mut self, native: bool) {
        let at = self.thread.entries.len();
        self.thread.entries.push(Entry::Notice {
            text: "Compacting context...".into(),
            error: false,
            event: Some(NoticeEvent { kind: NoticeKind::Compaction, active: true }),
            thread_id: None,
        });
        self.compaction = Some(Compaction { at, automatic: false, reason: None, native, reply: String::new(), failure: None, call: None });
        self.changed(at);
    }

    /// `failure` says why, in a sentence, so an idle compaction that failed unattended still explains itself.
    fn end_compaction(&mut self, failure: Option<&str>) {
        if let Some(Compaction { at, reason, .. }) = self.compaction.take()
            && let Some(Entry::Notice { text, error, event: Some(event), .. }) = self.thread.entries.get_mut(at)
        {
            if failure.is_none() {
                self.guidance_pending = true;
            }
            event.active = false;
            *error = failure.is_some();
            *text = match failure {
                None => reason.map_or_else(|| "Context compacted.".into(), |why| format!("Context compacted: {why}.")),
                Some(why) => format!("Context compaction failed: {}", why.trim()),
            };
            self.changed(at);
        }
    }

    fn arm_cache(&mut self, usage: &Value, schedule: bool) {
        use crate::harness::compaction::cache_minutes;
        let reported = cache_minutes(self.harness, usage);
        let reads = crate::harness::thread::TurnUsage::cache_reads(usage);
        if reported.is_some() || reads.unwrap_or_default() == 0 {
            self.reported_minutes = reported;
        }
        let minutes = self.reported_minutes.or_else(|| {
            reads?;
            let thread = self.host.db.thread(&self.id)?;
            super::intelligence::measured_minutes(&self.host, &thread)
        });
        let ttl = minutes.map(|m| m * 60_000);
        self.set_cache_deadline(ttl.map(|ms| now_ms() + ms));
        self.idle_due = ttl.filter(|_| schedule)
            .map(|ms| tokio::time::Instant::now() + Duration::from_millis((ms - 30_000) as u64));
    }

    async fn check_idle(&mut self, now: i64) {
        let Some(deadline) = self.cache_deadline else { return };
        if now >= deadline || now < deadline - 30_000 || !self.host.settings().idle_compact {
            return;
        }
        if self.thread.context.is_some_and(|(used, _)| used >= crate::harness::compaction::MIN_IDLE_TOKENS) {
            self.compact_automatically("the agent's prompt cache was about to expire (Compact when idle)".into()).await;
        }
    }

    /// `reason` says which setting asked for it, as a clause. The notice shows it, since the two that do are easily
    /// taken for each other.
    async fn compact_automatically(&mut self, reason: String) {
        if self.turn.is_some() || !self.queue.is_empty() || !self.waiting.is_empty() || self.gone
            || self.connection.is_none() || self.session_id.is_none() || self.has_pending_prerecorded()
        {
            return;
        }
        if self.host.db.thread(&self.id).is_some_and(|row| {
            row.status == ThreadStatus::Idle && row.archived_at.is_none() && !row.is_subagent()
        }) {
            self.compact().await;
            if let Some(compaction) = &mut self.compaction {
                compaction.automatic = true;
                let at = compaction.at;
                if let Some(Entry::Notice { text, .. }) = self.thread.entries.get_mut(at) {
                    *text = format!("Compacting context: {reason}.");
                }
                compaction.reason = Some(reason);
                self.changed(at);
            }
        }
    }

    /// Cut the conversation to `len` entries, dropping the origins and recorded submissions the cut
    /// removes. A record must be pruned here, not just judged by index: entries grow back past a cut
    /// index, which would resurrect it onto an unrelated entry.
    fn cut_entries(&mut self, len: usize) {
        self.thread.entries.truncate(len);
        self.origins.retain(|&at, _| at < len);
        self.prerecorded.retain(|_, at| *at < len);
    }

    /// The entry index a message recorded ahead of its submission (the turn-0 scout) sits at, while that
    /// entry still exists: entries only grow or tail-cut, so a rewind invalidates the record by cutting it.
    fn prerecorded_at(&self, id: &str) -> Option<usize> {
        self.prerecorded.get(id).copied().filter(|at| *at < self.thread.entries.len())
    }

    /// Whether a recorded message is still waiting for its submission.
    fn has_pending_prerecorded(&self) -> bool {
        self.prerecorded.keys().any(|id| self.prerecorded_at(id).is_some())
    }

    /// Start the next queued message when no turn is running.
    async fn send_next(&mut self) {
        if self.turn.is_some() || self.gone || self.host.queue_held(&self.id) {
            return;
        }
        // Look for somewhere to send before taking a message: with no live session the message must stay queued, not be
        // popped and marked sent into nothing.
        let (Some(connection), Some(sid)) = (self.connection.clone(), self.session_id.clone())
        else {
            return;
        };
        // A message recorded ahead of its submission (the turn-0 scout) goes first: while one is pending,
        // nothing else starts a turn, so the scout's context pack still lands in the first prompt. Pull it
        // to the front wherever it waits; if it has not arrived yet, wait for it.
        if self.has_pending_prerecorded() {
            match self.queue.iter().position(|message| self.prerecorded_at(&message.id).is_some()) {
                Some(at) => {
                    let message = self.queue.remove(at).unwrap();
                    self.queue.push_front(message);
                }
                None => return,
            }
        }
        let Some(mut message) = self.queue.pop_front() else {
            return;
        };
        set_queue_stopped(&self.host, &self.id, false);
        // A child's request may have been answered or declined while its notice waited here. Drop the notice then:
        // a turn spent on it could only end in "no longer pending".
        if super::subagents::blocked_notice_is_stale(&self.host, &message) {
            self.host.db.set_queued(&message.id, "cancelled", None);
            self.publish_state();
            return Box::pin(self.send_next()).await;
        }
        self.host.db.set_queued(&message.id, "sent", None);
        for id in super::subagents::gather_reports(&mut message, &mut self.queue) {
            self.host.db.set_queued(&id, "sent", None);
        }
        // A recorded message already sits in the timeline; start its turn at that entry instead of appending
        // a duplicate, unless a rewind cut the entry away.
        let recorded = self.prerecorded.remove(&message.id).filter(|at| *at < self.thread.entries.len());
        let entry_index = recorded.unwrap_or(self.thread.entries.len());
        self.host.note_send(&message.id, entry_index);
        self.host.db.set_entry_attachments(&self.id, entry_index, &message.attachments);
        let slash = message.text.starts_with('/');
        if !slash && self.brief.is_none() && self.worker.is_none() {
            self.advisor_monitor.reset_turn();
        }
        let mut words = message.text.split_whitespace();
        let command = words.next().and_then(|s| s.strip_prefix('/'));
        let compact = slash && command.is_some() && command == self.harness.adapter().capabilities.compact_command();
        if recorded.is_none() && self.brief.is_none() && (!compact || words.next().is_some()) {
            let _ = self.sent(message.text.clone(), message.origin.clone(), None);
        }
        if compact {
            self.begin_compaction(false);
        }
        if std::mem::take(&mut self.started_adapter) {
            let at = self.thread.harness_started(self.harness.name());
            self.changed(at);
        }
        // Working from the moment the message is taken: the checkpoint below can take seconds in a large repository,
        // and the session must not read as idle, or finished, with its message already on screen.
        let keeps_context = slash && !compact && !self.resets_context(&message.text);
        let paused_idle = self.idle_due.take().filter(|_| keeps_context);
        if !keeps_context {
            self.set_cache_deadline(None);
        }
        self.turn_started_at = Some(now_ms());
        // A snapshot can time out during the checkpoint. Save the opener before publishing it.
        self.save();
        self.set_status(ThreadStatus::Working, None);
        self.publish_state();
        let ordinal = self.checkpoints.last().map_or(1, |c| c.ordinal + 1);
        // A checkpoint is captured before the turn starts, never mid-turn (invariant 6).
        if !slash && self.brief.is_none() && !self.read_only_worker() {
            let cwd = self.cwd.clone();
            let session = self.id.clone();
            if let Ok(Ok(git_ref)) =
                tokio::task::spawn_blocking(move || crate::git::snapshot::take(&cwd, &session))
                    .await
            {
                let checkpoint = Checkpoint {
                    ordinal,
                    git_ref,
                    entry_index: entry_index as u32,
                    created_at: now_ms(),
                    prompt: message.text.chars().take(200).collect(),
                };
                self.host
                    .db
                    .add_checkpoint(&self.id, &self.cwd.to_string_lossy(), &checkpoint);
                self.checkpoints.retain(|c| c.ordinal != ordinal);
                self.checkpoints.push(checkpoint);
            }
        }
        let model = self.thread.option("model").map(|o| o.current.clone());
        let effort = self
            .thread
            .option("thought_level")
            .map(|o| o.current.clone());
        let run = self.host.db.start_run(
            &self.id,
            self.harness.key(),
            model.as_deref(),
            self.thread.mode.as_deref(),
            effort.as_deref(),
            Some(entry_index),
        );
        self.spans = self.host.db.turn_spans(&self.id);
        self.generation += 1;
        let generation = self.generation;
        self.turn = Some(Turn {
            run,
            ordinal,
            generation,
            from: entry_index,
            hold: None,
            prompted: !slash && self.brief.is_none(),
            context_updated: false,
            paused_idle,
        });
        let text = if self.seed_history && !slash {
            self.seed_history = false;
            let (from, brief) = self.host.db.update_thread_meta(&self.id, |meta| {
                let mut take = |key: &str| meta.as_object_mut().and_then(|fields| fields.remove(key));
                let (from, brief) = (take("seedFrom"), take("handoffBrief"));
                meta["seedHistory"] = json!(false);
                (from.as_ref().and_then(Value::as_str).unwrap_or("previous").to_string(), brief)
            });
            // Exclude the just-appended user message at `entry_index` so it is not repeated at the end of the transcript.
            let history = brief.as_ref().and_then(Value::as_str).map(str::to_owned)
                .unwrap_or_else(|| crate::harness::thread::transcript_of(&self.thread.entries[..entry_index], 0, 400));
            if history.trim().is_empty() {
                message.text.clone()
            } else {
                crate::harness::thread::handoff_prompt(&from, &history, &message.text)
            }
        } else {
            message.text.clone()
        };
        let mut prompt = self.prompt_blocks(&text);
        self.thread.expect_echo(prompt_text(&prompt));
        for attachment in &message.attachments {
            if let Some(block) = self.host.attachment_block(attachment, &self.id) {
                prompt.push(block);
            }
        }
        let request = connection.request(
            "session/prompt",
            json!({"sessionId": sid, "prompt": prompt}),
        );
        let turns = self.turns_tx.clone();
        tokio::spawn(async move {
            let _ = turns.send((generation, request.await));
        });
        if !slash && self.brief.is_none() && self.worker.is_none() {
            self.host.maybe_title(&self.id, &message.text);
        }
    }

    // ---- agent events -------------------------------------------------------------------------------------------

    async fn on_event(&mut self, event: AcpEvent) {
        if let Some(sid) = event
            .session_id()
            .filter(|id| Some(*id) != self.session_id.as_deref())
            .map(str::to_string)
        {
            if self.native_subagents.contains_key(&sid) {
                match event {
                    AcpEvent::Update { update, .. } => {
                        self.on_native_subagent_session_update(&sid, update);
                        return;
                    }
                    AcpEvent::Permission { .. } | AcpEvent::Elicitation { .. } => {}
                    _ => return,
                }
            } else {
                if let Some(c) = &self.connection {
                    match event {
                        AcpEvent::Permission { id, .. } => c.respond(id, acp::permission_outcome(None)),
                        AcpEvent::Elicitation { id, .. } => c.respond(id, acp::elicitation_cancel()),
                        _ => {}
                    }
                }
                return;
            }
        }
        match event {
            AcpEvent::Extension { method, params } => {
                if method == "_claude/rate_limit"
                    && let Some(kind) = params["kind"].as_str()
                    && let Some(utilization) = params["utilization"].as_f64()
                {
                    let resets_at = params["resetsAt"].as_i64();
                    super::usage::record_rate_limit(&self.host, self.harness, kind, utilization as f32, resets_at);
                    self.nudge_usage().await;
                }
                // An adapter that speaks through its own notifications turns them into ordinary updates.
                for update in (self.harness.adapter().protocol.extension)(&method, &params) {
                    Box::pin(self.on_event(AcpEvent::Update {
                        session_id: self.session_id.clone(),
                        update,
                    }))
                    .await;
                }
            }
            AcpEvent::Update { mut update, .. } => {
                let protocol = &self.harness.adapter().protocol;
                if (protocol.ignore_update)(&update) {
                    return;
                }
                (protocol.rewrite_update)(&mut update);
                if update["sessionUpdate"] == "_m4code/session_ended" {
                    self.ended(update["error"].as_str().map(String::from));
                    return;
                }
                self.heard(&update);
                if update["sessionUpdate"] == "subagent_update" {
                    self.apply_acp_subagent_update(&update);
                    return;
                }
                if update["sessionUpdate"] == "session_message" {
                    return;
                }
                if let Some(subagent_call_id) = update
                    .pointer("/_meta/m4code/subagentCallId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                {
                    self.apply_native_subagent_update(&subagent_call_id, &update);
                    return;
                }
                if self.harness == Harness::Antigravity
                    && !self.native_subagents.is_empty()
                    && matches!(update["sessionUpdate"].as_str(), Some("tool_call" | "tool_call_update"))
                    && let Some(forwarded_call_id) = self.antigravity_forwarded_subagent_call(&update)
                {
                    self.apply_native_subagent_update(&forwarded_call_id, &update);
                    return;
                }
                if update["sessionUpdate"] == "compaction_update"
                    && let Some(event) = crate::harness::compaction::status_update(&update)
                {
                    update = event;
                }
                // An agent that reports its compaction as a tool call finishes it with that call's update.
                if let Some(call) = self.compaction.as_ref().and_then(|c| c.call.as_deref())
                    && update["toolCallId"].as_str() == Some(call)
                {
                    crate::harness::compaction::tool_update(&mut update);
                }
                match update["sessionUpdate"].as_str() {
                    Some("_m4code/compacting") => {
                        if self.compaction.is_none() {
                            self.begin_compaction(true);
                        }
                        if let Some(compaction) = &mut self.compaction {
                            compaction.call = update["toolCallId"].as_str().map(String::from);
                        }
                        return;
                    }
                    Some("_m4code/compacted") => {
                        if self.compaction.is_none() {
                            self.begin_compaction(true);
                        }
                        let failure = update["error"].as_str().map(|e| if e.is_empty() { "the agent gave no reason." } else { e });
                        if let Some(compaction) = &mut self.compaction
                            && !compaction.native
                        {
                            // The command's turn ends it; keep the agent's reason for that.
                            if let Some(why) = failure {
                                compaction.failure = Some(why.to_string());
                            }
                        } else {
                            self.end_compaction(failure);
                        }
                        return;
                    }
                    _ => {}
                }
                if let Some((_, text)) = &mut self.brief {
                    match update["sessionUpdate"].as_str() {
                        Some("agent_message_chunk") => {
                            if text.len() < 24_000 {
                                text.push_str(update["content"]["text"].as_str().unwrap_or_default());
                            }
                            return;
                        }
                        // The brief is asked to use no tools; one that does anyway stays out of the visible transcript.
                        Some("agent_thought_chunk" | "user_message_chunk" | "tool_call" | "tool_call_update" | "plan") => return,
                        _ => {}
                    }
                }
                // A compact command owns its response, including OpenCode's streamed summary.
                if let Some(compaction) = &mut self.compaction
                    && !compaction.native
                {
                    match update["sessionUpdate"].as_str() {
                        Some("agent_message_chunk") => {
                            // Keep enough to recognize a provider limit, without saving a summary as a reply.
                            if compaction.reply.len() < 4096 {
                                compaction.reply.push_str(update["content"]["text"].as_str().unwrap_or_default());
                            }
                            return;
                        }
                        Some("agent_thought_chunk" | "user_message_chunk") => return,
                        _ => {}
                    }
                }
                let title = self.thread.title.clone();
                let context = self.thread.context;
                if update["sessionUpdate"] == "usage_update"
                    && update["used"].is_u64() && update["size"].is_u64()
                    && let Some(turn) = &mut self.turn
                {
                    turn.context_updated = true;
                }
                if let Some(at) = self.thread.apply(&update) {
                    self.changed(at);
                    super::attached::observe(&self.host, &self.id, &self.cwd, self.thread.entries.get(at));
                    if matches!(self.thread.entries.get(at), Some(Entry::Tool(call)) if call.subagent.is_some())
                    {
                        self.sync_native_subagent_call(at, &update);
                    }
                    if matches!(self.thread.entries.get(at), Some(Entry::Tool(_))) {
                        self.maybe_nudge_advisor(at).await;
                    }
                } else if self.thread.entries.len() < self.published_len {
                    // A hand-off echo that turned out to carry nothing was taken back after it went out.
                    self.schedule_publish();
                }
                if self.harness == Harness::Antigravity && !self.native_subagents.is_empty() {
                    self.settle_antigravity_subagents(&update);
                }
                // One column at a time: the row's title may have been renamed and its status is the turn's.
                if self.thread.title != title
                    && let Some(title) = self.thread.title.clone()
                    && self.host.db.set_title_if(&self.id, "New session", &title)
                {
                    self.host.publish_row(&self.id);
                }
                if self.thread.context != context
                    && let Some((used, size)) = self.thread.context
                {
                    self.host
                        .db
                        .set_context(&self.id, Some(ContextUse { used, size }));
                    self.host.publish_row(&self.id);
                }
                if update["sessionUpdate"] == "current_mode_update"
                    || update["sessionUpdate"] == "config_option_update"
                {
                    self.sync_summary_options();
                }
                if update["sessionUpdate"] == "available_commands_update" {
                    self.record_commands();
                }
            }
            AcpEvent::Permission { id, .. } if self.brief.is_some() => {
                if let Some(c) = &self.connection { c.respond(id, acp::permission_outcome(None)); }
            }
            AcpEvent::Elicitation { id, .. } if self.brief.is_some() || self.read_only_worker() => {
                if let Some(c) = &self.connection { c.respond(id, acp::elicitation_cancel()); }
            }
            AcpEvent::Permission { id, params } => {
                let title = params
                    .pointer("/toolCall/title")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let kind = params
                    .pointer("/toolCall/kind")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                // Full Access on an adapter without a mode for it (Antigravity, OpenCode) is the host's to grant; m4code's
                // own tools act only on what the user asked for, so their prompts are answered yes too.
                // A mode switch (a plan's "ready to code?") is the user's to answer even under Full Access.
                let full_access = self.permission().is_some_and(|p| p.host_approved(self.harness))
                    && kind != "switch_mode";
                if full_access
                    || (!matches!(kind, "execute" | "edit" | "delete" | "move")
                        && crate::mcp::is_own_tool(title))
                {
                    if let Some(c) = &self.connection {
                        c.respond(id, json!({"outcome": crate::harness::runner::permission(&params["options"], true)}));
                    }
                    return;
                }
                if self.read_only_worker() {
                    if let Some(c) = &self.connection {
                        c.respond(id, json!({"outcome": crate::harness::runner::permission(&params["options"], false)}));
                    }
                    return;
                }
                let child_sid = params["sessionId"]
                    .as_str()
                    .filter(|id| Some(*id) != self.session_id.as_deref());
                let tool = params
                    .pointer("/toolCall/toolCallId")
                    .and_then(Value::as_str)
                    .and_then(|t| {
                        child_sid
                            .and_then(|sid| self.native_subagents.get(sid))
                            .and_then(|child| child.thread.tool(t))
                            .or_else(|| self.thread.tool(t))
                    })
                    .cloned();
                let options = params["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|o| PermissionOption {
                        id: o["optionId"].as_str().unwrap_or_default().into(),
                        name: o["name"].as_str().unwrap_or_default().into(),
                        kind: o["kind"].as_str().unwrap_or_default().into(),
                    })
                    .collect();
                let title = if title.is_empty() {
                    tool.as_ref()
                        .map_or("The agent asks for permission", |t| t.title.as_str())
                } else {
                    title
                };
                let shown = PendingRequest::Permission {
                    id: uuid::Uuid::now_v7().to_string(),
                    title: title.into(),
                    tool,
                    options,
                };
                self.wait_on(shown, id, vec![], Asker::Agent);
            }
            AcpEvent::Elicitation { id, params } => {
                let fields = acp::parse_elicitation(
                    &params,
                    self.harness.adapter().protocol.elicitation_note,
                );
                if fields.is_empty() {
                    if let Some(c) = &self.connection {
                        c.respond(id, acp::elicitation_decline());
                    }
                    return;
                }
                let title = params["message"]
                    .as_str()
                    .or_else(|| fields.first().map(|f| f.title.as_str()))
                    .unwrap_or("The agent has a question")
                    .to_string();
                let shown = PendingRequest::Question {
                    id: uuid::Uuid::now_v7().to_string(),
                    title,
                    fields: fields.clone(),
                };
                self.wait_on(shown, id, fields, Asker::Agent);
            }
            AcpEvent::RequestFailed(error) => {
                if error.authentication_required() {
                    self.fail(self.harness.adapter().sign_in.session_hint.into());
                }
            }
            AcpEvent::Authentication(_) => {}
            AcpEvent::ProcessExited { code, message } => {
                let why = (code != Some(0)).then(|| {
                    format!(
                        "The agent exited ({}). {message}",
                        code.map_or_else(|| "killed by a signal".into(), |c| format!("code {c}"))
                    )
                });
                self.ended(why);
            }
            AcpEvent::Exited(words) => self.ended((!words.is_empty()).then_some(words)),
            // Prompt results come over `turns`, tagged with their turn; a result on this channel belongs to none of
            // ours (a rewind's cancelled prompt answers after the session that asked was replaced).
            AcpEvent::TurnEnded(_) => {}
        }
    }

    fn wait_on(
        &mut self,
        shown: PendingRequest,
        acp_id: Value,
        fields: Vec<ElicitationField>,
        asker: Asker,
    ) {
        let title = match &shown {
            PendingRequest::Permission { title, .. } | PendingRequest::Question { title, .. } => {
                title.clone()
            }
        };
        self.waiting.push(Waiting {
            shown,
            acp_id,
            fields,
            asker,
        });
        self.set_status(ThreadStatus::NeedsYou, None);
        let summary = self.host.db.thread(&self.id);
        if let Some(child) = summary.as_ref().filter(|s| s.is_subagent() && !s.native)
            && let Some(request) = self.waiting.last()
        {
            super::subagents::notify_blocked(&self.host, child, &request.shown);
        }
        let thread_title = summary.map(|t| t.title).unwrap_or_default();
        self.host
            .notify(Some(&self.id), &thread_title, &title, NotifyKind::NeedsYou);
    }

    async fn turn_ended(&mut self, generation: u64, result: Result<Value, String>) {
        // A result for a turn a rewind already dropped: its prompt was cancelled along with the session that asked,
        // and the thread has moved on, so what it says about the thread is no longer true.
        if self.turn.as_ref().map(|turn| turn.generation) != Some(generation) {
            return;
        }
        // The agent's pipes are gone: the exit event that follows ends this actor and reports why the turn failed, so
        // keep the turn for it and stop taking messages.
        if matches!(&result, Err(why) if why == AGENT_GONE) {
            self.gone = true;
            return;
        }
        // The answer and the updates before it travel on separate channels, so some of what the agent wrote can still
        // be queued behind it. Take those in first: the turn's last words belong to the turn, not to work after it.
        while let Ok(event) = self.events.try_recv() {
            Box::pin(self.on_event(event)).await;
        }
        if self.finished || self.turn.as_ref().map(|turn| turn.generation) != Some(generation) {
            return;
        }
        // agy and Claude Code can answer a prompt while a background command or subagent is still running, then resume
        // on their own once it finishes: keep the turn held (and the session Working) until that work settles. A steer
        // waiting for this answer is sent now instead, as one sent during a hold is: the hold could outlast the work.
        if let Ok(value) = &result
            && !self.queue.front().is_some_and(QueuedMessage::is_follow_up)
            && value["stopReason"].as_str().unwrap_or("end_turn") == "end_turn"
            && self.works_unprompted()
            && let Some(from) = self.turn.as_ref().map(|turn| turn.from)
            && self.tool_running_from(from)
            && let Some(turn) = self.turn.as_mut()
        {
            turn.hold = Some(Hold::new(value.clone(), from));
            return;
        }
        self.finish_turn(result).await;
    }

    fn resumes_after_background(&self) -> bool {
        self.harness
            .agent()
            .is_some_and(|agent| agent.provider().resumes_after_background)
    }

    /// The agent may start work with no prompt asking: agy resumes once a command it moved to the background is done,
    /// and claude-agent-acp streams the turns Claude Code starts on its own (a background task's report, a scheduled
    /// wakeup) to a client that has not asked for its task events, with no prompt open. Codex and OpenCode do not.
    fn works_unprompted(&self) -> bool {
        self.harness == Harness::Claude || self.resumes_after_background()
    }

    /// Whether `update` closes the agent's step (`Hold::closed`).
    fn closes_step(&self, update: &Value) -> bool {
        update["sessionUpdate"] == "usage_update"
            && (self.harness != Harness::Claude
                || update.get("cost").is_some_and(|cost| !cost.is_null()))
    }

    /// A tool call at or after `from` has not settled. Background tools (such as async subagents) outlive the turn
    /// that spawned them and wake the session via `works_unprompted` when they report back.
    fn tool_running_from(&self, from: usize) -> bool {
        self.thread.entries.iter().skip(from).any(|entry| {
            matches!(
                entry,
                Entry::Tool(call) if !call.background && matches!(call.status, ToolStatus::Pending | ToolStatus::Running)
            )
        })
    }

    fn holding(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| turn.hold.is_some())
    }

    /// When the held turn should next be looked at: once its quiet spell is up, or at its limit while a tool still
    /// runs or the step has not closed.
    fn hold_due(&self) -> Option<tokio::time::Instant> {
        let hold = self.turn.as_ref()?.hold.as_ref()?;
        Some(hold.due(self.tool_running_from(hold.from)))
    }

    async fn check_hold(&mut self) {
        let Some(hold) = self.turn.as_ref().and_then(|turn| turn.hold.as_ref()) else {
            return;
        };
        let now = tokio::time::Instant::now();
        if hold.settled(self.tool_running_from(hold.from), now) || now >= hold.until {
            self.let_go().await;
        }
    }

    /// End the held turn with the answer its prompt gave.
    async fn let_go(&mut self) {
        let Some(hold) = self.turn.as_mut().and_then(|turn| turn.hold.take()) else {
            return;
        };
        self.finish_turn(Ok(hold.result)).await;
    }

    /// The agent sent something: a held turn hears it, and with no turn at all, from an agent that works unprompted
    /// (`works_unprompted`), new words, thoughts or tool calls are work it took up on its own, which runs as a turn of
    /// its own until its step closes, so the session reads as working while it does. A late update to a tool from the
    /// turn before is not new work.
    fn heard(&mut self, update: &Value) {
        let closes = self.closes_step(update);
        if let Some(hold) = self.turn.as_mut().and_then(|turn| turn.hold.as_mut()) {
            hold.heard = tokio::time::Instant::now();
            hold.closed = closes;
            return;
        }
        if self.turn.is_some()
            || !is_new_work(update)
            || !self.works_unprompted()
            || self.connection.is_none()
            || self.gone
        {
            return;
        }
        let model = self.thread.option("model").map(|o| o.current.clone());
        let effort = self
            .thread
            .option("thought_level")
            .map(|o| o.current.clone());
        let from = self.thread.entries.len();
        let run = self.host.db.start_run(
            &self.id,
            self.harness.key(),
            model.as_deref(),
            self.thread.mode.as_deref(),
            effort.as_deref(),
            Some(from),
        );
        self.spans = self.host.db.turn_spans(&self.id);
        self.generation += 1;
        let ordinal = self.checkpoints.last().map_or(0, |c| c.ordinal);
        let hold = Hold::new(json!({"stopReason": "end_turn"}), from);
        self.turn = Some(Turn {
            run,
            ordinal,
            generation: self.generation,
            from,
            hold: Some(hold),
            prompted: false,
            context_updated: false,
            paused_idle: None,
        });
        self.idle_due = None;
        self.set_cache_deadline(None);
        self.turn_started_at = Some(now_ms());
        self.set_status(ThreadStatus::Working, None);
    }

    /// Claude Code moves itself into a worktree with its own `EnterWorktree`, and back with `ExitWorktree`. After a turn
    /// that did, the session's folder follows it without restarting the agent; a boundary keeps the
    /// earlier entries' relative paths on the folder they were written in.
    async fn follow_native_worktree(&mut self, from: usize) {
        let Some(followed) = self.harness.adapter().worktree.followed else { return };
        let moved = self.thread.entries.iter().skip(from).any(|entry| {
            matches!(entry, Entry::Tool(call) if is_native_worktree_tool(&call.title) && call.status == ToolStatus::Done)
        });
        let Some(session_id) = self.session_id.clone().filter(|_| moved) else { return };
        let cwd = self.cwd.clone();
        let found = tokio::task::spawn_blocking(move || {
            let main = crate::git::detect(&cwd)?.main_checkout().to_path_buf();
            followed(&session_id, &main).map(|folder| (folder, main))
        })
        .await
        .ok()
        .flatten();
        let Some((folder, main)) = found else { return };
        let key = crate::platform::path_key;
        if key(&folder) == key(&self.cwd) {
            return;
        }
        let old = std::mem::replace(&mut self.cwd, folder.clone());
        let is_main = key(&folder) == key(&main);
        let text = folder.to_string_lossy().into_owned();
        self.host.db.set_folder(&self.id, &text, (!is_main).then_some(text.as_str()));
        self.thread.entries.push(Entry::WorkspaceBoundary(old));
        let name = folder.file_name().map_or_else(|| text.clone(), |n| n.to_string_lossy().into_owned());
        let at = self.thread.notice(
            if is_main { "Followed the agent back to the main checkout.".to_string() } else { format!("Followed the agent into worktree {name}.") },
            false,
        );
        self.changed(at - 1);
        self.changed(at);
        self.host.publish_row(&self.id);
    }

    async fn finish_turn(&mut self, result: Result<Value, String>) {
        let Some(turn) = self.turn.take() else { return };
        let started = self.turn_started_at.take();
        let kind = if self.brief.is_some() { "handoff" } else if self.compaction.is_some() { "compact" } else { "turn" };
        // The agent's own compaction ends on its signal; one still open when the turn ends never confirmed success, and
        // the turn is not the compaction's to report.
        if self.compaction.as_ref().is_some_and(|c| c.native) {
            self.end_compaction(Some("the turn ended before it finished."));
        }
        let compacted = self.compaction.is_some();
        let native_compacted = self.thread.entries.iter().skip(turn.from).any(|entry| {
            matches!(entry, Entry::Notice { event: Some(event), .. } if event.kind == NoticeKind::Compaction)
        });
        let brief = self.brief.take();
        let automatic = brief.is_some() || self.compaction.as_ref().is_some_and(|c| c.automatic);
        let compact_limit = self.compaction.as_ref()
            .and_then(|c| crate::harness::limits::usage_limit_message(&c.reply));
        let compact_failure = self.compaction.as_mut().and_then(|c| {
            c.failure.take().or_else(|| {
                let reply = c.reply.trim();
                self.harness.adapter().protocol.compact_refusals.contains(&reply).then(|| reply.to_owned())
            })
        });
        // A streamed #123 must never attach #1 or #12.
        for entry in self.thread.entries.iter().skip(turn.from) {
            if let Entry::Agent(text) = entry {
                super::attached::mentions(&self.host, &self.id, &self.cwd, text);
            }
        }
        self.thread.turn_over();
        self.settle_running_tools(false);
        self.waiting.retain(|w| matches!(w.asker, Asker::Message));
        let thread_title = self
            .host
            .db
            .thread(&self.id)
            .map(|t| t.title)
            .unwrap_or_default();
        let result = match result {
            Err(why) => Err(compact_limit.unwrap_or(why)),
            Ok(value) if value["stopReason"] != "cancelled" => match compact_limit.or_else(|| self.thread.take_limit_reply()) {
                Some(limit) => Err(limit),
                None => Ok(value),
            },
            other => other,
        };
        // Codex streams the limit as the agent's reply before failing the turn with a generic error, and the error
        // itself may carry the limit words: check both and take the reply back either way.
        let result = result.map_err(|why| {
            let reply_limit = self.thread.take_limit_reply();
            match crate::harness::limits::usage_limit_message(&why).or(reply_limit) {
                Some(limit) => (limit, true),
                None => (why, false),
            }
        });
        let completed = result.as_ref().is_ok_and(|value| value["stopReason"] == "end_turn");
        // Recorded once the result is final, so a usage limit the agent replied with counts as a failure.
        if let Some(start) = started {
            super::intelligence::record(&self.host, &self.id, turn.from, start, result.as_ref().ok(), kind);
        }
        if let Some((reply, text)) = brief {
            let summary = text.trim().strip_prefix("HANDOFF:").map(str::trim).filter(|s| {
                completed && !s.is_empty() && text.len() < 24_000 && self.queue.is_empty()
            });
            let _ = reply.send(summary.map(str::to_owned));
        }
        let failure = match &result {
            _ if compact_failure.is_some() => compact_failure,
            Err((why, _)) => Some(why.clone()),
            Ok(value) if value["stopReason"] == "cancelled" => Some("it was stopped.".into()),
            Ok(value) if !completed => Some(format!("the agent stopped early ({}).", value["stopReason"].as_str().unwrap_or("no reason"))),
            Ok(_) => None,
        };
        if let Some(reply) = self.worker.take() {
            let outcome = match &failure {
                Some(why) => Err(why.clone()),
                None => super::intelligence::asymmetric::last_agent_reply(&self.thread.entries[turn.from..])
                    .ok_or_else(|| "The worker produced no reply.".to_owned()),
            };
            let _ = reply.send(outcome);
        }
        self.end_compaction(failure.as_deref());
        if !compacted
            && self.idle_due.is_none()
            && let Some(paused) = turn.paused_idle
            && self.cache_deadline.is_some()
        {
            self.idle_due = Some(paused.max(tokio::time::Instant::now()));
        }
        match result {
            Ok(value) => {
                let usage = value.get("usage").cloned();
                // A slash command that reached the model (a skill, say) refreshed the cache like a message.
                let prompted = turn.prompted || (matches!(self.thread.entries.get(turn.from), Some(Entry::User(_)))
                    && crate::harness::thread::TurnUsage::parse(&value["usage"]).is_some_and(|u| u.input_tokens > 0));
                let regular = completed && prompted && !compacted && !native_compacted && !automatic;
                if completed && (compacted || prompted) {
                    self.arm_cache(&value["usage"], regular);
                }
                if let Some(usage) = &usage
                    && let Some(turn_usage) = self.thread.record_usage(usage)
                {
                    let cost = usage["costUsd"]
                        .as_f64()
                        .or_else(|| usage.pointer("/cost/amount").and_then(Value::as_f64));
                    let model = self.thread.option("model").map(|o| o.current.clone());
                    self.host.db.add_usage_sample(
                        &self.id,
                        self.harness.key(),
                        model.as_deref(),
                        Tokens {
                            input: turn_usage.input_tokens,
                            output: turn_usage.output_tokens,
                            cached: turn_usage.cached_read_tokens,
                        },
                        cost,
                    );
                    // Added to the row's totals rather than read and written back, so a turn never undoes them.
                    self.host.db.add_usage(
                        &self.id,
                        turn_usage.input_tokens + turn_usage.output_tokens,
                        cost,
                    );
                    self.host.publish_row(&self.id);
                }
                let steer_restart = std::mem::take(&mut self.steer_restarting);
                let cancelled = value["stopReason"] == "cancelled";
                self.host.db.end_run(
                    turn.run,
                    if cancelled { "cancelled" } else { "completed" },
                    usage.as_ref(),
                    None,
                );
                self.spans = self.host.db.turn_spans(&self.id);
                // A brief m4code asked for and then stopped is not the user's turn to report,
                // and a steer-triggered cancel immediately resumes with the steered message.
                if cancelled && !steer_restart && !compacted && !automatic {
                    let at = self.thread.notice("Stopped.", false);
                    self.changed(at);
                }
                self.follow_native_worktree(turn.from).await;
                super::usage::refresh_after_turn(self.host.clone(), self.harness);
                self.save();
                // A queued message starts before the status is touched, so the session goes from one turn straight to
                // the next instead of reading idle, or finished, in between. (With a question still open, the queued
                // message may be its answer.)
                // Stop leaves unsent messages editable in the queue, including deferred steers; a steer-triggered
                // interrupt-restart immediately dispatches the steered prompt.
                if cancelled && !steer_restart && !self.queue.is_empty() {
                    set_queue_stopped(&self.host, &self.id, true);
                }
                if !cancelled || steer_restart {
                    Box::pin(self.send_next()).await;
                }
                if self.turn.is_some() {
                    return;
                }
                // A question answered by a later message is still open once the turn that asked it ends.
                self.set_status(
                    if self.waiting.is_empty() {
                        ThreadStatus::Idle
                    } else {
                        ThreadStatus::NeedsYou
                    },
                    None,
                );
                if !automatic && !cancelled && self.queue.is_empty() && self.waiting.is_empty() {
                    if value["stopReason"] == "end_turn"
                        && matches!(self.origins.get(&turn.from), Some(EntryOrigin::GithubCleanup))
                        && !self.thread.entries.iter().skip(turn.from + 1).any(|e| matches!(e, Entry::User(_)))
                        && self.host.settings().auto_archive_github
                        && self.host.db.advance_cleanup(&self.id, Some("running"), "ready")
                    {
                        if self.host.thread_is_viewed(&self.id) {
                            self.host.defer_github_automation(&self.id);
                        } else {
                            self.host.github_refresh.notify_one();
                        }
                    }
                    self.host.notify(
                        Some(&self.id),
                        &thread_title,
                        "Finished.",
                        NotifyKind::Finished,
                    );
                    if regular && turn.context_updated {
                        let settings = self.host.settings();
                        let threshold = settings.auto_compact_k.clamp(1, 10_000) * 1_000;
                        if let Some((used, _)) = self.thread.context
                            && settings.auto_compact && used >= threshold
                        {
                            self.compact_automatically(format!(
                                "it reached {}k tokens, past the Auto-compact limit of {}k",
                                used / 1_000,
                                threshold / 1_000,
                            )).await;
                        }
                    }
                }
            }
            Err((why, limited)) => {
                let steer_restart = std::mem::take(&mut self.steer_restarting);
                self.host.db.end_run(
                    turn.run,
                    if steer_restart && !limited { "cancelled" } else { "failed" },
                    None,
                    if steer_restart && !limited {
                        None
                    } else {
                        Some((if limited { "usage_limit" } else { "error" }, &why))
                    },
                );
                self.spans = self.host.db.turn_spans(&self.id);
                if steer_restart && !limited {
                    self.save();
                    Box::pin(self.send_next()).await;
                    if self.turn.is_none() {
                        self.set_status(
                            if self.waiting.is_empty() {
                                ThreadStatus::Idle
                            } else {
                                ThreadStatus::NeedsYou
                            },
                            None,
                        );
                    }
                    return;
                }
                if automatic {
                    self.save();
                    Box::pin(self.send_next()).await;
                    if self.turn.is_none() {
                        self.set_status(ThreadStatus::Idle, None);
                    }
                    return;
                }
                if limited {
                    // The status strip above the composer shows the limit; keep the transcript free of a duplicate
                    // notice, while still flushing any truncation from `take_limit_reply`.
                    self.changed(self.thread.entries.len());
                    self.set_status(ThreadStatus::Limited, Some(why.clone()));
                    let resumes = matches!(self.host.settings().limit_policy, crate::protocol::LimitPolicy::AutoResume)
                        && self.host.db.thread(&self.id).is_some_and(|row| !row.is_subagent());
                    let body = if resumes {
                        format!("{} The turn carries on by itself once the usage window resets.", why.trim())
                    } else {
                        why.clone()
                    };
                    self.host.notify(Some(&self.id), &thread_title, &body, NotifyKind::Limited);
                    self.host.on_limited(&self.id, turn.ordinal);
                    super::usage::refresh_after_turn(self.host.clone(), self.harness);
                    return;
                }
                // The compaction notice already gives the reason.
                if !compacted {
                    let at = self.thread.notice(why.clone(), true);
                    self.changed(at);
                }
                self.set_status(ThreadStatus::Failed, Some(why.clone()));
                self.host
                    .notify(Some(&self.id), &thread_title, &why, NotifyKind::Failed);
            }
        }
    }

    /// While a turn is running, check both the 90% runway cutoff and earlier usage pacing.
    /// Both share the `notify_model_on_limit` setting and emit a subtle one-line timeline notice.
    async fn nudge_usage(&mut self) {
        if self.turn.is_none() || self.holding() || !self.can_steer() {
            return;
        }
        let settings = self.host.settings();
        if !settings.notify_model_on_limit {
            return;
        }
        let model = self.thread.option("model").map(|o| o.current.clone());
        let usage = crate::host::usage::limits_for(&self.host, self.harness, model.as_deref());
        let cached = &self.thread.cache_usage;
        let cumulative = cached.input_tokens.saturating_add(cached.output_tokens);
        let handoff = matches!(
            settings.limit_policy,
            crate::protocol::LimitPolicy::Handoff { .. }
        );
        if let Some(nudge) = self.runway.observe(&usage, cumulative, handoff, now_ms()) {
            let at = self.thread.notice(
                format!(
                    "Approaching the {} usage limit ({}%) — told the agent.",
                    nudge.window_label, nudge.percent_used
                ),
                false,
            );
            self.changed(at);
            let message = QueuedMessage {
                id: uuid::Uuid::now_v7().to_string(),
                text: nudge.message,
                attachments: vec![],
                created_at: now_ms(),
                origin: None,
            };
            // Don't cancel a running turn just for a usage nudge on an interrupt-restart adapter.
            let steer = self.live_steering != LiveSteering::InterruptRestart;
            self.on_command(Command::Send(message, steer)).await;
            return;
        }
        if let Some(nudge) = self.evaluate_usage_pace()
            && self.deliver_hidden_nudge(nudge.message.clone(), Some(nudge.notice.clone())).await
        {
            self.pace_tracker.commit(&nudge);
        }
    }

    /// Evaluate whether this session currently warrants a usage-pace notice without consuming its tier.
    fn evaluate_usage_pace(&mut self) -> Option<crate::harness::limits::PaceNudge> {
        if self.brief.is_some() || self.worker.is_some() || self.compaction.is_some() {
            return None;
        }
        let settings = self.host.settings();
        if !settings.notify_model_on_limit {
            return None;
        }
        let thread = self.host.db.thread(&self.id)?;
        if thread.is_subagent() {
            return None;
        }
        let now = now_ms();
        let model = self.thread.option("model").map(|o| o.current.clone()).or(thread.model);
        let current_windows = super::usage::pace_windows_for(&self.host, self.harness, model.as_deref());
        if current_windows.is_empty() {
            return None;
        }
        let subagents_enabled = !settings.m4code_tools_off.contains(&crate::mcp::Feature::Sessions)
            && !self.harness.adapter().mcp_off.contains(&"spawn_subagent");
        let peer_targets = if subagents_enabled {
            super::usage::peer_subagent_usage(&self.host, self.harness, now)
        } else {
            Vec::new()
        };
        let auto_effort = self.host.db.thread_meta(&self.id)["autoEffort"] == true;
        self.pace_tracker.evaluate(
            self.harness.name(),
            &current_windows,
            &peer_targets,
            auto_effort,
            now,
        )
    }

    async fn maybe_nudge_advisor(&mut self, at: usize) {
        if self.turn.is_none()
            || self.holding()
            || self.brief.is_some()
            || self.worker.is_some()
            || self.compaction.is_some()
        {
            return;
        }
        let Some(Entry::Tool(call)) = self.thread.entries.get(at) else {
            return;
        };
        match self.advisor_monitor.observe(call) {
            super::intelligence::asymmetric::MonitorOutcome::None => {}
            super::intelligence::asymmetric::MonitorOutcome::Advised => {
                self.pending_advisor_nudge = None;
            }
            super::intelligence::asymmetric::MonitorOutcome::Nudge(reason) => {
                let Some(thread) = self.host.db.thread(&self.id) else {
                    return;
                };
                if thread.is_subagent()
                    || self.host.settings().m4code_tools_off.contains(&crate::mcp::Feature::Sessions)
                    || !super::intelligence::asymmetric::can_advise(&self.host, &thread)
                {
                    return;
                }
                self.advisor_monitor.note_nudged();
                let text = super::intelligence::asymmetric::advisor_nudge_prompt(reason);
                let notice = match reason {
                    super::intelligence::asymmetric::NudgeReason::MultipleFailures(count) => {
                        format!("Nudged the agent to consult the advisor ({count} consecutive tool failures).")
                    }
                    super::intelligence::asymmetric::NudgeReason::Loop => {
                        "Nudged the agent to consult the advisor (repeating tool calls).".to_owned()
                    }
                };
                if !self.deliver_hidden_nudge(text.clone(), Some(notice.clone())).await {
                    self.pending_advisor_nudge = Some(PendingAdvisorNudge { prompt: text, notice });
                }
            }
        }
    }

    /// Try to inject an automated `[m4code notice]` / `[m4code usage notice]` mid-turn via `_session/steering`.
    /// Only emits the compact one-line timeline `Entry::Notice` and returns `true` when the adapter confirms
    /// `outcome == "injected"`. Adapters without dedicated `_session/steering` (including `LiveSteering::Prompt`,
    /// where a concurrent `session/prompt` would race the active turn's generation) return `false` so the caller
    /// defers cleanly to the next prompt without touching the running turn.
    async fn deliver_hidden_nudge(&mut self, text: String, notice: Option<String>) -> bool {
        if !self.can_steer() || self.live_steering != LiveSteering::SessionSteering || self.turn.is_none() {
            return false;
        }
        let (Some(connection), Some(sid)) = (self.connection.clone(), self.session_id.clone()) else {
            return false;
        };
        let prompt = vec![json!({"type": "text", "text": text})];
        let req = connection.request(
            "_session/steering",
            json!({
                "sessionId": sid,
                "prompt": prompt,
                "_meta": {"steering": {"idleBehavior": "promptRequired"}}
            }),
        );
        match tokio::time::timeout(Duration::from_secs(5), req).await {
            Ok(Ok(result)) if result["outcome"] == "injected" => {
                self.thread.expect_echo(text);
                if let Some(notice) = notice {
                    let at = self.thread.notice(notice, false);
                    self.changed(at);
                }
                true
            }
            _ => false,
        }
    }

    fn settle_running_tools(&mut self, include_background: bool) {
        self.pending_stops.clear();
        let mut first = None;
        for (at, entry) in self.thread.entries.iter_mut().enumerate() {
            if let Entry::Tool(call) = entry
                && (include_background || !call.background)
                && matches!(call.status, ToolStatus::Pending | ToolStatus::Running)
            {
                call.status = ToolStatus::Ended;
                first.get_or_insert(at);
            }
        }
        if let Some(at) = first {
            for (index, entry) in self.thread.entries.iter().enumerate().skip(at) {
                if matches!(entry, Entry::Tool(_)) && index < self.published_len {
                    self.pub_dirty.insert(index);
                }
            }
            self.schedule_publish();
            self.dirty = Some(self.dirty.map_or(at, |d| d.min(at)));
        }
        let cwd = self.cwd.to_string_lossy().into_owned();
        for child in self.native_subagents.values_mut() {
            if child.background && !include_background {
                continue;
            }
            let mut child_first = None;
            for (at, entry) in child.thread.entries.iter_mut().enumerate() {
                if let Entry::Tool(call) = entry
                    && matches!(call.status, ToolStatus::Pending | ToolStatus::Running)
                {
                    call.status = ToolStatus::Ended;
                    child_first.get_or_insert(at);
                }
            }
            if let Some(at) = child_first {
                for (index, entry) in child.thread.entries.iter().enumerate().skip(at) {
                    if matches!(entry, Entry::Tool(_)) && index < child.published_len {
                        child.pub_dirty.insert(index);
                    }
                }
                child.dirty = Some(child.dirty.map_or(at, |d| d.min(at)));
            }
            if matches!(child.status, ThreadStatus::Starting | ThreadStatus::Working) {
                child.status = ThreadStatus::Closed;
                self.host.db.set_status(&child.thread_id, ThreadStatus::Closed, Some("Stopped"), false);
                self.host.set_current_step(&child.thread_id, None);
                self.host.publish_row(&child.thread_id);
            }
        }
        let _ = cwd;
    }

    fn ensure_native_subagent(&mut self, call_id: &str, title: Option<&str>, model: Option<&str>) -> String {
        if let Some(existing) = self.native_subagents.get(call_id) {
            return existing.thread_id.clone();
        }
        let parent = self.host.db.thread(&self.id);
        let thread_id = uuid::Uuid::now_v7().to_string();
        let now = now_ms();
        let summary = crate::protocol::ThreadSummary {
            id: thread_id.clone(),
            project_id: parent.as_ref().and_then(|p| p.project_id.clone()),
            cwd: self.cwd.to_string_lossy().into_owned(),
            title: title
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .unwrap_or("Subagent")
                .chars()
                .take(120)
                .collect(),
            harness: self.harness,
            model: model
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .map(String::from)
                .or_else(|| parent.as_ref().and_then(|p| p.model.clone())),
            effort: parent.as_ref().and_then(|p| p.effort.clone()),
            permission: parent.as_ref().and_then(|p| p.permission),
            status: ThreadStatus::Working,
            created_at: now,
            last_activity: now,
            parent_id: Some(self.id.clone()),
            side: false,
            worktree: parent.as_ref().and_then(|p| p.worktree.clone()),
            native: true,
            ..Default::default()
        };
        let _ = self.host.db.insert_thread(&summary);
        let notice_title = summary.title.clone();
        self.host.publish(Event::Thread {
            seq: self.host.next_seq(),
            thread: summary,
        });
        let notice_at = self.thread.subagent_notice(
            format!("Spawned subagent {notice_title} ({}).", self.harness.name()),
            thread_id.clone(),
        );
        self.changed(notice_at);
        self.native_subagents.insert(
            call_id.to_string(),
            NativeSubagent {
                thread_id: thread_id.clone(),
                thread: Thread::default(),
                status: ThreadStatus::Working,
                dirty: None,
                pub_dirty: BTreeSet::new(),
                published_len: 0,
                background: false,
                external_id: None,
            },
        );
        thread_id
    }

    fn apply_native_subagent_update(&mut self, call_id: &str, update: &Value) {
        let title = update.pointer("/_meta/m4code/subagentTitle").and_then(Value::as_str);
        self.ensure_native_subagent(call_id, title, None);
        if let Some(child) = self.native_subagents.get_mut(call_id)
            && let Some(at) = child.thread.apply(update)
        {
            super::attached::observe(&self.host, &child.thread_id, &self.cwd, child.thread.entries.get(at));
            if at < child.published_len {
                child.pub_dirty.insert(at);
            }
            child.dirty = Some(child.dirty.map_or(at, |d| d.min(at)));
            self.schedule_publish();
        }
    }

    /// Routes an ACP `session/update` addressed directly to a native child session (ACP subagent sessions contract,
    /// e.g. `codex-acp` when `clientCapabilities.subagents` is negotiated).
    fn on_native_subagent_session_update(&mut self, child_sid: &str, mut update: Value) {
        let protocol = &self.harness.adapter().protocol;
        if (protocol.ignore_update)(&update) {
            return;
        }
        (protocol.rewrite_update)(&mut update);
        match update["sessionUpdate"].as_str() {
            Some("subagent_update") => self.apply_acp_subagent_update(&update),
            Some("session_message") => self.apply_acp_session_message(child_sid, &update),
            Some("config_option_update") => {
                let Some(child_id) = self.native_subagents.get(child_sid).map(|c| c.thread_id.clone()) else {
                    return;
                };
                let mut model = None;
                let mut effort = None;
                if let Some(options) = update["configOptions"].as_array() {
                    for opt in options {
                        let value = opt["currentValue"].as_str().map(str::trim).filter(|v| !v.is_empty());
                        match (opt["category"].as_str(), opt["id"].as_str()) {
                            (Some("model"), _) | (_, Some("model")) => model = value,
                            (Some("thought_level"), _) | (_, Some("reasoning_effort" | "effort")) => effort = value,
                            _ => {}
                        }
                    }
                }
                if model.is_some() || effort.is_some() {
                    self.host.db.set_options(&child_id, model, effort, None);
                    self.host.publish_row(&child_id);
                }
            }
            Some("session_info_update") => {
                if let Some(title) = update["title"].as_str().map(str::trim).filter(|t| !t.is_empty())
                    && let Some(child_id) = self.native_subagents.get(child_sid).map(|c| c.thread_id.clone())
                {
                    let short: String = title.chars().take(120).collect();
                    if self.host.db.set_title(&child_id, &short) {
                        self.host.publish_row(&child_id);
                    }
                }
            }
            _ => self.apply_native_subagent_update(child_sid, &update),
        }
    }

    /// Projects a standard ACP `subagent_update` (announced on the root or an intermediate child session) into a
    /// native child thread so it appears in the right sidebar with live state.
    fn apply_acp_subagent_update(&mut self, update: &Value) {
        let Some(child_sid) = update["sessionId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let title = update["title"]
            .as_str()
            .or_else(|| update["description"].as_str())
            .map(str::trim)
            .filter(|t| !t.is_empty());
        let child_id = self.ensure_native_subagent(child_sid, title, None);
        if let Some(title) = title {
            let short: String = title.chars().take(120).collect();
            if self.host.db.set_title(&child_id, &short) {
                self.host.publish_row(&child_id);
            }
        }
        let state_obj = &update["state"];
        let Some(state) = state_obj["state"].as_str() else {
            // An announcement without a `state` keeps the child alive across parent turns until state arrives.
            if let Some(child) = self.native_subagents.get_mut(child_sid) {
                child.background = true;
            }
            return;
        };
        let stop_reason = state_obj["stopReason"].as_str();
        let error_msg = state_obj
            .pointer("/error/message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (new_status, reason): (ThreadStatus, Option<&str>) = match state {
            "running" => (ThreadStatus::Working, None),
            "requires_action" => (ThreadStatus::NeedsYou, None),
            "idle" => match stop_reason {
                Some("error") => (ThreadStatus::Failed, error_msg.or(Some("Subagent failed."))),
                Some(r @ ("refusal" | "max_tokens" | "max_turn_requests")) => {
                    (ThreadStatus::Failed, error_msg.or(Some(r)))
                }
                Some("cancelled") => (ThreadStatus::Closed, Some("Stopped")),
                _ => (ThreadStatus::Idle, None),
            },
            "unknown" => (ThreadStatus::Closed, None),
            _ => return,
        };
        let mut status_changed = false;
        if let Some(child) = self.native_subagents.get_mut(child_sid) {
            child.background = matches!(new_status, ThreadStatus::Working | ThreadStatus::NeedsYou);
            if child.status != new_status {
                child.status = new_status;
                status_changed = true;
            }
        }
        if status_changed {
            self.host.db.set_status(&child_id, new_status, reason, false);
            if !matches!(new_status, ThreadStatus::Starting | ThreadStatus::Working) {
                self.host.set_current_step(&child_id, None);
            }
            self.host.publish_row(&child_id);
        }
    }

    /// Records an incoming ACP `session_message` addressed to a native child session as a user prompt entry.
    fn apply_acp_session_message(&mut self, child_sid: &str, update: &Value) {
        let sender = update["senderSessionId"].as_str();
        let recipient = update["recipientSessionId"].as_str();
        if sender == Some(child_sid) || recipient.is_some_and(|r| r != child_sid) {
            return;
        }
        let prompt = update["content"]
            .as_array()
            .map(|blocks| {
                blocks
                    .iter()
                    .filter(|b| b["type"].as_str() == Some("text"))
                    .filter_map(|b| b["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        let prompt = prompt.trim();
        if prompt.is_empty() {
            return;
        }
        if let Some(child) = self.native_subagents.get_mut(child_sid) {
            let idx = child.thread.entries.len();
            child.thread.entries.push(Entry::User(prompt.to_string()));
            child.dirty = Some(child.dirty.map_or(idx, |d| d.min(idx)));
            self.schedule_publish();
        }
    }

    /// `agy acp` forwards concurrent child tool calls onto the root session with
    /// `toolCallId = "<childConversationId>:<toolCallId>"`. Matches the prefix to a tracked child's `external_id`.
    fn antigravity_forwarded_subagent_call(&self, update: &Value) -> Option<String> {
        let (prefix, rest) = update["toolCallId"].as_str()?.split_once(':')?;
        if prefix.is_empty() || rest.is_empty() {
            return None;
        }
        self.native_subagents
            .iter()
            .find(|(_, child)| child.external_id.as_deref() == Some(prefix))
            .map(|(call_id, _)| call_id.clone())
    }

    fn sync_native_subagent_call(&mut self, at: usize, update: &Value) {
        let Some(Entry::Tool(call)) = self.thread.entries.get(at) else { return };
        let call_id = call.id.clone();
        let title = call.title.clone();
        let subagent_label = call.subagent.clone();
        let status = call.status;
        let background = call.background;
        let result_text = {
            let mut parts: Vec<String> = call
                .content
                .iter()
                .filter_map(|c| match c {
                    crate::harness::thread::ToolContent::Text(t) if !t.trim().is_empty() => Some(t.clone()),
                    _ => None,
                })
                .collect();
            if parts.is_empty()
                && let Some(out) = call.details.output.as_deref().filter(|t| !t.trim().is_empty())
            {
                parts.push(out.to_string());
            }
            parts.join("\n\n")
        };
        let raw_input = &update["rawInput"];
        let prompt = raw_input["prompt"]
            .as_str()
            .or_else(|| raw_input["Prompt"].as_str())
            .or_else(|| raw_input["brief"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let model = raw_input["model"].as_str();
        let generic_title = matches!(
            title.as_str(),
            "" | "Agent"
                | "Task"
                | "spawnAgent"
                | "Subagent"
                | "invoke_subagent"
                | "Run invoke_subagent"
                | "Running invoke_subagent"
                | "Run invoke_subagent?"
                | "start_subagent"
                | "Run start_subagent"
                | "Running start_subagent"
                | "Run start_subagent?"
        );
        let display_title = if !generic_title {
            Some(title.as_str())
        } else {
            subagent_label.as_deref()
        };

        let child_id = self.ensure_native_subagent(&call_id, display_title, model);
        if let Some(Entry::Tool(call)) = self.thread.entries.get_mut(at)
            && call.child_thread_id.as_deref() != Some(child_id.as_str())
        {
            call.child_thread_id = Some(child_id.clone());
            self.changed(at);
        }

        if let Some(display_title) = display_title.filter(|t| !t.trim().is_empty()) {
            let short: String = display_title.trim().chars().take(120).collect();
            if self.host.db.set_title(&child_id, &short) {
                self.host.publish_row(&child_id);
            }
        }

        let spawned_external_id = (self.harness == Harness::Antigravity && status == ToolStatus::Done)
            .then(|| crate::harness::antigravity::spawned_subagent_id(&result_text))
            .flatten();
        let is_async_launch = spawned_external_id.is_some();
        if is_async_launch
            && let Some(Entry::Tool(call)) = self.thread.entries.get_mut(at)
        {
            call.background = true;
            call.status = ToolStatus::Running;
            self.changed(at);
        }

        let new_status = if is_async_launch {
            ThreadStatus::Working
        } else {
            match status {
                ToolStatus::Pending | ToolStatus::Running => ThreadStatus::Working,
                ToolStatus::Done => ThreadStatus::Idle,
                ToolStatus::Failed => ThreadStatus::Failed,
                ToolStatus::Ended => ThreadStatus::Closed,
            }
        };
        let mut status_changed = false;
        let mut schedule = false;
        if let Some(child) = self.native_subagents.get_mut(&call_id) {
            child.background = background || is_async_launch || child.background;
            if let Some(ext) = spawned_external_id {
                child.external_id = Some(ext);
            }
            if child.thread.entries.is_empty()
                && let Some(prompt) = prompt
            {
                child.thread.entries.push(Entry::User(prompt));
                child.dirty = Some(0);
                schedule = true;
            }
            if !is_async_launch && matches!(status, ToolStatus::Done | ToolStatus::Failed) && !result_text.is_empty() {
                let has_agent_reply = child.thread.entries.iter().any(|e| matches!(e, Entry::Agent(t) if !t.trim().is_empty()));
                if !has_agent_reply {
                    let entry = if status == ToolStatus::Failed {
                        Entry::notice(result_text, true)
                    } else {
                        Entry::Agent(result_text)
                    };
                    let idx = child.thread.entries.len();
                    child.thread.entries.push(entry);
                    child.dirty = Some(child.dirty.map_or(idx, |d| d.min(idx)));
                    schedule = true;
                }
            }
            if child.status != new_status {
                child.status = new_status;
                status_changed = true;
            }
        }
        if schedule {
            self.schedule_publish();
        }
        if status_changed {
            let reason = (new_status == ThreadStatus::Closed).then_some("Stopped");
            self.host.db.set_status(&child_id, new_status, reason, false);
            if !matches!(new_status, ThreadStatus::Starting | ThreadStatus::Working) {
                self.host.set_current_step(&child_id, None);
            }
            self.host.publish_row(&child_id);
        }
    }

    /// Settles running Antigravity background native subagents when a `manage_subagents` kill/kill_all call runs,
    /// when a stop-all notice arrives, or when a message with `sender=<conversationId>` reports back.
    fn settle_antigravity_subagents(&mut self, update: &Value) {
        let mut to_settle: Vec<(String, ThreadStatus, ToolStatus)> = Vec::new();
        // ACP may send the arguments and the result separately. A failed stop leaves the child running.
        let mut completed = None;
        if let Some(id) = update["toolCallId"].as_str()
            && let Some(call) = self.thread.tool(id)
        {
            if matches!(
                call.title.as_str(),
                "manage_subagents" | "Run manage_subagents" | "Running manage_subagents" | "Run manage_subagents?"
            ) && matches!(update["rawInput"]["Action"].as_str(), Some("kill" | "kill_all"))
            {
                self.pending_stops.insert(id.to_string(), update["rawInput"].clone());
            }
            match call.status {
                ToolStatus::Done => completed = self.pending_stops.remove(id),
                ToolStatus::Failed | ToolStatus::Ended => { self.pending_stops.remove(id); }
                _ => {}
            }
        }
        let input = completed.as_ref().unwrap_or(&Value::Null);
        let action = input["Action"].as_str();
        let kill_all = action == Some("kill_all");
        let killed_ids: Vec<&str> = if action == Some("kill") {
            input
                .get("ConversationIds")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let mut texts: Vec<&str> = Vec::new();
        if let Some(t) = update.pointer("/content/text").and_then(Value::as_str) {
            texts.push(t);
        }
        if let Some(t) = update.get("rawOutput").and_then(Value::as_str) {
            texts.push(t);
        }
        if let Some(arr) = update.get("content").and_then(Value::as_array) {
            for item in arr {
                if let Some(t) = item.pointer("/content/text").and_then(Value::as_str) {
                    texts.push(t);
                }
            }
        }
        let stopped_all = kill_all
            || texts
                .iter()
                .any(|t| t.contains("All your subagents and background tasks have been stopped"));

        for (call_id, child) in &self.native_subagents {
            if !matches!(child.status, ThreadStatus::Starting | ThreadStatus::Working) {
                continue;
            }
            let Some(ext_id) = child.external_id.as_deref() else {
                continue;
            };
            if stopped_all || killed_ids.contains(&ext_id) {
                to_settle.push((call_id.clone(), ThreadStatus::Closed, ToolStatus::Ended));
                continue;
            }
            let needle = format!("sender={ext_id}");
            if texts.iter().any(|t| t.split_whitespace().any(|word| word == needle)) {
                to_settle.push((call_id.clone(), ThreadStatus::Idle, ToolStatus::Done));
            }
        }

        for (call_id, thread_status, tool_status) in to_settle {
            if let Some(child) = self.native_subagents.get_mut(&call_id) {
                child.status = thread_status;
                child.background = false;
                let child_id = child.thread_id.clone();
                let reason = (thread_status == ThreadStatus::Closed).then_some("Stopped");
                self.host.db.set_status(&child_id, thread_status, reason, false);
                self.host.set_current_step(&child_id, None);
                self.host.publish_row(&child_id);
            }
            if let Some(at) = self
                .thread
                .entries
                .iter()
                .position(|e| matches!(e, Entry::Tool(call) if call.id == call_id))
                && let Some(Entry::Tool(call)) = self.thread.entries.get_mut(at)
            {
                call.status = tool_status;
                call.background = false;
                self.changed(at);
            }
        }
    }

    fn ended(&mut self, why: Option<String>) {
        tracing::info!(thread = %self.id, harness = self.harness.key(), why = why.as_deref().unwrap_or("exited cleanly"), "agent ended");
        self.connection = None;
        // The connection cannot come back, so the actor stops once this is handled: the next send starts a fresh actor
        // that reopens the stored session.
        self.end_compaction(Some("the agent stopped."));
        self.idle_due = None;
        self.set_cache_deadline(None);
        self.finished = true;
        let had_turn = if let Some(turn) = self.turn.take() {
            self.host.db.end_run(
                turn.run,
                "failed",
                None,
                Some(("exited", why.as_deref().unwrap_or("the agent stopped"))),
            );
            self.spans = self.host.db.turn_spans(&self.id);
            true
        } else {
            false
        };
        self.turn_started_at = None;
        self.waiting.clear();
        self.settle_running_tools(true);
        // Some adapters exit right after reporting a limit. Keep the pending resume and its deadline.
        if self.host.db.thread(&self.id).is_some_and(|thread| thread.status == ThreadStatus::Limited) {
            self.save();
            return;
        }
        match why {
            Some(why) => {
                let at = self.thread.notice(why.clone(), true);
                self.changed(at);
                self.fail(why);
            }
            None => self.set_status(ThreadStatus::Closed, had_turn.then(|| "Stopped".into())),
        }
        self.save();
    }

    fn fail(&mut self, why: String) {
        tracing::warn!(thread = %self.id, harness = self.harness.key(), %why, "session failed");
        let title = self
            .host
            .db
            .thread(&self.id)
            .map(|t| t.title)
            .unwrap_or_default();
        self.set_status(ThreadStatus::Failed, Some(why.clone()));
        self.host
            .notify(Some(&self.id), &title, &why, NotifyKind::Failed);
    }

    // ---- publishing ---------------------------------------------------------------------------------------------

    /// Entry `at` changed: mark it for the next publish and the next save. Nothing in `Thread` moves a row once it is
    /// placed, so only the row that changed, and any appended after the last publish, go out again.
    fn changed(&mut self, at: usize) {
        if at < self.published_len {
            self.pub_dirty.insert(at);
        }
        self.schedule_publish();
        self.dirty = Some(self.dirty.map_or(at, |d| d.min(at)));
        self.active = true;
    }

    fn schedule_publish(&mut self) {
        self.publish_due
            .get_or_insert_with(|| tokio::time::Instant::now() + PUBLISH_INTERVAL);
    }

    /// Send what changed since the last publish: a cut if rows were taken back, each changed row once, then the rows
    /// added since. Everything that tells subscribers about the thread itself (state, status, the row) calls this
    /// first, so they never hear that a turn ended before they have its last words.
    fn flush_publish(&mut self) {
        self.publish_due = None;
        let len = self.thread.entries.len();
        if len < self.published_len {
            self.host.publish_thread(
                Event::Truncate {
                    thread_id: self.id.clone(),
                    len: len as u32,
                },
                &self.id,
            );
            self.published_len = len;
        }
        for index in std::mem::take(&mut self.pub_dirty) {
            if index < self.published_len {
                self.publish_entry(index);
            }
        }
        for index in self.published_len..len {
            self.publish_entry(index);
        }
        self.published_len = len;
        let step = current_step_of(&self.thread.entries, &self.cwd.to_string_lossy(), self.turn.is_some());
        self.host.set_current_step(&self.id, step);
        self.flush_native_subagents();
    }

    fn flush_native_subagents(&mut self) {
        let cwd = self.cwd.to_string_lossy().into_owned();
        for child in self.native_subagents.values_mut() {
            let len = child.thread.entries.len();
            if len == child.published_len && child.pub_dirty.is_empty() {
                continue;
            }
            if len < child.published_len {
                self.host.publish_thread(
                    Event::Truncate {
                        thread_id: child.thread_id.clone(),
                        len: len as u32,
                    },
                    &child.thread_id,
                );
                child.published_len = len;
            }
            for index in std::mem::take(&mut child.pub_dirty) {
                if index < child.published_len
                    && let Some(entry) = child.thread.entries.get(index)
                {
                    self.host.publish_thread(
                        Event::Entry {
                            thread_id: child.thread_id.clone(),
                            index: index as u32,
                            entry: entry.clone(),
                            origin: None,
                        },
                        &child.thread_id,
                    );
                }
            }
            for index in child.published_len..len {
                if let Some(entry) = child.thread.entries.get(index) {
                    self.host.publish_thread(
                        Event::Entry {
                            thread_id: child.thread_id.clone(),
                            index: index as u32,
                            entry: entry.clone(),
                            origin: None,
                        },
                        &child.thread_id,
                    );
                }
            }
            child.published_len = len;
            let working = matches!(child.status, ThreadStatus::Starting | ThreadStatus::Working);
            let step = current_step_of(&child.thread.entries, &cwd, working);
            self.host.set_current_step(&child.thread_id, step);
        }
    }

    /// A user message joins the conversation, saying how it arrived when that was not the composer's usual send.
    /// `expected_echo` suppresses any matching `user_message_chunk` the agent echoes back during the turn.
    fn sent(&mut self, text: String, origin: Option<EntryOrigin>, expected_echo: Option<String>) -> Option<usize> {
        let at = self.thread.sent(text)?;
        if let Some(echo) = expected_echo {
            self.thread.expect_echo(echo);
        }
        match origin {
            Some(origin) => self.origins.insert(at, origin),
            None => self.origins.remove(&at),
        };
        self.changed(at);
        Some(at)
    }

    fn publish_entry(&self, index: usize) {
        if let Some(entry) = self.thread.entries.get(index) {
            let origin = self.origins.get(&index).cloned();
            self.host.publish_thread(
                Event::Entry {
                    thread_id: self.id.clone(),
                    index: index as u32,
                    entry: entry.clone(),
                    origin,
                },
                &self.id,
            );
        }
    }

    fn save(&mut self) {
        self.touch_activity();
        if let Some(from) = self.dirty.take() {
            let changed: Vec<_> = self.thread.entries.iter().enumerate().skip(from).collect();
            self.host.db.save_entries_with_origins(
                &self.id,
                &changed,
                self.thread.entries.len(),
                &self.origins,
            );
        }
        let empty_origins = BTreeMap::new();
        for child in self.native_subagents.values_mut() {
            let Some(from) = child.dirty.take() else { continue };
            let changed: Vec<_> = child.thread.entries.iter().enumerate().skip(from).collect();
            self.host.db.save_entries_with_origins(
                &child.thread_id,
                &changed,
                child.thread.entries.len(),
                &empty_origins,
            );
            self.host.db.touch_activity(&child.thread_id, now_ms());
        }
    }

    /// The row's `last_activity`, written at most once a save rather than once a chunk.
    fn touch_activity(&mut self) {
        if std::mem::take(&mut self.active) {
            self.host.db.touch_activity(&self.id, now_ms());
        }
    }

    fn state(&self) -> ThreadState {
        ThreadState {
            plan: self.thread.plan.clone(),
            commands: self.thread.commands.clone(),
            config: self.thread.config.clone(),
            modes: self.thread.modes.clone(),
            mode: self.thread.mode.clone(),
            cache_usage: self.thread.cache_usage,
            pending: self.waiting.iter().map(|w| w.shown.clone()).collect(),
            queued: self.queue.iter().cloned().collect(),
            turn_started_at: self.turn_started_at,
            cache_expired: self.cache_deadline.filter(|&at| now_ms() >= at).map(|_| true),
            cold_pivot: {
                let expired = self.cache_deadline.is_some_and(|at| now_ms() >= at);
                let tokens = self.thread.context.map_or(0, |(used, _)| used);
                (expired && tokens >= super::intelligence::COLD_PIVOT_TOKENS).then_some(true)
            },
            checkpoints: self.checkpoints.clone(),
            turns: self.spans.clone(),
            config_errors: self.config_errors.clone(),
            attached_github: self.host.db.attached_github(&self.id),
            linked_sessions: self.host.db.linked_sessions(&self.id),
        }
    }

    fn publish_state(&mut self) {
        let state = self.state();
        if self.last_state.as_ref() != Some(&state) {
            self.flush_publish();
            self.host.set_live_state(&self.id, state.clone());
            self.host.publish_thread(
                Event::State {
                    thread_id: self.id.clone(),
                    state: state.clone(),
                },
                &self.id,
            );
            self.last_state = Some(state);
        }
    }

    fn set_status(&mut self, status: ThreadStatus, reason: Option<String>) {
        // The entries first, so a turn is never shown as over ahead of its last words (a notification follows most
        // status changes), and the row second, with its activity current.
        self.flush_publish();
        let Some(summary) = self.host.db.thread(&self.id) else {
            return;
        };
        if summary.status == status && summary.status_reason == reason {
            return;
        }
        self.touch_activity();
        // Status and why only: the row's other columns belong to whoever else writes them.
        self.host.db.set_status(
            &self.id,
            status,
            reason.as_deref(),
            status == ThreadStatus::Working && self.compaction.is_none(),
        );
        if status != ThreadStatus::Working && status != ThreadStatus::Starting {
            self.host.set_current_step(&self.id, None);
        }
        self.host.publish_row(&self.id);
    }

    fn set_cache_deadline(&mut self, deadline: Option<i64>) {
        self.cache_deadline = deadline;
        self.host.set_cache_deadline(&self.id, deadline);
    }

    fn take_scout_pack(&self) -> Option<String> {
        let pack = self.host.db.update_thread_meta(&self.id, |meta| meta.as_object_mut()?.remove("autoScoutPack"))?;
        pack.as_str().map(str::to_owned)
    }

    fn shutdown(&mut self, stop_reason: Option<String>) {
        self.end_compaction(Some("the agent stopped."));
        self.idle_due = None;
        self.set_cache_deadline(None);
        self.interrupt();
        self.flush_publish();
        self.save();
        if let Some(c) = self.connection.take() {
            c.terminate();
        }
        let had_turn = if let Some(turn) = self.turn.take() {
            self.host.db.end_run(turn.run, "cancelled", None, None);
            true
        } else {
            false
        };
        self.turn_started_at = None;
        self.host.set_current_step(&self.id, None);
        // A thread whose agent exited, or never started, keeps that status: closing it would hide why it stopped.
        let kept = self
            .host
            .db
            .thread(&self.id)
            .is_some_and(|t| matches!(t.status, ThreadStatus::Failed | ThreadStatus::Limited));
        if !kept {
            self.set_status(
                ThreadStatus::Closed,
                stop_reason.or_else(|| had_turn.then(|| "Stopped".into())),
            );
        }
    }

    /// Keep what was still in the channel when the actor stopped: a message sent at the moment of a stop belongs in the
    /// store's queue, where the next actor picks it up, not in a channel that is about to be dropped.
    /// Returns whether a message was among them.
    fn drain_commands(&mut self, commands: &mut mpsc::UnboundedReceiver<Command>) -> bool {
        let mut handed = false;
        while let Ok(command) = commands.try_recv() {
            handed |= self.keep_command(command);
        }
        handed
    }

    /// Keep what a command this actor will not run asked of the queue. Returns whether it was a message.
    fn keep_command(&mut self, command: Command) -> bool {
        match command {
            Command::Send(message, _) if matches!(message.origin, Some(EntryOrigin::GithubCleanup)) => {}
            Command::Send(message, _) => {
                self.host.db.enqueue(&self.id, &message);
                set_queue_stopped(&self.host, &self.id, false);
                return true;
            }
            Command::ReportLive { message, .. } => {
                if super::subagents::not_live(&message.id) {
                    self.host.db.enqueue(&self.id, &message);
                    return true;
                }
            }
            // Its sender counts on this actor to lift the hold; kept, it would hold every later message too.
            Command::Release(message) => {
                self.host.release_queue(&self.id);
                if let Some(message) = message {
                    self.host.db.enqueue(&self.id, &message);
                    self.host.db.promote_queued(&self.id, &message.id);
                    self.host.db.remove_pending_handoff(&message.id);
                    set_queue_stopped(&self.host, &self.id, false);
                    return true;
                }
            }
            Command::RemoveQueued(id) => self.host.db.set_queued(&id, "cancelled", None),
            _ => {}
        }
        false
    }
}

/// What `Connection::request` answers with once the agent's pipes are gone (`harness/acp.rs`): a prompt that fails
/// this way says the transport died, not that the turn did.
const AGENT_GONE: &str = "the agent stopped";

/// The user's answer to a question nobody waits on, as the message that carries it to the agent: the question quoted, as
/// a citation is, then the answer. `None` when nothing was chosen.
fn answer_message(shown: &PendingRequest, answers: &Map<String, Value>) -> Option<String> {
    let PendingRequest::Question { title, fields, .. } = shown else {
        return None;
    };
    let chosen: Vec<String> = fields
        .iter()
        .filter_map(|field| match answers.get(&field.field)? {
            Value::Array(values) => Some(
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", "),
            ),
            Value::String(value) => Some(value.clone()),
            other => Some(other.to_string()),
        })
        .filter(|text| !text.is_empty())
        .collect();
    (!chosen.is_empty()).then(|| {
        let quoted: Vec<String> = title
            .trim()
            .lines()
            .map(|line| if line.trim().is_empty() { ">".to_string() } else { format!("> {line}") })
            .collect();
        format!("{}\n\n{}", quoted.join("\n"), chosen.join("; "))
    })
}

/// Adds `extra`'s fields to a session setup's `_meta`, object into object, so an adapter's own fields (Claude's
/// options) and the instructions an agent takes for its system prompt sit side by side.
fn merge_meta(meta: &mut Value, extra: Value) {
    match (meta.as_object_mut(), extra) {
        (Some(fields), Value::Object(more)) => {
            for (key, value) in more {
                merge_meta(fields.entry(key).or_insert(Value::Null), value);
            }
        }
        (_, extra) => *meta = extra,
    }
}

/// New words, thoughts or tool calls: what starts a turn the agent takes up unprompted (`Actor::heard`). A notice that
/// claude-agent-acp writes into the transcript for a client without its notice capability ("Task stopped by user", a
/// model change) arrives as a message chunk set off as its own blockquote (`transcriptBlock`), and is not work.
fn is_new_work(update: &Value) -> bool {
    match update["sessionUpdate"].as_str() {
        Some("agent_message_chunk") => !update["content"]["text"]
            .as_str()
            .is_some_and(|text| text.starts_with("\n\n> ")),
        Some("agent_thought_chunk" | "tool_call") => true,
        _ => false,
    }
}

fn is_conversation_update(update: &Value) -> bool {
    matches!(
        update["sessionUpdate"].as_str(),
        Some(
            "user_message_chunk"
                | "agent_message_chunk"
                | "agent_thought_chunk"
                | "tool_call"
                | "tool_call_update"
                | "plan"
                | "subagent_update"
                | "session_message"
        )
    )
}

async fn deadline<T>(
    step: &str,
    request: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    match tokio::time::timeout(Duration::from_secs(90), request).await {
        Ok(result) => result,
        Err(_) => Err(format!("Timed out while {step}.")),
    }
}

fn strip_cwd_prefix(title: &str, cwd: &str) -> String {
    let base = cwd.trim_end_matches(['/', '\\']).replace('\\', "/");
    if base.is_empty() {
        return title.to_string();
    }
    title
        .replace(&format!("file://{base}/"), "")
        .replace(&format!("{base}/"), "")
}

/// One-line description of what a running turn is doing right now, shown in the right sidebar's subagents card.
fn current_step_of(entries: &[Entry], cwd: &str, working: bool) -> Option<String> {
    if !working {
        return None;
    }
    let mut last_tool: Option<String> = None;
    let mut saw_thought = false;
    for (offset, entry) in entries.iter().rev().enumerate() {
        match entry {
            Entry::User(_) => break,
            Entry::Tool(call) if !crate::harness::thread::is_harness_start(call) => {
                let raw = if !call.title.is_empty() {
                    call.title.as_str()
                } else if !call.kind.is_empty() {
                    call.kind.as_str()
                } else {
                    "Tool"
                };
                let label = strip_cwd_prefix(raw, cwd);
                if matches!(call.status, ToolStatus::Pending | ToolStatus::Running) {
                    return Some(label);
                }
                if last_tool.is_none() {
                    last_tool = Some(label);
                }
            }
            Entry::Thought(_) if offset == 0 => {
                saw_thought = true;
            }
            _ => {}
        }
    }
    if saw_thought {
        Some("Thinking…".into())
    } else {
        last_tool.or_else(|| Some("Working…".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::Harness;
    use crate::harness::compaction::MIN_IDLE_TOKENS;

    #[test]
    fn session_meta_keeps_the_adapters_fields_beside_the_instructions() {
        let mut meta = json!({ "claudeCode": { "options": { "persistSession": false } }, "antigravity": { "tier": true } });
        merge_meta(&mut meta, json!({ "antigravity": { "systemPrompt": { "append": "Links." } } }));
        assert_eq!(meta, json!({
            "claudeCode": { "options": { "persistSession": false } },
            "antigravity": { "tier": true, "systemPrompt": { "append": "Links." } },
        }));

        let mut empty = Value::Null;
        merge_meta(&mut empty, json!({ "antigravity": { "systemPrompt": { "append": "Links." } } }));
        assert_eq!(empty["antigravity"]["systemPrompt"]["append"], "Links.");
    }

    fn host() -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        (dir, host)
    }

    /// A thread row that a session can be started for.
    fn session_thread(host: &Arc<Host>, harness: Harness) -> crate::protocol::ThreadSummary {
        let cwd = host.data.join("project");
        std::fs::create_dir_all(&cwd).unwrap();
        let thread = crate::host::new_thread(&cwd.to_string_lossy(), None, harness);
        host.db.insert_thread(&thread).unwrap();
        thread
    }

    fn message(text: &str) -> QueuedMessage {
        QueuedMessage {
            id: uuid::Uuid::now_v7().to_string(),
            text: text.into(),
            attachments: vec![],
            created_at: now_ms(),
            origin: None,
        }
    }

    #[test]
    fn config_errors_fail_the_start_only_where_someone_answers_for_the_session() {
        use crate::mcp::McpProfile;
        let thread = |parent_id: Option<String>, native: bool, side: bool| {
            let mut thread = crate::host::new_thread("/tmp", None, Harness::Codex);
            thread.parent_id = parent_id;
            thread.native = native;
            thread.side = side;
            thread
        };
        let main = thread(None, false, false);
        assert!(!fails_start_on_config_errors(McpProfile::Main, &main));
        assert!(fails_start_on_config_errors(McpProfile::Subagent, &main));
        assert!(fails_start_on_config_errors(McpProfile::ReadOnlyWorker, &main));
        // A delegated child answers to its parent, so a refused option fails its start and the parent hears why.
        let child = thread(Some("parent".into()), false, false);
        assert!(fails_start_on_config_errors(McpProfile::Main, &child));
        // Native children are managed by their harness; side threads are not delegated children.
        let native = thread(Some("parent".into()), true, false);
        assert!(!fails_start_on_config_errors(McpProfile::Main, &native));
        let side = thread(Some("parent".into()), false, true);
        assert!(!fails_start_on_config_errors(McpProfile::Main, &side));
    }

    /// The actor's own construction, without an agent behind it.
    fn actor(host: &Arc<Host>, summary: &crate::protocol::ThreadSummary) -> Actor {
        let (events_tx, events) = futures::channel::mpsc::unbounded();
        let (turns_tx, turns) = mpsc::unbounded_channel();
        Actor {
            host: host.clone(),
            id: summary.id.clone(),
            harness: summary.harness,
            cwd: PathBuf::from(&summary.cwd),
            thread: Thread::default(),
            connection: None,
            session_id: None,
            capabilities: Value::Null,
            waiting: vec![],
            origins: BTreeMap::new(),
            queue: host.db.queued(&summary.id).into(),
            prerecorded: HashMap::new(),
            turn: None,
            turn_started_at: None,
            compaction: None,
            worker: None,
            brief: None,
            cache_deadline: None,
            idle_due: None,
            reported_minutes: None,
            dirty: None,
            pub_dirty: BTreeSet::new(),
            published_len: 0,
            publish_due: None,
            active: false,
            checkpoints: vec![],
            spans: vec![],
            config_errors: vec![],
            last_state: None,
            events_tx,
            events,
            turns_tx,
            turns,
            generation: 0,
            gone: false,
            finished: false,
            seed_history: false,
            started_adapter: false,
            prompt_guidance: None,
            guidance_pending: true,
            chosen_permission: None,
            runway: Default::default(),
            pace_tracker: Default::default(),
            native_subagents: HashMap::new(),
            pending_stops: HashMap::new(),
            live_steering: LiveSteering::FollowUp,
            steer_restarting: false,
            advisor_monitor: Default::default(),
            pending_advisor_nudge: None,
        }
    }

    #[test]
    fn prompts_route_reviews_before_tool_discovery_without_changing_commands() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Codex);
        let mut actor = actor(&host, &summary);
        actor.prompt_guidance = Some(crate::mcp::prompt_guidance(&[], true));
        let blocks = actor.prompt_blocks("ask Opus for a review");
        assert_eq!(blocks[0]["text"], "ask Opus for a review");
        let guidance = blocks[1]["text"].as_str().unwrap();
        assert!(guidance.contains("spawn_subagent"));
        assert!(guidance.contains("switch_worktree"));
        assert!(guidance.contains("Markdown table"));
        assert!(guidance.contains("json-render"));
        assert!(guidance.contains("suggestions"));
        assert!(guidance.contains("ask_user"));
        assert_eq!(actor.prompt_blocks("/compact"), [json!({"type":"text","text":"/compact"})]);
        assert!(!json!(actor.prompt_blocks("continue")).to_string().contains("spawn_subagent"));
        actor.begin_compaction(false);
        actor.end_compaction(None);
        assert_eq!(actor.prompt_blocks("continue")[1], blocks[1]);
    }

    #[tokio::test]
    async fn a_hidden_worktree_continuation_refreshes_the_cache_on_every_adapter() {
        for harness in Harness::registered() {
            let (_dir, host) = host();
            let summary = session_thread(&host, harness);
            let mut actor = actor(&host, &summary);
            let _agent = connect(&mut actor);
            actor.started_adapter = true;
            host.set_setting("auto_compact", json!(false)).unwrap();
            actor.queue.push_back(message("[m4code notice] Continue the task where you left off."));
            actor.send_next().await;
            actor.sent("Keep going".into(), Some(EntryOrigin::Steer), None);
            actor.on_event(update(json!({"sessionUpdate":"usage_update","used":232_005,"size":1_000_000}))).await;
            assert!(matches!(actor.thread.entries[0], Entry::Tool(_)));
            actor.finish_turn(Ok(json!({"stopReason":"end_turn","usage":{
                "cacheCreation":{"ephemeral_5m_input_tokens":100}
            }}))).await;
            assert!(actor.idle_due.is_some(), "{harness:?}");
            actor.check_idle(actor.cache_deadline.unwrap() - 30_000).await;
            assert!(actor.compaction.as_ref().unwrap().automatic, "{harness:?}");
        }
    }

    #[tokio::test]
    async fn token_compaction_uses_fresh_context_and_runs_once_on_every_adapter() {
        for harness in Harness::registered() {
            let (_dir, host) = host();
            let summary = session_thread(&host, harness);
            let mut actor = actor(&host, &summary);
            let _agent = connect(&mut actor);
            host.set_setting("auto_compact_k", json!(70)).unwrap();
            for used in [69_999, 70_000] {
                actor.queue.push_back(message("continue"));
                actor.send_next().await;
                actor.on_event(update(json!({"sessionUpdate":"usage_update","used":used,"size":1_000_000}))).await;
                actor.finish_turn(Ok(json!({"stopReason":"end_turn","usage":{"inputTokens":1_000_000}}))).await;
                assert_eq!(actor.compaction.is_some(), used == 70_000, "{harness:?}");
                assert_eq!(actor.idle_due.is_some(), harness == Harness::Codex && used < 70_000,
                    "only Codex has a known lifetime without cache-write fields");
            }
            assert!(actor.compaction.as_ref().unwrap().automatic);
            actor.on_event(update(json!({"sessionUpdate":"usage_update","used":72_000,"size":1_000_000}))).await;
            actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
            assert!(actor.compaction.is_none() && actor.turn.is_none(), "no compaction loop");
            actor.queue.push_back(message("next"));
            actor.send_next().await;
            actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
            assert!(actor.turn.is_none(), "never act on a stale context reading");
        }
    }

    #[tokio::test]
    async fn token_compaction_respects_disabled_settings_and_queued_work() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        for enabled in [false, true] {
            host.set_setting("auto_compact", json!(enabled)).unwrap();
            actor.queue.push_back(message("work"));
            actor.send_next().await;
            if enabled { actor.queue.push_back(message("queued")); }
            actor.on_event(update(json!({"sessionUpdate":"usage_update","used":232_005,"size":1_000_000}))).await;
            actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
            assert!(actor.compaction.is_none());
            assert_eq!(actor.turn.is_some(), enabled);
        }
        assert!(matches!(actor.thread.entries.last(), Some(Entry::User(t)) if t == "queued"));
    }

    #[tokio::test]
    async fn worker_returns_only_a_completed_turn() {
        let (_dir, host) = host();
        for stop in ["end_turn", "cancelled", "max_tokens", "failed"] {
            let summary = session_thread(&host, Harness::OpenCode);
            let mut actor = actor(&host, &summary);
            let _agent = connect(&mut actor);
            let (started_tx, _started_rx) = oneshot::channel();
            let (reply, result) = oneshot::channel();
            actor.on_command(Command::Worker { message: message("investigate"), started: started_tx, reply }).await;
            actor.thread.entries.push(Entry::Agent("partial or final".into()));
            actor.finish_turn(if stop == "failed" { Err("worker failed".into()) } else { Ok(json!({"stopReason":stop})) }).await;
            let answer = result.await.unwrap();
            if stop == "end_turn" {
                assert_eq!(answer.unwrap(), "partial or final");
            } else {
                assert!(answer.is_err(), "{stop} must not deliver partial text");
            }
        }
    }

    #[tokio::test]
    async fn read_only_worker_declines_permission_without_cancelling_turn() {
        let (_dir, host) = host();
        let mut summary = session_thread(&host, Harness::Antigravity);
        summary.permission = Some(Permission::ReadOnly);
        host.db.set_options(&summary.id, None, None, Some(Permission::ReadOnly));

        let mut a1 = actor(&host, &summary);
        a1.chosen_permission = Some(Permission::ReadOnly);
        let agent = connect(&mut a1);
        let (started_tx, started_rx) = oneshot::channel();
        let (reply, _result) = oneshot::channel();
        a1.on_command(Command::Worker { message: message("review diff"), started: started_tx, reply }).await;
        assert!(started_rx.await.is_ok());

        a1.on_event(AcpEvent::Permission {
            id: json!(41),
            params: json!({
                "toolCall": { "title": "git diff", "kind": "execute" },
                "options": [
                    { "optionId": "allow_once", "kind": "allow_once" },
                    { "optionId": "reject_always", "kind": "reject_always" },
                    { "optionId": "reject_once", "kind": "reject_once" }
                ]
            }),
        }).await;
        assert!(a1.waiting.is_empty());
        assert_eq!(
            acp_response(agent, 41)["result"]["outcome"],
            json!({ "outcome": "selected", "optionId": "reject_once" })
        );

        let mut a2 = actor(&host, &summary);
        a2.chosen_permission = Some(Permission::ReadOnly);
        let agent2 = connect(&mut a2);
        let (started2_tx, _started2_rx) = oneshot::channel();
        let (reply2, _result2) = oneshot::channel();
        a2.on_command(Command::Worker { message: message("review diff"), started: started2_tx, reply: reply2 }).await;
        a2.on_event(AcpEvent::Permission {
            id: json!(42),
            params: json!({
                "toolCall": { "title": "git diff", "kind": "execute" },
                "options": [
                    { "optionId": "allow_once", "kind": "allow_once" },
                    { "optionId": "cancel", "kind": "reject_once" },
                    { "optionId": "decline", "kind": "reject_once" }
                ]
            }),
        }).await;
        assert_eq!(
            acp_response(agent2, 42)["result"]["outcome"],
            json!({ "outcome": "selected", "optionId": "decline" })
        );
    }

    #[tokio::test]
    async fn shutdown_records_explicit_stop_reason_and_defaults_to_stopped_when_active() {
        let (_dir, host) = host();
        let active = session_thread(&host, Harness::Claude);
        {
            let mut a = actor(&host, &active);
            let _agent = connect(&mut a);
            a.queue.push_back(message("scout"));
            a.send_next().await;
            a.shutdown(Some("Timed out".into()));
        }
        let row = host.db.thread(&active.id).unwrap();
        assert_eq!(row.status, ThreadStatus::Closed);
        assert_eq!(row.status_reason.as_deref(), Some("Timed out"));

        // Explicit reason persists even if the turn finished just before Stop ran (discarded late reply).
        let raced = session_thread(&host, Harness::Claude);
        {
            let mut a = actor(&host, &raced);
            let _agent = connect(&mut a);
            a.queue.push_back(message("scout"));
            a.send_next().await;
            a.finish_turn(Ok(json!({ "stopReason": "end_turn" }))).await;
            a.shutdown(Some("Timed out".into()));
        }
        let row = host.db.thread(&raced.id).unwrap();
        assert_eq!(row.status, ThreadStatus::Closed);
        assert_eq!(row.status_reason.as_deref(), Some("Timed out"));

        // Plain stop after a completed turn leaves status_reason empty (`done` / "Scouted").
        let finished = session_thread(&host, Harness::Claude);
        {
            let mut a = actor(&host, &finished);
            let _agent = connect(&mut a);
            a.queue.push_back(message("scout"));
            a.send_next().await;
            a.finish_turn(Ok(json!({ "stopReason": "end_turn" }))).await;
            a.shutdown(None);
        }
        let row = host.db.thread(&finished.id).unwrap();
        assert_eq!(row.status, ThreadStatus::Closed);
        assert_eq!(row.status_reason, None);

        // Plain stop during an active turn records "Stopped".
        let stopped = session_thread(&host, Harness::Claude);
        {
            let mut a = actor(&host, &stopped);
            let _agent = connect(&mut a);
            a.queue.push_back(message("work"));
            a.send_next().await;
            a.shutdown(None);
        }
        let row = host.db.thread(&stopped.id).unwrap();
        assert_eq!(row.status, ThreadStatus::Closed);
        assert_eq!(row.status_reason.as_deref(), Some("Stopped"));
    }

    #[tokio::test]
    async fn snoozed_codex_compacts_before_its_thirty_minute_cache_expires() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Codex);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        host.set_setting("idle_compact", json!(true)).unwrap();
        actor.thread.context = Some((253_428, 475_000));
        actor.queue.push_back(message("hello"));
        actor.send_next().await;
        let before = now_ms();
        actor.finish_turn(Ok(json!({"stopReason":"end_turn","usage":{"inputTokens":100,"cachedReadTokens":80}}))).await;
        let snoozed = now_ms() + 86_400_000;
        host.db.set_stamp(&summary.id, crate::store::db::Stamp::Snoozed, Some(snoozed));
        let deadline = actor.cache_deadline.expect("Codex has a known 30-minute lifetime without cache-write fields");
        assert!((before + 1_800_000..=now_ms() + 1_800_000).contains(&deadline));
        assert!(actor.idle_due.is_some());
        actor.check_idle(deadline - 30_001).await;
        assert!(actor.compaction.is_none());
        actor.check_idle(deadline - 30_000).await;
        assert!(actor.compaction.is_some());
        assert_eq!(host.db.thread(&summary.id).unwrap().snoozed_until, Some(snoozed));
        actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
        assert_eq!(host.db.thread(&summary.id).unwrap().snoozed_until, Some(snoozed));
        assert!(actor.idle_due.is_none());
    }

    #[tokio::test]
    async fn idle_compaction_runs_once_inside_the_cache_window() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::OpenCode);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        host.set_setting("idle_compact", json!(false)).unwrap();
        actor.queue.push_back(message("hello"));
        actor.send_next().await;
        actor.finish_turn(Ok(json!({"stopReason":"end_turn","usage":{"cacheCreation":{"ephemeral_5m_input_tokens":1}}}))).await;
        let deadline = actor.cache_deadline.unwrap();
        actor.check_idle(deadline - 30_000).await;
        assert!(actor.turn.is_none(), "switched off, it never runs");
        host.set_setting("idle_compact", json!(true)).unwrap();
        actor.queue.push_back(message("waiting"));
        actor.check_idle(deadline - 30_000).await;
        assert!(actor.turn.is_none(), "queued work takes priority");
        actor.queue.clear();
        actor.thread.context = Some((MIN_IDLE_TOKENS - 1, 200_000));
        actor.check_idle(deadline - 30_000).await;
        assert!(actor.turn.is_none(), "a small context is cheap to re-read");
        actor.thread.context = Some((MIN_IDLE_TOKENS, 200_000));
        actor.check_idle(deadline).await;
        actor.check_idle(deadline - 30_001).await;
        assert!(actor.turn.is_none(), "never late or early");
        actor.check_idle(deadline - 30_000).await;
        assert!(actor.compaction.is_some());
        actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
        assert!(actor.idle_due.is_none());
        actor.cache_deadline = Some(now_ms() - 1);
        assert_eq!(actor.state().cache_expired, Some(true));
        actor.queue.push_back(message("again"));
        actor.send_next().await;
        assert_eq!(actor.state().cache_expired, None);
    }

    #[tokio::test]
    async fn idle_compaction_limit_does_not_fail_the_user_turn() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Codex);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        host.set_setting("idle_compact", json!(true)).unwrap();
        actor.set_status(ThreadStatus::Idle, None);
        actor.thread.context = Some((MIN_IDLE_TOKENS, 200_000));
        actor.cache_deadline = Some(60_000);
        actor.check_idle(30_000).await;
        actor.on_event(update(json!({
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "You've hit your usage limit. Your limit resets at 5pm."}
        }))).await;
        actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
        assert_eq!(host.db.thread(&summary.id).unwrap().status, ThreadStatus::Idle);
        assert!(matches!(actor.thread.entries.as_slice(), [Entry::Notice { error: true, .. }]));
    }

    #[tokio::test]
    async fn blocked_child_notifies_parent_and_only_redirects_a_live_request() {
        let (_dir, host) = host();
        let parent = session_thread(&host, Harness::Codex);
        let mut child = crate::host::new_thread(&parent.cwd, None, Harness::Codex);
        child.parent_id = Some(parent.id.clone());
        host.db.insert_thread(&child).unwrap();
        let mut actor = actor(&host, &child);
        let _agent = connect(&mut actor);
        actor.queue.push_back(message("review"));
        actor.send_next().await;
        let register = |id: &str| {
            let (tx, rx) = mpsc::unbounded_channel();
            host.sessions.lock().unwrap().insert(id.into(), Handle { tx, waiters: Default::default() });
            rx
        };
        let mut notices = register(&parent.id);
        let mut commands = register(&child.id);
        actor.wait_on(PendingRequest::Permission {
            id: "request-1".into(), title: "Count files".into(), tool: None, options: vec![],
        }, json!(12), vec![], Asker::Agent);
        actor.publish_state();
        let Command::Send(notice, true) = notices.try_recv().unwrap() else { panic!("missing parent notice") };
        assert!(notice.text.contains("Count files") && notice.text.contains("request-1"));
        assert!(matches!(notice.origin, Some(EntryOrigin::Session { id, .. }) if id == child.id));
        assert_eq!(notice.id, "blocked:request-1");
        let args = json!({"id":child.id, "decline_request_id":"request-1", "prompt":"Use the available file list."});
        let call = |tool| crate::host::subagents::handle(&host, &parent.id, tool, &args, crate::store::now() + 10);
        let blocked = call("wait_subagent").await.unwrap();
        assert_eq!(blocked, notice.text);
        for expected in [true, false] {
            let (result, ()) = tokio::join!(call("send_subagent_message"), async {
                actor.on_command(commands.recv().await.unwrap()).await;
            });
            assert_eq!(result.is_ok(), expected);
            assert!(actor.waiting.is_empty());
        }
        assert_eq!(actor.queue.len(), 1);
        assert_eq!(actor.queue[0].text, "Use the available file list.");
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(_agent);
        reader.get_ref().set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut line = String::new();
        loop {
            line.clear();
            assert_ne!(reader.read_line(&mut line).unwrap(), 0);
            let response: Value = serde_json::from_str(&line).unwrap();
            if response["id"] == 12 {
                assert_eq!(response["result"]["outcome"]["outcome"], "cancelled");
                break;
            }
        }
    }

    /// The ACP response the child's agent received for request `id`, read from the fake agent's side of the pipe.
    fn acp_response(agent: std::net::TcpStream, id: i64) -> Value {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(agent);
        reader.get_ref().set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut line = String::new();
        loop {
            line.clear();
            assert_ne!(reader.read_line(&mut line).unwrap(), 0);
            let response: Value = serde_json::from_str(&line).unwrap();
            if response["id"] == id {
                return response;
            }
        }
    }

    /// Block a child on `request`, then redirect it from the parent with `args`. Returns the tool result, the
    /// child actor and its fake agent.
    async fn redirect_child(request: PendingRequest, decline: Value) -> (Result<String, String>, Actor, std::net::TcpStream) {
        let (_dir, host) = host();
        let parent = session_thread(&host, Harness::Codex);
        let mut child = crate::host::new_thread(&parent.cwd, None, Harness::Codex);
        child.parent_id = Some(parent.id.clone());
        host.db.insert_thread(&child).unwrap();
        let mut actor = actor(&host, &child);
        let agent = connect(&mut actor);
        actor.queue.push_back(message("review"));
        actor.send_next().await;
        // Stand-in handles: commands meant for the parent and child land in these channels instead of real actors.
        let register = |id: &str| {
            let (tx, rx) = mpsc::unbounded_channel();
            host.sessions.lock().unwrap().insert(id.into(), Handle { tx, waiters: Default::default() });
            rx
        };
        let _notices = register(&parent.id);
        let mut commands = register(&child.id);
        actor.wait_on(request, json!(12), vec![], Asker::Agent);
        actor.publish_state();
        let args = json!({"id": child.id, "decline_request_id": decline, "prompt": "Use the available file list."});
        let (result, ()) = tokio::join!(
            crate::host::subagents::handle(&host, &parent.id, "send_subagent_message", &args, crate::store::now() + 10),
            async { actor.on_command(commands.recv().await.unwrap()).await },
        );
        std::mem::forget(_dir);
        (result, actor, agent)
    }

    fn permission(kinds: &[&str]) -> PendingRequest {
        PendingRequest::Permission {
            id: "request-1".into(),
            title: "Count files".into(),
            tool: None,
            options: kinds.iter().map(|kind| crate::protocol::PermissionOption { id: format!("opt-{kind}"), name: kind.to_string(), kind: kind.to_string() }).collect(),
        }
    }

    #[tokio::test]
    async fn a_redirect_rejects_once_and_never_picks_an_allow_or_a_saved_rejection() {
        let (result, actor, agent) = redirect_child(permission(&["allow_once", "allow_always", "reject_always", "reject_once"]), json!("request-1")).await;
        assert!(result.is_ok());
        assert!(actor.waiting.is_empty());
        let response = acp_response(agent, 12);
        assert_eq!(response["result"]["outcome"], json!({"outcome": "selected", "optionId": "opt-reject_once"}));

        let (result, _actor, agent) = redirect_child(permission(&["allow_once", "allow_always", "reject_always"]), json!("request-1")).await;
        assert!(result.is_ok());
        assert_eq!(acp_response(agent, 12)["result"]["outcome"]["outcome"], "cancelled");
    }

    #[tokio::test]
    async fn a_redirect_declines_a_question_and_queues_the_guidance() {
        let question = PendingRequest::Question { id: "request-1".into(), title: "Which folder?".into(), fields: vec![] };
        let (result, actor, _agent) = redirect_child(question, json!("request-1")).await;
        assert!(result.is_ok());
        assert!(actor.waiting.is_empty());
        assert_eq!(actor.queue.back().map(|m| m.text.as_str()), Some("Use the available file list."));
    }

    #[tokio::test]
    async fn a_null_decline_id_is_a_plain_follow_up_and_a_stale_notice_is_dropped() {
        let (_dir, host) = host();
        let parent = session_thread(&host, Harness::Codex);
        let mut child = crate::host::new_thread(&parent.cwd, None, Harness::Codex);
        child.parent_id = Some(parent.id.clone());
        host.db.insert_thread(&child).unwrap();
        // The child has no pending request, so a notice about one is stale and never reaches the parent's agent.
        let mut actor = actor(&host, &parent);
        let _agent = connect(&mut actor);
        let notice = QueuedMessage {
            id: "blocked:gone".into(),
            text: "[m4code notice] stale".into(),
            attachments: vec![],
            created_at: 0,
            origin: Some(EntryOrigin::Session { id: child.id.clone(), title: child.title.clone() }),
        };
        actor.queue.push_back(notice);
        actor.queue.push_back(message("next"));
        actor.send_next().await;
        assert!(actor.queue.is_empty());
        assert!(!format!("{:?}", actor.thread.entries).contains("stale"));

        let (tx, mut rx) = mpsc::unbounded_channel();
        host.sessions.lock().unwrap().insert(child.id.clone(), Handle { tx, waiters: Default::default() });
        for decline in [json!(null), json!("")] {
            let args = json!({"id": child.id, "decline_request_id": decline, "prompt": "Carry on."});
            let result = crate::host::subagents::handle(&host, &parent.id, "send_subagent_message", &args, crate::store::now() + 10).await;
            assert!(result.unwrap().starts_with("Sent to"));
            assert!(matches!(rx.try_recv(), Ok(Command::Send(m, false)) if m.text == "Carry on."));
        }
    }

    #[tokio::test]
    async fn reports_that_waited_out_a_turn_reach_the_parent_in_one() {
        let (_dir, host) = host();
        let parent = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &parent);
        let _agent = connect(&mut actor);
        for (id, text) in [("report:1", "first report"), ("mine", "my message"), ("report:2", "second report"), ("report:3", "third report")] {
            let waiting = QueuedMessage { id: id.into(), ..message(text) };
            host.db.enqueue(&parent.id, &waiting);
            actor.queue.push_back(waiting);
        }
        actor.send_next().await;
        let sent = format!("{:?}", actor.thread.entries);
        assert!(["first report", "second report", "third report"].iter().all(|report| sent.contains(report)));
        assert!(!sent.contains("my message"), "the user's message keeps its own turn");
        assert_eq!(actor.queue.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["mine"]);
        assert_eq!(host.db.queued(&parent.id).len(), 1, "a restart does not send the reports again");
    }

    #[tokio::test]
    async fn finished_subagents_are_not_compacted_while_idle() {
        let (_dir, host) = host();
        let parent = session_thread(&host, Harness::OpenCode);
        let mut child = crate::host::new_thread(&parent.cwd, None, Harness::OpenCode);
        child.parent_id = Some(parent.id.clone());
        host.db.insert_thread(&child).unwrap();
        let mut actor = actor(&host, &child);
        let _agent = connect(&mut actor);
        host.set_setting("idle_compact", json!(true)).unwrap();
        actor.set_status(ThreadStatus::Idle, None);
        actor.thread.context = Some((MIN_IDLE_TOKENS, 200_000));
        actor.cache_deadline = Some(60_000);
        actor.check_idle(30_000).await;
        assert!(actor.turn.is_none());
    }

    #[tokio::test]
    async fn read_only_commands_pause_the_idle_timer_and_resets_clear_it() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.queue.push_back(message("hello"));
        actor.send_next().await;
        actor.finish_turn(Ok(json!({"stopReason":"end_turn","usage":{"cacheCreation":{"ephemeral_5m_input_tokens":1}}}))).await;
        let (deadline, due) = (actor.cache_deadline, actor.idle_due);
        assert!(due.is_some());
        actor.queue.push_back(message("/context"));
        actor.send_next().await;
        assert_eq!(actor.cache_deadline, deadline, "the expiry warning keeps counting");
        actor.finish_turn(Ok(json!({"stopReason":"end_turn","usage":{"inputTokens":0}}))).await;
        assert_eq!((actor.cache_deadline, actor.idle_due), (deadline, due));
        actor.queue.push_back(message("/clear"));
        actor.send_next().await;
        actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
        assert_eq!((actor.cache_deadline, actor.idle_due), (None, None));
    }

    #[tokio::test]
    async fn native_compaction_shows_progress_and_keeps_the_reply() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.queue.push_back(message("keep going"));
        actor.send_next().await;
        actor.on_event(update(json!({"sessionUpdate":"_m4code/compacting"}))).await;
        assert!(matches!(actor.thread.entries.last(), Some(Entry::Notice { event: Some(event), .. }) if event.active));
        actor.on_event(update(json!({"sessionUpdate":"_m4code/compacted"}))).await;
        actor.on_event(update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done"}}))).await;
        assert!(matches!(actor.thread.entries.last(), Some(Entry::Agent(text)) if text == "done"));
        actor.on_event(update(json!({"sessionUpdate":"_m4code/compacting"}))).await;
        actor.on_event(update(json!({"sessionUpdate":"_m4code/compacted","error":"Conversation too long."}))).await;
        assert!(matches!(actor.thread.entries.last(),
            Some(Entry::Notice { error: true, text, .. }) if text == "Context compaction failed: Conversation too long."));
        actor.on_event(update(json!({"sessionUpdate":"usage_update","used":120_000,"size":200_000}))).await;
        actor.finish_turn(Ok(json!({"stopReason":"end_turn","usage":{"cacheCreation":{"ephemeral_5m_input_tokens":1}}}))).await;
        assert!(actor.turn.is_none() && actor.idle_due.is_none(), "a native compaction already ran");
    }

    #[tokio::test]
    async fn codex_compaction_tool_calls_become_the_notice() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Codex);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.queue.push_back(message("keep going"));
        actor.send_next().await;
        actor.on_event(update(json!({"sessionUpdate":"tool_call","toolCallId":"c","title":"Compact conversation","kind":"think","status":"in_progress"}))).await;
        assert!(matches!(actor.thread.entries.last(), Some(Entry::Notice { event: Some(event), .. }) if event.active));
        actor.on_event(update(json!({"sessionUpdate":"tool_call_update","toolCallId":"c","status":"completed"}))).await;
        actor.on_event(update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done"}}))).await;
        actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
        let tail = &actor.thread.entries[1..];
        assert!(matches!(tail, [Entry::Notice { error: false, text, .. }, Entry::Agent(reply)]
            if text == "Context compacted." && reply == "done"), "{tail:?}");
    }

    #[tokio::test]
    async fn a_native_compaction_the_turn_outlived_is_not_a_success() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.queue.push_back(message("keep going"));
        actor.send_next().await;
        actor.on_event(update(json!({"sessionUpdate":"_m4code/compacting"}))).await;
        actor.finish_turn(Ok(json!({"stopReason":"cancelled"}))).await;
        let tail = &actor.thread.entries[1..];
        assert!(matches!(tail, [Entry::Notice { error: true, text, .. }, Entry::Notice { text: stopped, .. }]
            if text == "Context compaction failed: the turn ended before it finished." && stopped == "Stopped."), "{tail:?}");
    }

    #[tokio::test]
    async fn compaction_failures_say_why() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.on_command(Command::Compact).await;
        actor.on_event(update(json!({"sessionUpdate":"_m4code/compacted","error":"Not enough messages to compact."}))).await;
        actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
        actor.on_command(Command::Compact).await;
        actor.finish_turn(Err("Connection reset.".into())).await;
        actor.on_command(Command::Compact).await;
        actor.finish_turn(Ok(json!({"stopReason":"cancelled"}))).await;
        let notices: Vec<_> = actor.thread.entries.iter().map(|e| match e {
            Entry::Notice { text, error: true, .. } => text.as_str(),
            _ => "unexpected entry",
        }).collect();
        assert_eq!(notices, [
            "Context compaction failed: Not enough messages to compact.",
            "Context compaction failed: Connection reset.",
            "Context compaction failed: it was stopped.",
        ]);
    }

    #[tokio::test]
    async fn compact_commands_surface_both_acp_and_opencode_failures() {
        for update_value in [
            json!({"sessionUpdate":"compaction_update","status":"failed","error":"Too little history"}),
            json!({"sessionUpdate":"session_info_update","_meta":{"opencode/compaction":{
                "status":"failed","error":{"message":"Too little history"}
            }}}),
        ] {
            let (_dir, host) = host();
            let summary = session_thread(&host, Harness::OpenCode);
            let mut actor = actor(&host, &summary);
            let _agent = connect(&mut actor);
            actor.on_command(Command::Compact).await;
            actor.on_event(update(update_value)).await;
            actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
            assert!(matches!(actor.thread.entries.as_slice(), [Entry::Notice { text, error: true, .. }]
                if text == "Context compaction failed: Too little history"));
        }
    }

    #[tokio::test]
    async fn compaction_is_one_notice_across_adapters() {
        for harness in Harness::registered() {
            let (_dir, host) = host();
            let summary = session_thread(&host, harness);
            let mut actor = actor(&host, &summary);
            let _agent = connect(&mut actor);
            actor.on_command(Command::Compact).await;
            assert!(actor.checkpoints.is_empty());
            if harness == Harness::Claude {
                actor.on_event(update(json!({"sessionUpdate":"_m4code/compacted"}))).await;
            }
            assert!(matches!(actor.thread.entries.as_slice(), [Entry::Notice { event: Some(event), .. }] if event.active));
            actor.on_event(update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"summary"}}))).await;
            if harness == Harness::Vibe {
                actor.on_event(update(json!({"sessionUpdate":"tool_call","toolCallId":"c","title":"Compacting conversation history...","status":"in_progress"}))).await;
                actor.on_event(update(json!({"sessionUpdate":"tool_call","toolCallId":"checkpoint","_meta":{"checkpoint_kind":"compaction"},"rawInput":{"trigger":"manual"},"status":"in_progress"}))).await;
                actor.on_event(update(json!({"sessionUpdate":"tool_call_update","toolCallId":"c","status":"completed"}))).await;
            }
            if harness == Harness::Codex {
                actor.on_event(update(json!({"sessionUpdate":"tool_call","toolCallId":"c","title":"Compact conversation","kind":"think"}))).await;
                actor.on_event(update(json!({"sessionUpdate":"tool_call_update","toolCallId":"c","status":"completed"}))).await;
            }
            actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
            assert!(matches!(actor.thread.entries.as_slice(), [Entry::Notice { error: false, event: Some(event), .. }] if !event.active));
        }
    }

    #[tokio::test]
    async fn a_message_stays_queued_until_there_is_a_session_to_take_it() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let queued = message("hello");
        host.db.enqueue(&summary.id, &queued);
        actor.queue.push_back(queued.clone());
        actor.send_next().await;
        assert_eq!(
            actor.queue.len(),
            1,
            "the message was popped with no session to send it to"
        );
        assert_eq!(
            host.db.queued(&summary.id).len(),
            1,
            "the message was marked sent with no session to send it to"
        );
    }

    #[tokio::test]
    async fn commands_left_in_a_dying_actor_land_in_the_store() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sent = message("sent at the moment of a stop");
        let dropped = message("removed before it was sent");
        host.db.enqueue(&summary.id, &dropped);
        let mut cleanup = message("conditional cleanup");
        cleanup.origin = Some(EntryOrigin::GithubCleanup);
        tx.send(Command::Send(cleanup, false)).unwrap();
        tx.send(Command::Send(sent.clone(), false)).unwrap();
        tx.send(Command::RemoveQueued(dropped.id.clone())).unwrap();
        drop(tx);
        actor.drain_commands(&mut rx);
        let queued = host.db.queued(&summary.id);
        assert_eq!(
            queued.len(),
            1,
            "the stopped actor did not keep what it was handed"
        );
        assert_eq!(queued[0].id, sent.id);
    }

    #[tokio::test]
    async fn a_message_sent_as_an_actor_lets_go_is_kept_or_refused_but_never_lost() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let handle = Handle { tx, waiters: Default::default() };
        host.sessions.lock().unwrap().insert(summary.id.clone(), handle.clone());
        let late = message("after the last drain");
        assert!(handle.send(Command::Send(late.clone(), false)));
        assert!(host.retire_session(&summary.id, || {
            rx.close();
            actor.drain_commands(&mut rx)
        }));
        assert_eq!(host.db.queued(&summary.id).iter().map(|m| &m.id).collect::<Vec<_>>(), [&late.id]);
        // Anything later gets its command back, and finds no actor in its way.
        let refused = handle.offer(Command::Send(message("too late"), false)).unwrap_err();
        assert!(matches!(*refused, Command::Send(m, _) if m.text == "too late"));
        assert!(host.running_session(&summary.id).is_none());
    }

    #[tokio::test]
    async fn a_release_an_ending_actor_never_ran_still_lifts_the_hold_and_keeps_its_message() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        host.db.enqueue(&summary.id, &message("waiting"));
        host.hold_queue(&summary.id);
        assert!(actor.keep_command(Command::Release(Some(message("carried over")))));
        assert!(!host.queue_held(&summary.id));
        assert_eq!(host.db.queued(&summary.id).iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["carried over", "waiting"]);
    }

    #[tokio::test]
    async fn what_waited_when_the_user_pressed_stop_stays_held_until_they_send() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.on_command(Command::Send(message("first"), false)).await;
        actor.on_command(Command::Send(message("second"), false)).await;
        assert!(!queue_stopped(&host, &summary.id));
        actor.finish_turn(Ok(json!({"stopReason": "cancelled"}))).await;
        assert!(actor.turn.is_none() && queue_stopped(&host, &summary.id), "a restarted host must not send it");
        assert_eq!(host.db.queued(&summary.id).len(), 1);
        actor.on_command(Command::Send(message("third"), false)).await;
        assert!(actor.turn.is_some() && !queue_stopped(&host, &summary.id));
    }

    #[tokio::test]
    async fn a_turn_a_rewind_dropped_cannot_fail_the_thread_it_left() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let run = host
            .db
            .start_run(&summary.id, "claude", None, None, None, Some(0));
        actor.generation = 7;
        actor.turn = Some(Turn {
            run,
            ordinal: 1,
            generation: 7,
            from: 0,
            hold: None,
            prompted: false,
            context_updated: false,
            paused_idle: None,
        });
        actor.turn_ended(6, Err("the agent stopped".into())).await;
        assert!(
            actor.turn.is_some(),
            "a stale result ended the current turn"
        );
        assert_ne!(
            host.db.thread(&summary.id).unwrap().status,
            ThreadStatus::Failed,
            "a stale result failed the thread"
        );
        actor
            .turn_ended(7, Ok(json!({"stopReason": "end_turn"})))
            .await;
        assert!(
            actor.turn.is_none(),
            "the current turn's result was ignored"
        );
    }

    fn update(update: Value) -> AcpEvent {
        AcpEvent::Update {
            session_id: Some("s".into()),
            update,
        }
    }

    /// The entry events waiting on the bus, as (index, entry).
    fn published_entries(
        rx: &mut tokio::sync::broadcast::Receiver<super::super::Published>,
    ) -> Vec<(u32, Entry)> {
        let mut out = vec![];
        while let Ok(published) = rx.try_recv() {
            if let Event::Entry { index, entry, .. } = published.event {
                out.push((index, entry));
            }
        }
        out
    }

    #[tokio::test]
    async fn a_snapshot_holds_what_the_store_has_not_saved_yet() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        actor.session_id = Some("s".into());
        actor.sent("hello".into(), None, None);
        actor.on_event(update(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "streaming"}}))).await;
        assert!(
            host.db.entries(&summary.id).is_empty(),
            "the test needs rows the store has not saved"
        );
        let mut rx = host.subscribe();
        let (tx, answer) = oneshot::channel();
        actor.on_command(Command::Snapshot(tx)).await;
        let snapshot = answer.await.expect("the actor did not answer");
        assert_eq!(
            snapshot.entries,
            vec![
                Entry::User("hello".into()),
                Entry::Agent("streaming".into())
            ]
        );
        assert_eq!(snapshot.origins, vec![None, None]);
        // What was owed went out before the answer, so the events that follow pick up where the snapshot ends.
        assert_eq!(published_entries(&mut rx).len(), 2);
        assert!(actor.pub_dirty.is_empty() && actor.published_len == 2);
    }

    /// A live connection to nothing: requests go out and are never answered, which is all a turn needs to start.
    /// A loopback TCP pair rather than a Unix socket pair, so these tests build on Windows too.
    fn connect(actor: &mut Actor) -> std::net::TcpStream {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let theirs = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (ours, _) = listener.accept().unwrap();
        let connection = Connection::connect(
            ours.try_clone().unwrap(),
            ours,
            None::<std::io::Empty>,
            actor.events_tx.clone(),
        );
        actor.connection = Some(Arc::new(connection));
        actor.session_id = Some("s".into());
        theirs
    }

    /// The statuses the row went out with, in order.
    fn published_statuses(
        rx: &mut tokio::sync::broadcast::Receiver<super::super::Published>,
    ) -> Vec<ThreadStatus> {
        let mut out = vec![];
        while let Ok(published) = rx.try_recv() {
            if let Event::Thread { thread, .. } = published.event {
                out.push(thread.status);
            }
        }
        out
    }

    #[tokio::test]
    async fn cleanup_requires_its_own_successful_turn() {
        use crate::protocol::github::{AttachedGithub, GithubState};
        for stop in ["end_turn", "cancelled", "max_tokens", "refusal"] {
            let (_dir, host) = host();
            let summary = session_thread(&host, Harness::Claude);
            let id = &summary.id;
            let mut actor = actor(&host, &summary);
            let _agent = connect(&mut actor);
            let item = AttachedGithub { repo: None, pull: true, number: 7, title: None, state: None };
            host.attach_github(id, &item);
            assert!(!host.db.advance_cleanup(id, None, "pending"));
            host.set_github_status(id, None, true, 7, "Change", GithubState::Open);
            host.set_github_status(id, None, true, 7, "Change", GithubState::Merged);
            assert!(host.db.advance_cleanup(id, None, "pending"));
            let mut prompt = message("clean up");
            prompt.origin = Some(EntryOrigin::GithubCleanup);
            host.set_setting("auto_archive_github", json!(false)).unwrap();
            actor.on_command(Command::Send(prompt.clone(), false)).await;
            assert!(actor.turn.is_none());
            host.set_setting("auto_archive_github", json!(true)).unwrap();
            assert!(host.db.advance_cleanup(id, Some("pending"), "pending"));
            actor.on_command(Command::Send(prompt, false)).await;
            assert_eq!(host.db.github_cleanup(id).as_deref(), Some("running"));
            actor.finish_turn(Ok(json!({"stopReason": stop}))).await;
            assert_eq!(host.db.github_cleanup(id).as_deref(), Some(if stop == "end_turn" { "ready" } else { "running" }));
            assert!(host.db.thread(id).unwrap().archived_at.is_none());
        }
    }

    #[tokio::test]
    async fn a_held_queue_waits_and_its_release_goes_first() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.queue.push_back(message("first"));
        actor.send_next().await;
        // A worktree switch or a queued handoff waits for this turn; the queued message must not start before it.
        host.hold_queue(&summary.id);
        let waiting = message("queued");
        host.db.enqueue(&summary.id, &waiting);
        actor.queue.push_back(waiting);
        let generation = actor.generation;
        actor.turn_ended(generation, Ok(json!({"stopReason": "end_turn"}))).await;
        assert!(actor.turn.is_none(), "the queue ran while held");
        assert_eq!(host.db.thread(&summary.id).unwrap().status, ThreadStatus::Idle);
        actor.on_command(Command::Release(Some(message("continue")))).await;
        assert!(!host.queue_held(&summary.id), "taking the release lifts the hold");
        assert!(matches!(actor.thread.entries.last(), Some(Entry::User(t)) if t == "continue"));
        assert_eq!(actor.queue.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["queued"]);
    }

    #[tokio::test]
    async fn a_queued_message_follows_its_turn_without_the_session_reading_idle() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.queue.push_back(message("first"));
        actor.send_next().await;
        assert!(actor.turn.is_some() && actor.turn_started_at.is_some());
        let mut rx = host.subscribe();
        let next = message("second");
        host.db.enqueue(&summary.id, &next);
        actor.queue.push_back(next);
        let generation = actor.generation;
        actor
            .turn_ended(generation, Ok(json!({"stopReason": "end_turn"})))
            .await;
        assert_eq!(
            actor.generation,
            generation + 1,
            "the queued message did not start"
        );
        assert!(
            !published_statuses(&mut rx).contains(&ThreadStatus::Idle),
            "the session read idle between its turns"
        );
        assert_eq!(
            host.db.thread(&summary.id).unwrap().status,
            ThreadStatus::Working
        );
    }

    #[tokio::test]
    async fn codex_usage_limits_become_limited_turns_however_the_adapter_reports_them() {
        let limit = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 5:18 PM.";
        // codex-acp streams the limit as the agent's reply and then fails the prompt: with a generic "Internal error"
        // when the detail is lost, or the limit text itself once the error's data.message comes through. The plain
        // error-only case is what the fake agent sends.
        for (reply, reason) in [(true, "Internal error"), (true, limit), (false, limit)] {
            let (_dir, host) = host();
            let summary = session_thread(&host, Harness::Codex);
            let mut actor = actor(&host, &summary);
            let _agent = connect(&mut actor);
            actor.queue.push_back(message("fix the tests"));
            actor.send_next().await;
            let generation = actor.generation;
            if reply {
                actor
                    .on_event(update(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": format!("{limit}\n\n")}})))
                    .await;
            }
            actor.turn_ended(generation, Err(reason.into())).await;
            let thread = host.db.thread(&summary.id).unwrap();
            assert_eq!(thread.status, ThreadStatus::Limited, "reply={reply}, reason={reason}");
            actor.ended(None);
            assert_eq!(host.db.thread(&summary.id).unwrap().status, ThreadStatus::Limited);
            assert_eq!(thread.status_reason.as_deref(), Some(limit), "reply={reply}, reason={reason}");
            assert!(
                actor.thread.entries.iter().all(|entry| !matches!(entry, Entry::Agent(_))),
                "the limit reply stayed in the transcript: {:?}",
                actor.thread.entries
            );
        }
    }

    #[tokio::test]
    async fn starting_the_adapter_is_kept_as_the_turns_first_tool_call() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.started_adapter = true;
        actor.queue.push_back(message("hello"));
        actor.send_next().await;

        assert!(matches!(actor.thread.entries.first(), Some(Entry::User(text)) if text == "hello"));
        let Some(Entry::Tool(call)) = actor.thread.entries.get(1) else {
            panic!("the adapter start was not recorded: {:?}", actor.thread.entries);
        };
        assert!(crate::harness::thread::is_harness_start(call));
        assert_eq!(call.title, "Starting Claude Code");
        assert_eq!(call.status, ToolStatus::Done);
    }

    #[tokio::test]
    async fn a_message_recorded_ahead_of_its_submission_keeps_its_place() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        let sent = message("hello");
        // The turn-0 scout records the user's message, posts its notice, then submits the prompt.
        actor
            .on_command(Command::RecordSent { id: sent.id.clone(), text: sent.text.clone(), origin: None })
            .await;
        actor
            .on_command(Command::SubagentNotice { text: "Context scout (claude).".into(), thread_id: "child".into() })
            .await;
        // Nothing overtakes the recorded message while its submission is pending.
        actor.queue.push_back(message("second"));
        actor.send_next().await;
        assert!(actor.turn.is_none(), "a later message overtook the recorded one");

        actor.on_command(Command::Send(sent, false)).await;

        assert!(
            matches!(actor.thread.entries.first(), Some(Entry::User(text)) if text == "hello"),
            "{:?}",
            actor.thread.entries
        );
        assert!(matches!(actor.thread.entries.get(1), Some(Entry::Notice { .. })));
        assert_eq!(
            actor.thread.entries.iter().filter(|e| matches!(e, Entry::User(_))).count(),
            1,
            "the recorded message was appended twice: {:?}",
            actor.thread.entries
        );
        let turn = actor.turn.as_ref().expect("the recorded message did not start a turn");
        assert_eq!(turn.from, 0);
        assert_eq!(actor.spans.last().map(|span| span.entry_index), Some(0));
        assert_eq!(actor.queue.front().map(|m| m.text.as_str()), Some("second"));
    }

    #[tokio::test]
    async fn a_rewind_drops_a_recorded_message_pending_submission() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        let sent = message("hello");
        actor
            .on_command(Command::RecordSent { id: sent.id.clone(), text: sent.text.clone(), origin: None })
            .await;
        // A rewind cuts the tail and prunes the record; a later append must not resurrect it onto the
        // new entry. The real Truncate also reopens the agent session, which a bare actor cannot do.
        actor.cut_entries(0);
        actor
            .on_command(Command::SubagentNotice { text: "Context scout (claude).".into(), thread_id: "child".into() })
            .await;
        actor.on_command(Command::Send(sent, false)).await;

        // The message is appended fresh below the notice, not dropped onto the resurrected index.
        assert!(matches!(actor.thread.entries.first(), Some(Entry::Notice { .. })));
        assert!(
            matches!(actor.thread.entries.get(1), Some(Entry::User(text)) if text == "hello"),
            "{:?}",
            actor.thread.entries
        );
        assert_eq!(
            actor.thread.entries.iter().filter(|e| matches!(e, Entry::User(_))).count(),
            1,
            "the recorded message was appended twice: {:?}",
            actor.thread.entries
        );
        assert_eq!(actor.turn.as_ref().map(|turn| turn.from), Some(1));
    }

    #[tokio::test]
    async fn removing_the_pending_recorded_message_lifts_the_gate() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        let sent = message("hello");
        actor
            .on_command(Command::RecordSent { id: sent.id.clone(), text: sent.text.clone(), origin: None })
            .await;
        // A later message waits behind the pending record...
        actor.queue.push_back(message("second"));
        actor.send_next().await;
        assert!(actor.turn.is_none(), "a later message overtook the recorded one");
        // ...and removing the record releases it without any further trigger.
        actor.on_command(Command::RemoveQueued(sent.id.clone())).await;
        assert!(
            actor.turn.is_some(),
            "removing the record did not release the queued message"
        );
    }

    #[tokio::test]
    async fn a_brief_is_refused_while_a_recorded_message_is_pending() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        let sent = message("hello");
        actor
            .on_command(Command::RecordSent { id: sent.id.clone(), text: sent.text.clone(), origin: None })
            .await;
        let (tx, rx) = tokio::sync::oneshot::channel();
        actor.on_command(Command::Brief(tx)).await;
        assert_eq!(rx.await.unwrap(), None);
        assert!(actor.brief.is_none(), "the brief hijacked the recorded first turn");
    }

    #[tokio::test]
    async fn a_steered_message_during_a_hold_is_sent_at_once() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.on_event(update(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "resumed"}}))).await;
        assert!(actor.holding());
        let generation = actor.generation;
        actor
            .on_command(Command::Send(message("and then this"), true))
            .await;
        assert!(!actor.holding(), "the steer waited on the hold");
        assert_eq!(
            actor.generation,
            generation + 1,
            "the message did not start a turn of its own"
        );
        assert!(actor.queue.is_empty());
    }

    #[tokio::test]
    async fn a_steer_sent_before_the_prompt_answers_is_not_held_behind_background_work() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.queue.push_back(message("run the tests"));
        actor.send_next().await;
        actor.on_event(update(json!({
            "sessionUpdate": "tool_call", "toolCallId": "gut", "kind": "execute", "status": "in_progress",
            "rawInput": {"command": "godot -s gut_cmdln.gd"}
        }))).await;
        actor.on_command(Command::Send(message("after phase b ask for a review"), true)).await;
        assert_eq!(actor.queue.len(), 1, "the steer did not wait for the prompt to answer");
        let generation = actor.generation;
        // agy answers the prompt while the command it moved to the background still runs.
        actor.turn_ended(generation, Ok(json!({"stopReason": "end_turn"}))).await;
        assert!(!actor.holding(), "the steer waited on the hold");
        assert_eq!(actor.generation, generation + 1, "the steer was not sent as the next prompt");
        assert!(actor.queue.is_empty());
    }

    #[tokio::test]
    async fn slash_command_always_queues_even_when_steer_is_requested() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.turn = Some(Turn { run: 1, ordinal: 1, generation: 1, from: 0, hold: None, prompted: false, context_updated: false, paused_idle: None });

        actor.on_command(Command::Send(message("/compact"), true)).await;

        assert_eq!(actor.queue.len(), 1, "slash commands must queue while a turn runs");
        assert_eq!(actor.queue[0].text, "/compact");
        assert_eq!(actor.queue[0].origin, None);
    }

    #[tokio::test]
    async fn stopping_keeps_a_deferred_steer_in_the_queue() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        actor.on_command(Command::Send(message("first"), false)).await;
        actor.on_command(Command::Send(message("second"), true)).await;
        actor.on_command(Command::Interrupt).await;
        actor.turn_ended(actor.generation, Ok(json!({"stopReason":"cancelled"}))).await;
        assert!(actor.turn.is_none());
        assert_eq!(actor.queue[0].text, "second");
        assert_eq!(host.db.queued(&summary.id)[0].text, "second");
        let id = actor.queue[0].id.clone();
        actor.on_command(Command::SendQueued(id.clone())).await;
        actor.on_command(Command::SendQueued(id)).await;
        assert!(actor.turn.is_some());
        assert_eq!(host.db.entries(&summary.id), actor.thread.entries, "snapshot fallback lost the new prompt");
        assert!(actor.queue.is_empty() && host.db.queued(&summary.id).is_empty());
        assert_eq!(actor.thread.entries.iter().filter(|e| matches!(e, Entry::User(t) if t == "second")).count(), 1);
    }

    #[tokio::test]
    async fn steers_wait_in_order_without_cancelling_the_running_prompt() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let agent = connect(&mut actor);
        let run = host.db.start_run(&summary.id, "antigravity", None, None, None, Some(0));
        actor.generation = 1;
        actor.turn = Some(Turn { run, ordinal: 1, generation: 1, from: 0, hold: None, prompted: false, context_updated: false, paused_idle: None });
        // An already-queued message waits behind the promoted steer.
        let earlier = message("later");
        host.db.enqueue(&summary.id, &earlier);
        actor.queue.push_back(earlier);

        actor.on_command(Command::Send(message("switch course"), true)).await;

        assert_eq!(actor.queue.len(), 2);
        assert_eq!(actor.queue[0].text, "switch course");
        assert_eq!(actor.queue[0].origin, Some(EntryOrigin::Steer));
        assert_eq!(actor.queue[1].text, "later");
        actor.on_command(Command::Send(message("second"), true)).await;
        assert_eq!(actor.queue[1].text, "second");
        let restored = host.db.queued(&summary.id);
        assert_eq!(restored.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), ["switch course", "second", "later"]);
        agent.set_nonblocking(true).unwrap();
        let mut byte = [0];
        assert_eq!(agent.peek(&mut byte).unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
        actor.turn_ended(1, Ok(json!({"stopReason": "end_turn"}))).await;
        assert_eq!(actor.origins.get(&0), Some(&EntryOrigin::Steer));
    }

    #[tokio::test]
    async fn antigravity_steers_with_concurrent_prompt_and_defers_while_waiting() {
        use std::io::BufRead;
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let agent = connect(&mut actor);
        actor.live_steering = LiveSteering::Prompt;
        let run = host.db.start_run(&summary.id, "antigravity", None, None, None, Some(0));
        actor.generation = 1;
        actor.turn = Some(Turn { run, ordinal: 1, generation: 1, from: 0, hold: None, prompted: false, context_updated: false, paused_idle: None });

        // Steer mid-turn: sends a concurrent session/prompt and supersedes generation 1.
        actor.on_command(Command::Send(message("focus on tests"), true)).await;
        assert!(actor.queue.is_empty());
        assert_eq!(actor.generation, 2);
        assert_eq!(actor.turn.as_ref().map(|t| t.generation), Some(2));
        assert_eq!(actor.origins.get(&0), Some(&EntryOrigin::Steer));
        let mut reader = std::io::BufReader::new(agent);
        reader.get_ref().set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let sent: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(sent["method"], "session/prompt");
        assert_eq!(sent["params"]["prompt"][0]["text"], "focus on tests");

        // The superseded prompt's end_turn does not finish the turn.
        actor.turn_ended(1, Ok(json!({"stopReason": "end_turn"}))).await;
        assert!(actor.turn.is_some());

        // While a permission prompt is pending, a steer defers instead of sending a concurrent prompt.
        let perm = permission(&["allow_once"]);
        let perm_id = perm.id().to_owned();
        actor.wait_on(perm, json!(99), vec![], Asker::Agent);
        actor.on_command(Command::Send(message("wait for approval"), true)).await;
        assert_eq!(actor.queue.len(), 1);
        assert_eq!(actor.queue[0].text, "wait for approval");

        // Answering the permission immediately flushes the deferred steer into the running turn.
        actor
            .on_command(Command::Approve {
                request_id: perm_id,
                option_id: Some("allow_once".into()),
            })
            .await;
        assert!(actor.waiting.is_empty());
        assert!(actor.queue.is_empty());
        assert_eq!(actor.generation, 3);
        line.clear();
        reader.read_line(&mut line).unwrap();
        let approval_reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(approval_reply["id"], json!(99));
        line.clear();
        reader.read_line(&mut line).unwrap();
        let flushed: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(flushed["method"], "session/prompt");
        assert_eq!(flushed["params"]["prompt"][0]["text"], "wait for approval");
    }

    #[test]
    fn every_adapter_declares_consistent_steering_and_live_negotiation() {
        let steering_advertised = json!({"_meta": {"steering": {"supported": true}}});
        let agy_1_5 = json!({"agentInfo": {"version": "1.5.29"}});
        let empty = json!({});

        assert_eq!(decide_steer(Harness::Claude.adapter(), false), SteerPlan::Active);
        assert_eq!(decide_steer(Harness::Claude.adapter(), true), SteerPlan::Active);
        assert_eq!((Harness::Claude.adapter().protocol.live_steering)(&empty), LiveSteering::SessionSteering);

        assert_eq!(decide_steer(Harness::Codex.adapter(), false), SteerPlan::Active);
        assert_eq!(decide_steer(Harness::Codex.adapter(), true), SteerPlan::InterruptRestart);
        assert_eq!((Harness::Codex.adapter().protocol.live_steering)(&steering_advertised), LiveSteering::SessionSteering);
        assert_eq!((Harness::Codex.adapter().protocol.live_steering)(&empty), LiveSteering::InterruptRestart);

        assert_eq!(decide_steer(Harness::OpenCode.adapter(), false), SteerPlan::Active);
        assert_eq!(decide_steer(Harness::OpenCode.adapter(), true), SteerPlan::InterruptRestart);
        assert_eq!((Harness::OpenCode.adapter().protocol.live_steering)(&steering_advertised), LiveSteering::SessionSteering);
        assert_eq!((Harness::OpenCode.adapter().protocol.live_steering)(&empty), LiveSteering::InterruptRestart);

        assert_eq!(decide_steer(Harness::Antigravity.adapter(), false), SteerPlan::Active);
        assert_eq!(decide_steer(Harness::Antigravity.adapter(), true), SteerPlan::Active);
        assert_eq!((Harness::Antigravity.adapter().protocol.live_steering)(&agy_1_5), LiveSteering::Prompt);
        assert_eq!((Harness::Antigravity.adapter().protocol.live_steering)(&empty), LiveSteering::InterruptRestart);

        assert_eq!(decide_steer(Harness::Vibe.adapter(), false), SteerPlan::Active);
        assert_eq!(decide_steer(Harness::Vibe.adapter(), true), SteerPlan::Active);
        assert_eq!((Harness::Vibe.adapter().protocol.live_steering)(&steering_advertised), LiveSteering::InterruptRestart);
        assert_eq!((Harness::Vibe.adapter().protocol.live_steering)(&empty), LiveSteering::InterruptRestart);
    }

    #[tokio::test]
    async fn interrupt_restart_steer_cancels_and_dispatches_immediately_without_stopped_notice() {
        use std::io::BufRead;
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::OpenCode);
        let mut actor = actor(&host, &summary);
        let agent = connect(&mut actor);
        actor.live_steering = LiveSteering::InterruptRestart;
        let run = host.db.start_run(&summary.id, "opencode", None, None, None, Some(0));
        actor.generation = 1;
        actor.turn = Some(Turn { run, ordinal: 1, generation: 1, from: 0, hold: None, prompted: false, context_updated: false, paused_idle: None });

        // Steer mid-turn: enqueues at front and sends session/cancel immediately.
        actor.on_command(Command::Send(message("change direction"), true)).await;
        assert!(actor.steer_restarting);
        assert_eq!(actor.queue.len(), 1);
        assert_eq!(actor.queue[0].text, "change direction");

        let mut reader = std::io::BufReader::new(agent);
        reader.get_ref().set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let cancel: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(cancel["method"], "session/cancel");

        // When the cancelled turn settles, no "Stopped." notice is emitted and the steered prompt starts at once.
        actor.turn_ended(1, Ok(json!({"stopReason": "cancelled"}))).await;
        assert!(!actor.steer_restarting);
        assert!(actor.queue.is_empty());
        assert_eq!(actor.generation, 2);
        assert!(actor.turn.is_some());
        assert!(!actor.thread.entries.iter().any(|e| matches!(e, Entry::Notice { text, .. } if text == "Stopped.")));
        assert_eq!(actor.origins.get(&0), Some(&EntryOrigin::Steer));

        line.clear();
        reader.read_line(&mut line).unwrap();
        let prompt: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(prompt["method"], "session/prompt");
        assert_eq!(prompt["params"]["prompt"][0]["text"], "change direction");
    }

    #[tokio::test]
    async fn interrupt_restart_steer_dispatches_even_when_cancel_returns_rpc_error() {
        use std::io::BufRead;
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::OpenCode);
        let mut actor = actor(&host, &summary);
        let agent = connect(&mut actor);
        actor.live_steering = LiveSteering::InterruptRestart;
        let run = host.db.start_run(&summary.id, "opencode", None, None, None, Some(0));
        actor.generation = 1;
        actor.turn = Some(Turn {
            run,
            ordinal: 1,
            generation: 1,
            from: 0,
            hold: None,
            prompted: false,
            context_updated: false,
            paused_idle: None,
        });

        actor.on_command(Command::Send(message("pivot now"), true)).await;
        assert!(actor.steer_restarting);

        let mut reader = std::io::BufReader::new(agent);
        reader.get_ref().set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let cancel: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(cancel["method"], "session/cancel");

        // Some ACP adapters reject the cancelled session/prompt with an RPC error instead of stopReason=cancelled.
        actor.turn_ended(1, Err("Request cancelled".into())).await;
        assert!(!actor.steer_restarting);
        assert!(actor.queue.is_empty());
        assert_eq!(actor.generation, 2);
        assert!(actor.turn.is_some());
        assert!(!actor.thread.entries.iter().any(|e| matches!(e, Entry::Notice { error: true, .. })));
        assert_eq!(actor.origins.get(&0), Some(&EntryOrigin::Steer));

        line.clear();
        reader.read_line(&mut line).unwrap();
        let prompt: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(prompt["method"], "session/prompt");
        assert_eq!(prompt["params"]["prompt"][0]["text"], "pivot now");
    }

    #[tokio::test]
    async fn repeated_failures_and_loops_nudge_advisor_invisibly() {
        use std::io::BufRead;
        let (_dir, host) = host();
        let harnesses: Vec<crate::protocol::HarnessInfo> = serde_json::from_value(json!([
            {
                "harness": "claude",
                "name": "Claude Code",
                "enabled": true,
                "problem": null,
                "models": [{ "id": "claude-opus-4-6", "name": "Opus" }],
                "efforts": ["low", "medium", "high"],
                "permissions": ["read-only", "auto", "full-access"],
                "capabilities": [],
                "steering": "active",
                "steeringInterruptsTools": false,
                "steeringAcceptsAttachments": true,
                "commands": []
            }
        ]))
        .unwrap();
        *host.harnesses.lock().unwrap() = harnesses;
        let summary = session_thread(&host, Harness::Claude);
        let mut a1 = actor(&host, &summary);
        let agent = connect(&mut a1);
        a1.live_steering = LiveSteering::SessionSteering;
        let run = host.db.start_run(&summary.id, "claude", None, None, None, Some(0));
        a1.generation = 1;
        a1.turn = Some(Turn {
            run, ordinal: 1, generation: 1, from: 0, prompted: true, context_updated: false,
            hold: None, paused_idle: None,
        });

        let responder = tokio::task::spawn_blocking(move || {
            use std::io::Write;
            let mut reader = std::io::BufReader::new(agent);
            reader.get_ref().set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let steered: Value = serde_json::from_str(&line).unwrap();
            let reply = json!({ "jsonrpc": "2.0", "id": steered["id"], "result": { "outcome": "injected" } });
            writeln!(reader.get_mut(), "{reply}").unwrap();
            steered
        });

        let event = |update| AcpEvent::Update { session_id: None, update };
        for i in 1..=3 {
            let id = format!("fail-{i}");
            a1.on_event(event(json!({
                "sessionUpdate": "tool_call", "toolCallId": id, "kind": "execute",
                "title": format!("Bash test {i}"), "status": "in_progress",
                "rawInput": {"command": format!("cargo test case_{i}")}
            }))).await;
            a1.on_event(event(json!({
                "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "failed",
                "rawOutput": {"exitCode": 101}
            }))).await;
        }

        let steered = responder.await.unwrap();
        assert_eq!(steered["method"], "_session/steering");
        let nudge_text = steered["params"]["prompt"][0]["text"].as_str().unwrap().to_owned();
        assert!(crate::harness::thread::is_hidden_prompt(&nudge_text), "{nudge_text}");
        assert!(nudge_text.contains("ask_advisor"), "{nudge_text}");

        // Shows a compact one-line timeline notice after acknowledgment, with no Entry::User and nothing queued.
        assert!(!a1.thread.entries.iter().any(|e| matches!(e, Entry::User(_))));
        assert!(a1.thread.entries.iter().any(|e| matches!(
            e,
            Entry::Notice { text, error: false, .. } if text.contains("consult the advisor") && text.contains("3 consecutive tool failures")
        )));
        assert!(a1.queue.is_empty());

        // Even if the agent echoes the steered nudge back, expect_echo + is_hidden_prompt suppress it.
        a1.on_event(event(json!({
            "sessionUpdate": "user_message_chunk",
            "content": {"type": "text", "text": nudge_text}
        }))).await;
        assert!(!a1.thread.entries.iter().any(|e| matches!(e, Entry::User(_))));

        // On LiveSteering::Prompt (Antigravity) and InterruptRestart adapters, automated nudges never
        // advance `turn.generation` or cancel the running turn; they defer to the next prompt and emit
        // their timeline notice when that prompt is actually sent.
        let summary2 = session_thread(&host, Harness::Antigravity);
        let mut a2 = actor(&host, &summary2);
        let _agent2 = connect(&mut a2);
        a2.live_steering = LiveSteering::Prompt;
        let run2 = host.db.start_run(&summary2.id, "antigravity", None, None, None, Some(0));
        a2.generation = 1;
        a2.turn = Some(Turn {
            run: run2, ordinal: 1, generation: 1, from: 0, prompted: true, context_updated: false,
            hold: None, paused_idle: None,
        });
        // A failing [edit, execute] cycle: successful edits keep the failure streak below 3, so the
        // loop detector (which now requires a failure in the window) is what nudges. A cycle of
        // only successful calls would not nudge at all.
        for i in 1..=3 {
            let edit_id = format!("loop-edit-{i}");
            a2.on_event(event(json!({
                "sessionUpdate": "tool_call", "toolCallId": edit_id, "kind": "edit",
                "title": "Edit src/x.rs", "status": "completed"
            }))).await;
            let exec_id = format!("loop-exec-{i}");
            a2.on_event(event(json!({
                "sessionUpdate": "tool_call", "toolCallId": exec_id, "kind": "execute",
                "title": "Bash cargo check", "status": "in_progress",
                "rawInput": {"command": "cargo check"}
            }))).await;
            a2.on_event(event(json!({
                "sessionUpdate": "tool_call_update", "toolCallId": exec_id, "status": "failed",
                "rawOutput": {"exitCode": 101}
            }))).await;
        }
        assert!(!a2.steer_restarting);
        assert_eq!(a2.generation, 1, "automated nudge must not steal active turn generation");
        assert_eq!(a2.turn.as_ref().unwrap().generation, 1);
        assert!(a2.pending_advisor_nudge.as_ref().is_some_and(|n| n.prompt.contains("ask_advisor")));
        assert!(!a2.thread.entries.iter().any(|e| matches!(e, Entry::Notice { .. })));
        let blocks = a2.prompt_blocks("try another angle");
        assert_eq!(blocks[0]["text"], "try another angle");
        assert!(blocks.iter().skip(1).any(|b| b["text"].as_str().is_some_and(|t| t.contains("ask_advisor"))));
        assert!(a2.pending_advisor_nudge.is_none());
        assert!(a2.thread.entries.iter().any(|e| matches!(
            e,
            Entry::Notice { text, error: false, .. } if text.contains("consult the advisor") && text.contains("repeating tool calls")
        )));
    }

    #[tokio::test]
    async fn usage_pace_nudge_steers_with_visible_timeline_notice_and_peer_headroom() {
        use std::io::BufRead;
        let (_dir, host) = host();
        let harnesses: Vec<crate::protocol::HarnessInfo> = serde_json::from_value(json!([
            {
                "harness": "claude",
                "name": "Claude Code",
                "enabled": true,
                "problem": null,
                "models": [{ "id": "claude-opus-4-6", "name": "Opus" }],
                "efforts": ["low", "medium", "high"],
                "permissions": ["read-only", "auto", "full-access"],
                "capabilities": [],
                "steering": "active",
                "steeringInterruptsTools": false,
                "steeringAcceptsAttachments": true,
                "commands": []
            },
            {
                "harness": "codex",
                "name": "Codex",
                "enabled": true,
                "problem": null,
                "models": [{ "id": "gpt-6", "name": "GPT-6" }],
                "efforts": ["low", "medium", "high"],
                "permissions": ["read-only", "auto", "full-access"],
                "capabilities": [],
                "steering": "active",
                "steeringInterruptsTools": false,
                "steeringAcceptsAttachments": true,
                "commands": []
            }
        ]))
        .unwrap();
        *host.harnesses.lock().unwrap() = harnesses;
        let now = now_ms();
        let min = 60_000_i64;
        // Claude: 60m elapsed of 300m (20%) with 42% used -> +22 pts ahead.
        host.db.save_usage_window("claude", "five_hour", "5-hour", Some(42.0), Some(now + 240 * min), Some(300));
        // Codex: 60m elapsed of 300m (20%) with 8% used -> 12 pts behind (plenty of headroom).
        host.db.save_usage_window("codex", "five_hour", "5-hour", Some(8.0), Some(now + 240 * min), Some(300));

        let summary = session_thread(&host, Harness::Claude);
        let mut a1 = actor(&host, &summary);
        let agent = connect(&mut a1);
        a1.live_steering = LiveSteering::SessionSteering;
        let run = host.db.start_run(&summary.id, "claude", None, None, None, Some(0));
        a1.generation = 1;
        a1.turn = Some(Turn {
            run, ordinal: 1, generation: 1, from: 0, prompted: true, context_updated: false,
            hold: None, paused_idle: None,
        });

        let responder = tokio::task::spawn_blocking(move || {
            use std::io::Write;
            let mut reader = std::io::BufReader::new(agent);
            reader.get_ref().set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let steered: Value = serde_json::from_str(&line).unwrap();
            let reply = json!({ "jsonrpc": "2.0", "id": steered["id"], "result": { "outcome": "injected" } });
            writeln!(reader.get_mut(), "{reply}").unwrap();
            steered
        });

        a1.nudge_usage().await;

        let steered = responder.await.unwrap();
        assert_eq!(steered["method"], "_session/steering");
        let nudge_text = steered["params"]["prompt"][0]["text"].as_str().unwrap().to_owned();
        assert!(crate::harness::thread::is_hidden_prompt(&nudge_text), "{nudge_text}");
        assert!(nudge_text.contains("ahead of pace"), "{nudge_text}");
        assert!(nudge_text.contains("Codex (`codex`) [headroom]:"), "{nudge_text}");
        assert!(nudge_text.contains("spawn_subagent"), "{nudge_text}");
        assert!(a1.thread.entries.iter().any(|e| matches!(
            e,
            Entry::Notice { text, error: false, .. } if text.contains("Usage pacing is ahead")
        )));
        assert!(!a1.thread.entries.iter().any(|e| matches!(e, Entry::User(_))));

        // Rejected live steer (`promptRequired`) emits NO premature notice, does NOT consume the pace tier,
        // and re-evaluates live settings at the next prompt (so toggling the setting off suppresses it).
        let summary2 = session_thread(&host, Harness::Claude);
        let mut a2 = actor(&host, &summary2);
        let agent2 = connect(&mut a2);
        a2.live_steering = LiveSteering::SessionSteering;
        let run2 = host.db.start_run(&summary2.id, "claude", None, None, None, Some(0));
        a2.generation = 1;
        a2.turn = Some(Turn {
            run: run2, ordinal: 1, generation: 1, from: 0, prompted: true, context_updated: false,
            hold: None, paused_idle: None,
        });
        let rejecter = tokio::task::spawn_blocking(move || {
            use std::io::Write;
            let mut reader = std::io::BufReader::new(agent2);
            reader.get_ref().set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let steered: Value = serde_json::from_str(&line).unwrap();
            let reply = json!({ "jsonrpc": "2.0", "id": steered["id"], "result": { "outcome": "promptRequired" } });
            writeln!(reader.get_mut(), "{reply}").unwrap();
        });
        a2.nudge_usage().await;
        rejecter.await.unwrap();
        assert!(!a2.thread.entries.iter().any(|e| matches!(e, Entry::Notice { .. })));

        // Disabling `notify_model_on_limit` before the next turn suppresses the deferred re-evaluation.
        host.set_settings(&[("notify_model_on_limit".into(), json!(false))]).unwrap();
        let blocks_off = a2.prompt_blocks("next step");
        assert_eq!(blocks_off.len(), 1);
        assert!(!a2.thread.entries.iter().any(|e| matches!(e, Entry::Notice { .. })));

        // Re-enabling lets the next turn attach the fresh pace notice and emit its timeline notice once.
        host.set_settings(&[("notify_model_on_limit".into(), json!(true))]).unwrap();
        let blocks_on = a2.prompt_blocks("next step");
        assert!(blocks_on.iter().skip(1).any(|b| b["text"].as_str().is_some_and(|t| t.contains("ahead of pace"))));
        assert!(a2.thread.entries.iter().any(|e| matches!(
            e,
            Entry::Notice { text, error: false, .. } if text.contains("Usage pacing is ahead")
        )));

        // LiveSteering::Prompt (Antigravity) never advances turn.generation for a mid-turn pace nudge.
        let summary3 = session_thread(&host, Harness::Claude);
        let mut a3 = actor(&host, &summary3);
        let _agent3 = connect(&mut a3);
        a3.live_steering = LiveSteering::Prompt;
        let run3 = host.db.start_run(&summary3.id, "claude", None, None, None, Some(0));
        a3.generation = 1;
        a3.turn = Some(Turn {
            run: run3, ordinal: 1, generation: 1, from: 0, prompted: true, context_updated: false,
            hold: None, paused_idle: None,
        });
        a3.nudge_usage().await;
        assert_eq!(a3.generation, 1);
        assert_eq!(a3.turn.as_ref().unwrap().generation, 1);
        assert!(!a3.thread.entries.iter().any(|e| matches!(e, Entry::Notice { .. })));

        // Subagents never receive pace nudges even when the setting is enabled.
        let mut child = crate::host::new_thread(&summary.cwd, summary.project_id.clone(), Harness::Claude);
        child.parent_id = Some(summary.id.clone());
        host.db.insert_thread(&child).unwrap();
        let mut a4 = actor(&host, &child);
        assert!(a4.evaluate_usage_pace().is_none());
    }

    #[tokio::test]
    async fn retry_echo_with_source_control_preference_does_not_duplicate_user_message() {
        let (_dir, host) = host();
        host.set_settings(&[("disable_agent_attribution".into(), json!(true))]).unwrap();

        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        let retry_text = "Please retry this request:\n\nchange the worktree please";
        let mut msg = message(retry_text);
        msg.origin = Some(EntryOrigin::Retry { model: None, thinking: None });

        actor.on_command(Command::Send(msg, false)).await;
        // Agent echoes the full prompt (retry prefix + user text + injected Source control preference).
        let echoed = format!("{retry_text}{}", crate::harness::thread::SOURCE_CONTROL_PREFERENCE);
        actor.on_event(update(json!({
            "sessionUpdate": "user_message_chunk",
            "content": { "type": "text", "text": echoed }
        }))).await;

        assert_eq!(actor.thread.entries, [Entry::User(retry_text.into())]);
    }

    #[tokio::test]
    async fn agent_mentions_attach_after_streaming() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);
        for text in ["[PR #123 details](https://github.com/org/repo/pull/1", "23) fixes issue #42."] {
            actor.on_event(update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}))).await;
        }
        actor.finish_turn(Ok(json!({"stopReason":"end_turn"}))).await;
        let items = host.db.attached_github(&summary.id);
        assert_eq!(items.len(), 2);
        assert!(items.iter().any(|i| i.pull && i.number == 123 && i.repo.as_deref() == Some("org/repo")));
        assert!(items.iter().any(|i| !i.pull && i.number == 42));
    }

    #[tokio::test]
    async fn live_github_activity_attaches_only_successful_targets_and_respects_the_switch() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Codex);
        let mut actor = actor(&host, &summary);
        let repo = git2::Repository::init(&actor.cwd).unwrap();
        repo.remote("origin", "git@github.com:Org/Example.git").unwrap();
        let event = |update| AcpEvent::Update { session_id: None, update };
        let start = |id, cmd| event(json!({
            "sessionUpdate":"tool_call", "toolCallId":id, "kind":"execute", "status":"in_progress",
            "rawInput":{"cmd":cmd}
        }));
        let finish = |id, status, output| event(json!({
            "sessionUpdate":"tool_call_update", "toolCallId":id, "status":status, "rawOutput":{"stdout":output}
        }));
        actor.on_event(start("1", "gh pr create --title test")).await;
        assert!(host.live_state(&summary.id).attached_github.is_empty());
        actor.on_event(finish("1", "completed", "https://github.com/org/example/pull/42\n")).await;
        actor.on_event(start("2", "gh pr checks 42")).await;
        actor.on_event(finish("2", "completed", "")).await;
        actor.on_event(start("3", "gh issue view 99")).await;
        actor.on_event(finish("3", "failed", "")).await;
        actor.on_event(start("4", "gh issue list")).await;
        actor.on_event(finish("4", "completed", "https://github.com/org/example/issues/78")).await;
        actor.on_event(event(json!({
            "sessionUpdate":"tool_call", "toolCallId":"5", "kind":"execute", "status":"in_progress",
            "title":"mcp.codex_apps.github_create_issue",
            "rawInput":{"server":"codex_apps","tool":"github_create_issue","arguments":{"repository_full_name":"Other/Repo"}}
        }))).await;
        actor.on_event(event(json!({
            "sessionUpdate":"tool_call_update", "toolCallId":"5", "status":"completed",
            "rawOutput":{"structuredContent":{"number":19}}
        }))).await;
        let other = host.data.join("other");
        git2::Repository::init(&other).unwrap().remote("origin", "https://github.com/acme/docs.git").unwrap();
        actor.on_event(event(json!({
            "sessionUpdate":"tool_call", "toolCallId":"dir", "status":"in_progress", "kind":"execute",
            "rawInput":{"cmd":"gh issue view 8", "workdir":other}
        }))).await;
        actor.on_event(finish("dir", "completed", "")).await;
        repo.remote("upstream", "git@github.com:Upstream/Example.git").unwrap();
        actor.on_event(start("fork", "gh pr view 9 --repo Org/Example")).await;
        actor.on_event(finish("fork", "completed", "")).await;
        host.set_setting("m4code_tools_off", json!(["github"])).unwrap();
        actor.on_event(start("6", "gh issue view 71")).await;
        actor.on_event(finish("6", "completed", "")).await;
        let items = host.live_state(&summary.id).attached_github;
        assert_eq!(items.len(), 4, "{items:?}");
        assert!(items[0].matches(None, true, 42));
        assert!(items[1].matches(Some("Other/Repo"), false, 19));
        assert!(items[2].matches(Some("acme/docs"), false, 8));
        assert!(items[3].matches(Some("Org/Example"), true, 9));
    }

    #[tokio::test]
    async fn native_subagent_is_projected_as_a_child_thread_with_live_entries() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Claude);
        let mut actor = actor(&host, &summary);
        actor.session_id = Some("s1".into());

        // 1. Parent launches a native Agent subagent.
        actor
            .on_event(AcpEvent::Update {
                session_id: Some("s1".into()),
                update: json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call_sub_1",
                    "title": "Audit MCP wiring",
                    "kind": "think",
                    "status": "in_progress",
                    "rawInput": {
                        "subagent_type": "Explore",
                        "description": "Audit MCP wiring",
                        "prompt": "Find where MCP tools are configured."
                    },
                    "_meta": { "m4code": { "subagent": "Explore" } }
                }),
            })
            .await;

        let child_id = match actor.thread.entries.first() {
            Some(Entry::Tool(call)) => call.child_thread_id.clone().expect("parent call links to child thread"),
            other => panic!("expected parent tool call, got {other:?}"),
        };
        let child_row = host.db.thread(&child_id).expect("child thread persisted");
        assert_eq!(child_row.parent_id.as_deref(), Some(summary.id.as_str()));
        assert!(child_row.native);
        assert!(!child_row.side);
        assert_eq!(child_row.title, "Audit MCP wiring");
        assert_eq!(child_row.status, ThreadStatus::Working);

        // 2. Child streams an internal tool call and assistant reply routed via `_meta.m4code.subagentCallId`.
        actor
            .on_event(AcpEvent::Update {
                session_id: Some("s1".into()),
                update: json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "child_read_1",
                    "title": "Read src/mcp/mod.rs",
                    "kind": "read",
                    "status": "completed",
                    "_meta": { "m4code": { "subagentCallId": "call_sub_1" } }
                }),
            })
            .await;
        actor
            .on_event(AcpEvent::Update {
                session_id: Some("s1".into()),
                update: json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "MCP tools are configured in session.rs." },
                    "_meta": { "m4code": { "subagentCallId": "call_sub_1" } }
                }),
            })
            .await;

        // 3. Parent tool call completes.
        actor
            .on_event(AcpEvent::Update {
                session_id: Some("s1".into()),
                update: json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call_sub_1",
                    "status": "completed"
                }),
            })
            .await;
        actor.flush_publish();
        actor.save();

        // Parent timeline holds the subagent tool call and its spawn notice (child's internal steps stay on the child).
        assert_eq!(actor.thread.entries.len(), 2);
        assert!(actor.thread.entries.iter().any(|e| matches!(e, Entry::Notice { text, error: false, .. } if text.starts_with("Spawned subagent "))));
        // Child thread holds prompt + child's internal tool call + child's assistant reply, and settled to Idle.
        let child_row = host.db.thread(&child_id).unwrap();
        assert_eq!(child_row.status, ThreadStatus::Idle);
        let child_entries = host.db.entries(&child_id);
        assert!(matches!(child_entries.first(), Some(Entry::User(p)) if p == "Find where MCP tools are configured."));
        assert!(child_entries.iter().any(|e| matches!(e, Entry::Tool(t) if t.id == "child_read_1")));
        assert!(child_entries.iter().any(|e| matches!(e, Entry::Agent(t) if t.contains("session.rs"))));
    }

    #[tokio::test]
    async fn antigravity_native_subagent_stays_working_until_it_reports_back() {
        let (_dir, host) = host();
        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);

        // 1. Antigravity invokes a native subagent and the tool call returns immediately with conversationId.
        actor
            .on_event(update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "agy_sub_1",
                "title": "invoke_subagent",
                "kind": "other",
                "status": "in_progress",
                "rawInput": { "Role": "Layout Researcher", "Prompt": "Find the layout bug.", "TypeName": "research" }
            })))
            .await;
        actor
            .on_event(update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "agy_sub_1",
                "status": "completed",
                "content": [{
                    "type": "content",
                    "content": {
                        "type": "text",
                        "text": "Created the following subagent:\n{\n  \"conversationId\": \"conv-agy-123\"\n}\nThe subagent will send you a message when it has completed its task."
                    }
                }]
            })))
            .await;
        actor.flush_publish();
        actor.save();

        let child_id = actor
            .thread
            .entries
            .iter()
            .find_map(|e| match e {
                Entry::Tool(call) if call.id == "agy_sub_1" => call.child_thread_id.clone(),
                _ => None,
            })
            .expect("projected child thread id");
        assert_eq!(
            host.db.thread(&child_id).unwrap().status,
            ThreadStatus::Working,
            "invoke_subagent returning conversationId must not solve the subagent instantly"
        );
        assert!(
            !host.db.entries(&child_id).iter().any(|e| matches!(e, Entry::Agent(_))),
            "launch confirmation JSON must not be recorded as the subagent's final reply"
        );

        actor.on_event(update(json!({
            "sessionUpdate": "tool_call", "title": "manage_subagents", "toolCallId": "stop",
            "status": "in_progress", "rawInput": { "Action": "kill_all" }
        }))).await;
        assert_eq!(host.db.thread(&child_id).unwrap().status, ThreadStatus::Working);
        actor.on_event(update(json!({
            "sessionUpdate": "tool_call_update", "toolCallId": "stop", "status": "failed"
        }))).await;
        assert_eq!(host.db.thread(&child_id).unwrap().status, ThreadStatus::Working);

        // 2. Parent's turn ending while waiting must not close the background subagent.
        actor.settle_running_tools(false);
        assert_eq!(host.db.thread(&child_id).unwrap().status, ThreadStatus::Working);

        // 3. When Antigravity delivers a message from sender=conv-agy-123, the subagent settles to Idle.
        actor
            .on_event(update(json!({
                "sessionUpdate": "user_message_chunk",
                "content": {
                    "type": "text",
                    "text": "[Message] timestamp=2026-12-14T17:00:00Z sender=conv-agy-123 content=Found the bug."
                }
            })))
            .await;
        assert_eq!(host.db.thread(&child_id).unwrap().status, ThreadStatus::Idle);
    }

    #[tokio::test]
    async fn codex_acp_standard_subagent_sessions_project_into_live_child_threads() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let summary = session_thread(&host, Harness::Codex);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);

        let child_sid = "acp-session:subagent:worker";
        // 1. Codex announces a subagent via ACP `subagent_update` on the parent session.
        actor
            .on_event(update(json!({
                "sessionUpdate": "subagent_update",
                "sessionId": child_sid,
                "title": "Explorer",
                "description": "explorer",
                "capabilities": {}
            })))
            .await;
        actor
            .on_event(update(json!({
                "sessionUpdate": "subagent_update",
                "sessionId": child_sid,
                "state": { "state": "running" }
            })))
            .await;

        let child_row = host
            .db
            .threads()
            .into_iter()
            .find(|t| t.parent_id.as_deref() == Some(summary.id.as_str()))
            .expect("projected Codex subagent child thread");
        assert!(child_row.native);
        assert_eq!(child_row.harness, Harness::Codex);
        assert_eq!(child_row.title, "Explorer");
        assert_eq!(child_row.status, ThreadStatus::Working);

        // 2. Child receives delegation prompt, model config, tool call and reply on its own ACP sessionId.
        let child_update = |payload: Value| AcpEvent::Update {
            session_id: Some(child_sid.into()),
            update: payload,
        };
        actor
            .on_event(child_update(json!({
                "sessionUpdate": "session_message",
                "messageId": "m-1",
                "senderSessionId": "acp-session",
                "recipientSessionId": child_sid,
                "content": [{ "type": "text", "text": "Inspect the sidebar code" }]
            })))
            .await;
        actor
            .on_event(child_update(json!({
                "sessionUpdate": "config_option_update",
                "configOptions": [{
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "gpt-5.3-codex"
                }]
            })))
            .await;
        actor
            .on_event(child_update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "c-tool-1",
                "title": "Read session.rs",
                "kind": "read",
                "status": "in_progress"
            })))
            .await;
        actor
            .on_event(child_update(json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Found the root cause." }
            })))
            .await;
        actor.flush_publish();
        actor.save();

        assert_eq!(host.db.thread(&child_row.id).unwrap().model.as_deref(), Some("gpt-5.3-codex"));
        let child_entries = host.db.entries(&child_row.id);
        assert!(child_entries.iter().any(|e| matches!(e, Entry::User(t) if t == "Inspect the sidebar code")));
        assert!(child_entries.iter().any(|e| matches!(e, Entry::Tool(c) if c.id == "c-tool-1")));
        assert!(child_entries.iter().any(|e| matches!(e, Entry::Agent(t) if t == "Found the root cause.")));
        assert!(!actor.thread.entries.iter().any(|e| matches!(e, Entry::Tool(c) if c.id == "c-tool-1")));

        // 3. Parent turn ending while the child is still running must not close the child.
        actor.settle_running_tools(false);
        assert_eq!(host.db.thread(&child_row.id).unwrap().status, ThreadStatus::Working);

        // 4. Child completes, then runs a follow-up turn that fails.
        actor
            .on_event(update(json!({
                "sessionUpdate": "subagent_update",
                "sessionId": child_sid,
                "state": { "state": "idle", "stopReason": "end_turn" }
            })))
            .await;
        assert_eq!(host.db.thread(&child_row.id).unwrap().status, ThreadStatus::Idle);

        actor
            .on_event(update(json!({
                "sessionUpdate": "subagent_update",
                "sessionId": child_sid,
                "state": { "state": "running" }
            })))
            .await;
        assert_eq!(host.db.thread(&child_row.id).unwrap().status, ThreadStatus::Working);

        actor
            .on_event(update(json!({
                "sessionUpdate": "subagent_update",
                "sessionId": child_sid,
                "state": { "state": "idle", "stopReason": "error", "error": { "message": "Timed out" } }
            })))
            .await;
        let failed = host.db.thread(&child_row.id).unwrap();
        assert_eq!(failed.status, ThreadStatus::Failed);
        assert_eq!(failed.status_reason.as_deref(), Some("Timed out"));
    }

    #[tokio::test]
    async fn antigravity_prefixed_titles_and_forwarded_child_tools_project_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let summary = session_thread(&host, Harness::Antigravity);
        let mut actor = actor(&host, &summary);
        let _agent = connect(&mut actor);

        actor
            .on_event(update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "agy_sub_2",
                "title": "Run invoke_subagent",
                "kind": "other",
                "status": "in_progress",
                "rawInput": { "Role": "Diff Reviewer", "Prompt": "Review changes." }
            })))
            .await;
        actor
            .on_event(update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "agy_sub_2",
                "status": "completed",
                "content": [{
                    "type": "content",
                    "content": { "type": "text", "text": "Created the following subagent:\n{\"conversationId\":\"conv-agy-999\"}" }
                }]
            })))
            .await;
        // Forwarded child tool call arrives on root with `<conversationId>:<toolCallId>`.
        actor
            .on_event(update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "conv-agy-999:read-1",
                "title": "Read lib.rs",
                "kind": "read",
                "status": "in_progress"
            })))
            .await;
        actor.flush_publish();
        actor.save();

        let child = host
            .db
            .threads()
            .into_iter()
            .find(|t| t.parent_id.as_deref() == Some(summary.id.as_str()))
            .expect("projected Antigravity subagent");
        assert_eq!(child.title, "Diff Reviewer");
        assert!(host.db.entries(&child.id).iter().any(|e| matches!(e, Entry::Tool(c) if c.id == "conv-agy-999:read-1")));
        assert!(!actor.thread.entries.iter().any(|e| matches!(e, Entry::Tool(c) if c.id == "conv-agy-999:read-1")));

        // Prefixed `Run manage_subagents` settles the child.
        actor
            .on_event(update(json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "kill-1",
                "title": "Run manage_subagents",
                "status": "in_progress",
                "rawInput": { "Action": "kill", "ConversationIds": ["conv-agy-999"] }
            })))
            .await;
        actor
            .on_event(update(json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "kill-1",
                "status": "completed"
            })))
            .await;
        let killed = host.db.thread(&child.id).unwrap();
        assert_eq!(killed.status, ThreadStatus::Closed);
        assert_eq!(killed.status_reason.as_deref(), Some("Stopped"));
    }
}
