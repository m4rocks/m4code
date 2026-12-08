//! One live agent session, owned by the host and independent of any window (issue §4, lifetime rules). Each thread
//! with a running agent has one actor task: it owns the ACP connection and the conversation model, takes commands
//! from the RPC layer, and publishes entry, state and summary events. Lifted from the legacy `ThreadView`
//! (`legacy-gpui:src/thread/mod.rs`): `open`, `launch_session`, `on_event`, `steer` and `send_next`.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt;
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::harness::acp::{self, Connection, ElicitationField, ElicitationKind, Event as AcpEvent, Launch};
use crate::harness::permission::Permission;
use crate::harness::thread::{Entry, Thread, ToolStatus};
use crate::harness::{Harness, Reopen};
use crate::protocol::{Checkpoint, ContextUse, Event, NotifyKind, PendingRequest, PermissionOption, QueuedMessage, ThreadState, ThreadStatus};
use crate::store::db::{Tokens, now_ms};

use super::Host;

#[derive(Debug)]
pub enum Command {
    Send(QueuedMessage, bool),
    Interrupt,
    Approve { request_id: String, option_id: Option<String> },
    Answer { request_id: String, answers: Option<Map<String, Value>> },
    SetOption { category: String, value: String },
    SetPermission(Permission),
    Compact,
    RemoveQueued(String),
    EditQueued(String, String),
    /// Cut the conversation to `len` entries (a rewind); the agent's own history is reset with a fresh session.
    Truncate(usize),
    /// A question from one of m4code's own tools (`ask_user`), not from ACP: the answers go back over `reply`, and a
    /// dismissal or an interrupt drops it.
    Ask { shown: PendingRequest, reply: oneshot::Sender<Map<String, Value>> },
    Stop,
}

#[derive(Clone)]
pub struct Handle {
    tx: mpsc::UnboundedSender<Command>,
}

impl Handle {
    pub fn send(&self, command: Command) -> bool {
        self.tx.send(command).is_ok()
    }
}

/// A request the agent made and is waiting on.
struct Waiting {
    shown: PendingRequest,
    acp_id: Value,
    /// For a question: the field names in order, to build the reply's `content`.
    fields: Vec<ElicitationField>,
    /// Set for a question m4code's own tool asked; the answer goes here instead of to the agent over ACP.
    reply: Option<oneshot::Sender<Map<String, Value>>>,
}

struct Turn {
    run: i64,
    ordinal: u32,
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
    queue: VecDeque<QueuedMessage>,
    turn: Option<Turn>,
    turn_started_at: Option<i64>,
    /// Entries changed since the last save.
    dirty: Option<usize>,
    config_errors: Vec<String>,
    last_state: Option<ThreadState>,
    events_tx: futures::channel::mpsc::UnboundedSender<AcpEvent>,
    events: futures::channel::mpsc::UnboundedReceiver<AcpEvent>,
    /// Seed the next prompt with the transcript, because the agent's own memory of it was lost (a rewind or a handoff).
    seed_history: bool,
}

pub fn spawn(host: Arc<Host>, id: String) -> Handle {
    let (tx, rx) = mpsc::unbounded_channel();
    let handle = Handle { tx };
    tokio::spawn(run(host, id, rx));
    handle
}

async fn run(host: Arc<Host>, id: String, mut commands: mpsc::UnboundedReceiver<Command>) {
    let Some(summary) = host.db.thread(&id) else { return };
    let (events_tx, events) = futures::channel::mpsc::unbounded();
    let mut thread = Thread::default();
    thread.entries = host.db.entries(&id);
    thread.settle_notices();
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
        queue: host.db.queued(&id).into(),
        turn: None,
        turn_started_at: None,
        dirty: None,
        config_errors: vec![],
        last_state: None,
        events_tx,
        events,
        seed_history: false,
    };
    let seeded = host.db.thread_meta(&id)["seedHistory"].as_bool() == Some(true);
    actor.seed_history = seeded;
    actor.settle_running_tools();
    let opened = actor.open(&summary).await;
    if let Err(why) = opened {
        actor.fail(why);
    } else {
        actor.set_status(ThreadStatus::Idle, None);
        actor.send_next().await;
    }
    actor.publish_state();
    let mut flush = tokio::time::interval(Duration::from_millis(250));
    flush.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            command = commands.recv() => {
                let Some(command) = command else { break };
                if matches!(command, Command::Stop) {
                    break;
                }
                actor.on_command(command).await;
            }
            event = actor.events.next() => {
                let Some(event) = event else { break };
                actor.on_event(event).await;
            }
            _ = flush.tick() => actor.save(),
        }
        actor.publish_state();
    }
    actor.shutdown();
    host.forget_session(&id);
}

impl Actor {
    // ---- startup ------------------------------------------------------------------------------------------------

    async fn open(&mut self, summary: &crate::protocol::ThreadSummary) -> Result<(), String> {
        self.set_status(ThreadStatus::Starting, None);
        let settings = self.host.settings();
        let adapter = self.harness.adapter();
        let mut plan = crate::harness::SessionPlan {
            off: crate::mcp::tools_off(&settings.m4code_tools_off, adapter.mcp_off),
            ..Default::default()
        };
        if !adapter.fallback_question {
            plan.off.push("ask_user");
        }
        let input = crate::harness::SessionInput {
            record: &self.id,
            cwd: &self.cwd,
            session_id: self.session_id.as_deref(),
            name: Some(summary.title.clone()),
            child_edits: None,
            settings: &settings,
            executable_override: settings.executable_path(self.harness),
            chrome: false,
        };
        // Tests and the dev runner point every harness at one fake agent, which needs none of the harness's setup.
        let override_server = std::env::var("M4CODE_ACP_SERVER").ok().filter(|s| !s.is_empty());
        if override_server.is_none() {
            (adapter.prepare)(&input, &mut plan)?;
        }
        let tools = crate::mcp::session::SessionTools::new(&self.id, &self.cwd, None, &plan.off, &[]);
        if override_server.is_none() && let Ok(mut tools) = tools {
            tools.load_workspace();
            (adapter.configure_mcp)(&tools, &mut plan)?;
        }
        let mut options: Vec<(String, String)> = vec![];
        if let Some(model) = summary.model.clone().filter(|m| !m.is_empty()) {
            options.push(("model".into(), model));
        }
        if let Some(effort) = summary.effort.clone() {
            options.push(("thought_level".into(), effort));
        }
        options.extend(plan.options.iter().map(|(k, v)| (k.to_string(), v.clone())));
        let permission = plan.permission.or(summary.permission);
        let full_access = adapter.full_access_relaunch && permission == Some(Permission::FullAccess);
        let model = options.iter().find(|(k, _)| k == "model").map(|(_, v)| v.as_str());
        let mut args = plan.args.clone();
        args.extend((adapter.launch_args)(model, full_access));
        let (program, mut server_args) = match override_server {
            Some(server) => {
                let mut parts = server.split_whitespace().map(String::from);
                (PathBuf::from(parts.next().unwrap_or_default()), parts.collect())
            }
            None => (adapter.server)()?,
        };
        server_args.extend(args);
        let launch = Launch { program, args: server_args, cwd: self.cwd.clone(), env: plan.env.clone() };
        let connection = Arc::new(Connection::start(&launch, self.events_tx.clone())?);
        self.connection = Some(connection.clone());
        let initialized = deadline("starting the agent", connection.request("initialize", acp::initialize_params())).await
            .map_err(|e| format!("{} didn't start: {e}", self.harness.name()))?;
        self.capabilities = initialized["agentCapabilities"].clone();
        let mut params = json!({"cwd": self.cwd, "mcpServers": plan.mcp_servers, "_meta": plan.meta});
        acp::set_initial_mode(&mut params, &self.capabilities, permission.and_then(|p| p.native(self.harness)));
        let result = match self.session_id.clone() {
            Some(id) => {
                params["sessionId"] = json!(id);
                let method = match acp::reopen_method(&self.capabilities, adapter.reopen) {
                    Ok(Reopen::Load) => "session/load",
                    Ok(Reopen::Resume) => "session/resume",
                    Err(why) => return Err(format!("{} cannot reopen this session: {why}.", self.harness.name())),
                };
                // A load replays history the store already holds; drop the replay.
                let before = self.thread.entries.clone();
                let result = deadline("opening the session", connection.request(method, params.clone())).await;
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
                        let result = deadline("starting a session", connection.request("session/new", params)).await
                            .map_err(|e| format!("{} couldn't start a session: {e}", self.harness.name()))?;
                        self.adopt_session(&result)?;
                        result
                    }
                }
            }
            None => {
                let result = deadline("starting a session", connection.request("session/new", params)).await
                    .map_err(|e| format!("{} couldn't start a session: {e}", self.harness.name()))?;
                self.adopt_session(&result)?;
                result
            }
        };
        self.thread.apply_session(&result);
        options.sort_by_key(|(category, _)| category != "model");
        for (category, value) in options {
            self.apply_option(&category, &value).await;
        }
        if let Some(permission) = permission {
            self.apply_permission(permission).await;
        }
        Ok(())
    }

    fn adopt_session(&mut self, result: &Value) -> Result<(), String> {
        let id = result["sessionId"].as_str().ok_or("the agent named no session")?.to_string();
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
                AcpEvent::Update { update, .. } if is_conversation_update(&update) => {}
                AcpEvent::Update { update, .. } => { self.thread.apply(&update); }
                other => deferred.push(other),
            }
        }
        self.thread.entries = before;
        for event in deferred {
            Box::pin(self.on_event(event)).await;
        }
    }

    async fn apply_option(&mut self, category: &str, value: &str) {
        let Some(option) = self.thread.option(category).cloned() else {
            if category == "model" && !value.is_empty() {
                // Older adapters take the model through `session/set_model`.
                if let (Some(c), Some(sid)) = (&self.connection, &self.session_id)
                    && c.request("session/set_model", json!({"sessionId": sid, "modelId": value})).await.is_err()
                {
                    self.config_errors.push(format!("{} kept its own model instead of {value}.", self.harness.name()));
                }
            }
            if category == "mode" && !value.is_empty() {
                // Agents that report only ACP modes switch through `session/set_mode`.
                if let (Some(c), Some(sid)) = (&self.connection, &self.session_id)
                    && c.request("session/set_mode", json!({"sessionId": sid, "modeId": value})).await.is_ok()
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
        let (Some(connection), Some(sid)) = (self.connection.clone(), self.session_id.clone()) else { return };
        let reply = deadline("applying session options", connection.request("session/set_config_option", json!({"sessionId": sid, "configId": option.id, "value": value}))).await;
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
            Err(why) => self.config_errors.push(format!("{} could not be set to {value}: {why}", option.name)),
        }
        self.sync_summary_options();
    }

    async fn apply_permission(&mut self, permission: Permission) {
        let Some(mode) = permission.listed(self.harness, &self.thread.modes) else {
            self.config_errors.push(format!("{} has no {} mode.", self.harness.name(), permission.label()));
            return;
        };
        if self.thread.mode.as_deref() == Some(mode) {
            return;
        }
        let (Some(connection), Some(sid)) = (self.connection.clone(), self.session_id.clone()) else { return };
        let config = self.thread.option("mode").map(|o| o.id.clone());
        let request = match config {
            Some(id) => connection.request("session/set_config_option", json!({"sessionId": sid, "configId": id, "value": mode})),
            None => connection.request("session/set_mode", json!({"sessionId": sid, "modeId": mode})),
        };
        match deadline("applying permissions", request).await {
            Ok(result) => {
                self.thread.apply_session(&result);
                self.thread.mode = Some(mode.to_string());
            }
            Err(why) => self.config_errors.push(format!("Permissions stayed as they were: {why}")),
        }
    }

    /// Mirror the live model, effort and permission onto the thread's row.
    fn sync_summary_options(&mut self) {
        let Some(mut summary) = self.host.db.thread(&self.id) else { return };
        if let Some(model) = self.thread.option("model") {
            summary.model = Some(model.current.clone());
        }
        if let Some(effort) = self.thread.option("thought_level") {
            summary.effort = Some(effort.current.clone());
        }
        if let Some(mode) = &self.thread.mode {
            summary.permission = Permission::ALL.into_iter().find(|p| p.native(self.harness) == Some(mode.as_str())).or(summary.permission);
        }
        self.host.save_thread(summary);
    }

    // ---- commands -----------------------------------------------------------------------------------------------

    async fn on_command(&mut self, command: Command) {
        match command {
            Command::Send(message, steer) => {
                if self.turn.is_some() && steer && self.can_steer() {
                    self.steer(message).await;
                } else {
                    self.host.db.enqueue(&self.id, &message);
                    self.queue.push_back(message);
                    self.send_next().await;
                }
            }
            Command::Interrupt => self.interrupt(),
            Command::Approve { request_id, option_id } => {
                if let Some(at) = self.waiting.iter().position(|w| w.shown.id() == request_id) {
                    let waiting = self.waiting.remove(at);
                    if let Some(c) = &self.connection {
                        c.respond(waiting.acp_id, acp::permission_outcome(option_id.as_deref()));
                    }
                    self.after_answer();
                }
            }
            Command::Answer { request_id, answers } => {
                if let Some(at) = self.waiting.iter().position(|w| w.shown.id() == request_id) {
                    let waiting = self.waiting.remove(at);
                    if let Some(reply) = waiting.reply {
                        if let Some(answers) = answers {
                            let _ = reply.send(answers);
                        }
                        self.after_answer();
                        return;
                    }
                    let reply = match answers {
                        None => acp::elicitation_cancel(),
                        Some(answers) => {
                            let mut content = Map::new();
                            for field in &waiting.fields {
                                if let Some(value) = answers.get(&field.field) {
                                    content.insert(field.field.clone(), match field.kind {
                                        ElicitationKind::Boolean => json!(value.as_bool().or_else(|| value.as_str().map(|s| s == "true")).unwrap_or(false)),
                                        _ => value.clone(),
                                    });
                                }
                            }
                            acp::elicitation_accept(content)
                        }
                    };
                    if let Some(c) = &self.connection {
                        c.respond(waiting.acp_id, reply);
                    }
                    self.after_answer();
                }
            }
            Command::SetOption { category, value } => {
                if self.connection.is_some() {
                    self.apply_option(&category, &value).await;
                }
            }
            Command::SetPermission(permission) => {
                if self.connection.is_some() {
                    self.apply_permission(permission).await;
                    self.sync_summary_options();
                }
            }
            Command::Compact => {
                let command = self.harness.adapter().compact_command.unwrap_or("/compact");
                let message = QueuedMessage { id: uuid::Uuid::now_v7().to_string(), text: command.into(), attachments: vec![], created_at: now_ms() };
                self.queue.push_front(message);
                self.send_next().await;
            }
            Command::RemoveQueued(id) => {
                self.queue.retain(|m| m.id != id);
                self.host.db.set_queued(&id, "cancelled", None);
            }
            Command::EditQueued(id, text) => {
                if let Some(m) = self.queue.iter_mut().find(|m| m.id == id) {
                    m.text = text.clone();
                    self.host.db.set_queued(&id, "queued", Some(&text));
                }
            }
            Command::Truncate(len) => {
                self.interrupt();
                self.thread.entries.truncate(len);
                self.dirty = Some(self.dirty.map_or(len, |d| d.min(len)));
                self.save();
                self.host.publish_thread(Event::Truncate { thread_id: self.id.clone(), len: len as u32 }, &self.id);
                self.seed_history = !self.thread.entries.is_empty();
                self.host.db.set_session_id(&self.id, None);
                // A fresh session forgets what was cut; the next prompt carries what is left.
                if let Some(c) = self.connection.take() {
                    c.terminate();
                }
                self.session_id = None;
                let mut meta = self.host.db.thread_meta(&self.id);
                meta["seedHistory"] = json!(self.seed_history);
                self.host.db.set_thread_meta(&self.id, &meta);
                if let Some(summary) = self.host.db.thread(&self.id)
                    && let Err(why) = self.open(&summary).await
                {
                    self.fail(why);
                    return;
                }
                self.set_status(ThreadStatus::Idle, None);
            }
            Command::Ask { shown, reply } => {
                let fields = match &shown {
                    PendingRequest::Question { fields, .. } => fields.clone(),
                    PendingRequest::Permission { .. } => vec![],
                };
                self.wait_on(shown, Value::Null, fields, Some(reply));
            }
            Command::Stop => {}
        }
    }

    /// Every adapter is asked through `_session/steering`; one that refuses gets the message queued instead.
    fn can_steer(&self) -> bool {
        self.connection.is_some()
    }

    async fn steer(&mut self, message: QueuedMessage) {
        let (Some(connection), Some(sid)) = (self.connection.clone(), self.session_id.clone()) else { return };
        let reply = connection.request("_session/steering", json!({
            "sessionId": sid,
            "prompt": [{"type": "text", "text": message.text}],
            "_meta": {"steering": {"idleBehavior": "promptRequired"}}
        }));
        match deadline("steering the session", reply).await {
            Ok(result) if result["outcome"] == "injected" => {
                if let Some(at) = self.thread.sent(message.text.clone()) {
                    self.changed(at);
                }
            }
            _ => {
                self.host.db.enqueue(&self.id, &message);
                self.queue.push_back(message);
            }
        }
    }

    fn interrupt(&mut self) {
        if let (Some(c), Some(sid)) = (&self.connection, &self.session_id)
            && self.turn.is_some()
        {
            c.notify("session/cancel", json!({"sessionId": sid}));
        }
        // A tool's own question is dismissed by dropping its reply.
        for waiting in self.waiting.drain(..).filter(|w| w.reply.is_none()) {
            if let Some(c) = &self.connection {
                let reply = match waiting.shown {
                    PendingRequest::Permission { .. } => acp::permission_outcome(None),
                    PendingRequest::Question { .. } => acp::elicitation_cancel(),
                };
                c.respond(waiting.acp_id, reply);
            }
        }
    }

    fn after_answer(&mut self) {
        if self.waiting.is_empty() && self.turn.is_some() {
            self.set_status(ThreadStatus::Working, None);
        }
    }

    /// Start the next queued message when no turn is running.
    async fn send_next(&mut self) {
        if self.turn.is_some() || self.connection.is_none() {
            return;
        }
        let Some(message) = self.queue.pop_front() else { return };
        self.host.db.set_queued(&message.id, "sent", None);
        let (Some(connection), Some(sid)) = (self.connection.clone(), self.session_id.clone()) else { return };
        let entry_index = self.thread.entries.len();
        let compact = message.text.starts_with('/');
        if let Some(at) = self.thread.sent(message.text.clone()) {
            self.changed(at);
        }
        let ordinal = self.host.db.checkpoints(&self.id).last().map_or(1, |c| c.ordinal + 1);
        // A checkpoint is captured before the turn starts, never mid-turn (invariant 6).
        if !compact {
            let cwd = self.cwd.clone();
            let session = format!("{}-{ordinal}", self.id);
            if let Ok(Ok(git_ref)) = tokio::task::spawn_blocking(move || crate::git::snapshot::take(&cwd, &session)).await {
                self.host.db.add_checkpoint(&self.id, &self.cwd.to_string_lossy(), &Checkpoint {
                    ordinal, git_ref, entry_index: entry_index as u32, created_at: now_ms(), prompt: message.text.chars().take(200).collect(),
                });
            }
        }
        let model = self.thread.option("model").map(|o| o.current.clone());
        let effort = self.thread.option("thought_level").map(|o| o.current.clone());
        let run = self.host.db.start_run(&self.id, self.harness.key(), model.as_deref(), self.thread.mode.as_deref(), effort.as_deref());
        self.turn = Some(Turn { run, ordinal });
        self.turn_started_at = Some(now_ms());
        self.set_status(ThreadStatus::Working, None);
        let text = if self.seed_history && !compact {
            self.seed_history = false;
            let mut meta = self.host.db.thread_meta(&self.id);
            meta["seedHistory"] = json!(false);
            self.host.db.set_thread_meta(&self.id, &meta);
            let history = self.thread.transcript_after(0, 400);
            crate::harness::thread::handoff_prompt("an earlier session", &history, &message.text)
        } else {
            message.text.clone()
        };
        let mut prompt = vec![json!({"type": "text", "text": text})];
        for attachment in &message.attachments {
            if let Some(block) = self.host.attachment_block(attachment, &self.id) {
                prompt.push(block);
            }
        }
        let request = connection.request("session/prompt", json!({"sessionId": sid, "prompt": prompt}));
        let events = self.events_tx.clone();
        tokio::spawn(async move {
            let _ = events.unbounded_send(AcpEvent::TurnEnded(request.await));
        });
        if !compact {
            self.host.maybe_title(&self.id, &message.text);
        }
    }

    // ---- agent events -------------------------------------------------------------------------------------------

    async fn on_event(&mut self, event: AcpEvent) {
        if event.session_id().is_some_and(|id| Some(id) != self.session_id.as_deref()) {
            if let Some(c) = &self.connection {
                match event {
                    AcpEvent::Permission { id, .. } => c.respond(id, acp::permission_outcome(None)),
                    AcpEvent::Elicitation { id, .. } => c.respond(id, acp::elicitation_cancel()),
                    _ => {}
                }
            }
            return;
        }
        match event {
            AcpEvent::Update { update, .. } => {
                if (self.harness.adapter().protocol.ignore_update)(&update) {
                    return;
                }
                let title = self.thread.title.clone();
                let context = self.thread.context;
                if let Some(at) = self.thread.apply(&update) {
                    self.changed(at);
                }
                if self.thread.title != title
                    && let Some(title) = self.thread.title.clone()
                    && let Some(mut summary) = self.host.db.thread(&self.id)
                    && summary.title == "New session"
                {
                    summary.title = title;
                    self.host.save_thread(summary);
                }
                if self.thread.context != context
                    && let Some((used, size)) = self.thread.context
                    && let Some(mut summary) = self.host.db.thread(&self.id)
                {
                    summary.context = Some(ContextUse { used, size });
                    self.host.save_thread(summary);
                }
                if update["sessionUpdate"] == "current_mode_update" || update["sessionUpdate"] == "config_option_update" {
                    self.sync_summary_options();
                }
            }
            AcpEvent::Permission { id, params } => {
                let title = params.pointer("/toolCall/title").and_then(Value::as_str).unwrap_or_default();
                let kind = params.pointer("/toolCall/kind").and_then(Value::as_str).unwrap_or_default();
                // m4code's own tools act only on what the user asked for, so their prompts are answered yes.
                if !matches!(kind, "execute" | "edit" | "delete" | "move") && crate::mcp::is_own_tool(title) {
                    if let Some(c) = &self.connection {
                        c.respond(id, json!({"outcome": crate::harness::runner::permission(&params["options"], true)}));
                    }
                    return;
                }
                let tool = params.pointer("/toolCall/toolCallId").and_then(Value::as_str).and_then(|t| self.thread.tool(t)).cloned();
                let options = params["options"].as_array().into_iter().flatten().map(|o| PermissionOption {
                    id: o["optionId"].as_str().unwrap_or_default().into(),
                    name: o["name"].as_str().unwrap_or_default().into(),
                    kind: o["kind"].as_str().unwrap_or_default().into(),
                }).collect();
                let title = if title.is_empty() { tool.as_ref().map_or("The agent asks for permission", |t| t.title.as_str()) } else { title };
                let shown = PendingRequest::Permission { id: uuid::Uuid::now_v7().to_string(), title: title.into(), tool, options };
                self.wait_on(shown, id, vec![], None);
            }
            AcpEvent::Elicitation { id, params } => {
                let fields = acp::parse_elicitation(&params);
                if fields.is_empty() {
                    if let Some(c) = &self.connection {
                        c.respond(id, acp::elicitation_decline());
                    }
                    return;
                }
                let title = params["message"].as_str().or_else(|| fields.first().map(|f| f.title.as_str())).unwrap_or("The agent has a question").to_string();
                let shown = PendingRequest::Question { id: uuid::Uuid::now_v7().to_string(), title, fields: fields.clone() };
                self.wait_on(shown, id, fields, None);
            }
            AcpEvent::RequestFailed(error) => {
                if error.authentication_required() {
                    self.fail(self.harness.adapter().sign_in.session_hint.into());
                }
            }
            AcpEvent::Authentication(_) => {}
            AcpEvent::ProcessExited { code, message } => {
                let why = (code != Some(0)).then(|| format!("The agent exited ({}). {message}", code.map_or_else(|| "killed by a signal".into(), |c| format!("code {c}"))));
                self.ended(why);
            }
            AcpEvent::Exited(words) => self.ended((!words.is_empty()).then_some(words)),
            AcpEvent::TurnEnded(result) => self.turn_ended(result).await,
        }
    }

    fn wait_on(&mut self, shown: PendingRequest, acp_id: Value, fields: Vec<ElicitationField>, reply: Option<oneshot::Sender<Map<String, Value>>>) {
        let title = match &shown {
            PendingRequest::Permission { title, .. } | PendingRequest::Question { title, .. } => title.clone(),
        };
        self.waiting.push(Waiting { shown, acp_id, fields, reply });
        self.set_status(ThreadStatus::NeedsYou, None);
        let thread_title = self.host.db.thread(&self.id).map(|t| t.title).unwrap_or_default();
        self.host.notify(Some(&self.id), &thread_title, &title, NotifyKind::NeedsYou);
    }

    async fn turn_ended(&mut self, result: Result<Value, String>) {
        let Some(turn) = self.turn.take() else { return };
        self.turn_started_at = None;
        self.settle_running_tools();
        for waiting in self.waiting.drain(..) {
            let _ = waiting;
        }
        let thread_title = self.host.db.thread(&self.id).map(|t| t.title).unwrap_or_default();
        match result {
            Ok(value) => {
                let usage = value.get("usage").cloned();
                if let Some(usage) = &usage
                    && let Some(turn_usage) = self.thread.record_usage(usage)
                {
                    let cost = usage["costUsd"].as_f64().or_else(|| usage.pointer("/cost/amount").and_then(Value::as_f64));
                    let model = self.thread.option("model").map(|o| o.current.clone());
                    self.host.db.add_usage_sample(&self.id, self.harness.key(), model.as_deref(), Tokens { input: turn_usage.input_tokens, output: turn_usage.output_tokens, cached: turn_usage.cached_read_tokens }, cost);
                    if let Some(mut summary) = self.host.db.thread(&self.id) {
                        summary.tokens += turn_usage.input_tokens + turn_usage.output_tokens;
                        if let Some(cost) = cost {
                            summary.cost_usd = Some(summary.cost_usd.unwrap_or(0.0) + cost);
                        }
                        self.host.save_thread(summary);
                    }
                }
                let cancelled = value["stopReason"] == "cancelled";
                self.host.db.end_run(turn.run, if cancelled { "cancelled" } else { "completed" }, usage.as_ref(), None);
                if cancelled {
                    let at = self.thread.notice("Stopped.", false);
                    self.changed(at);
                }
                self.set_status(ThreadStatus::Idle, None);
                if !cancelled && self.queue.is_empty() {
                    self.host.notify(Some(&self.id), &thread_title, "Finished.", NotifyKind::Finished);
                }
            }
            Err(why) => {
                let limited = crate::harness::limits::looks_like_usage_limit_error(&why);
                self.host.db.end_run(turn.run, "failed", None, Some((if limited { "usage_limit" } else { "error" }, &why)));
                let at = self.thread.notice(why.clone(), true);
                self.changed(at);
                if limited {
                    self.set_status(ThreadStatus::Limited, Some(why.clone()));
                    self.host.notify(Some(&self.id), &thread_title, &why, NotifyKind::Limited);
                    self.host.on_limited(&self.id, turn.ordinal);
                    return;
                }
                self.set_status(ThreadStatus::Failed, Some(why.clone()));
                self.host.notify(Some(&self.id), &thread_title, &why, NotifyKind::Failed);
                return;
            }
        }
        self.save();
        Box::pin(self.send_next()).await;
    }

    fn settle_running_tools(&mut self) {
        let mut first = None;
        for (at, entry) in self.thread.entries.iter_mut().enumerate() {
            if let Entry::Tool(call) = entry
                && matches!(call.status, ToolStatus::Pending | ToolStatus::Running)
            {
                call.status = ToolStatus::Ended;
                first.get_or_insert(at);
            }
        }
        if let Some(at) = first {
            for index in at..self.thread.entries.len() {
                self.publish_entry(index);
            }
            self.dirty = Some(self.dirty.map_or(at, |d| d.min(at)));
        }
    }

    fn ended(&mut self, why: Option<String>) {
        self.connection = None;
        if let Some(turn) = self.turn.take() {
            self.host.db.end_run(turn.run, "failed", None, Some(("exited", why.as_deref().unwrap_or("the agent stopped"))));
        }
        self.turn_started_at = None;
        self.waiting.clear();
        self.settle_running_tools();
        match why {
            Some(why) => {
                let at = self.thread.notice(why.clone(), true);
                self.changed(at);
                self.fail(why);
            }
            None => self.set_status(ThreadStatus::Closed, None),
        }
        self.save();
    }

    fn fail(&mut self, why: String) {
        let title = self.host.db.thread(&self.id).map(|t| t.title).unwrap_or_default();
        self.set_status(ThreadStatus::Failed, Some(why.clone()));
        self.host.notify(Some(&self.id), &title, &why, NotifyKind::Failed);
    }

    // ---- publishing ---------------------------------------------------------------------------------------------

    /// Entry `at` changed: publish it and everything after it (an apply can shift later rows), and mark it unsaved.
    fn changed(&mut self, at: usize) {
        for index in at..self.thread.entries.len() {
            self.publish_entry(index);
        }
        self.dirty = Some(self.dirty.map_or(at, |d| d.min(at)));
        if let Some(mut summary) = self.host.db.thread(&self.id) {
            summary.last_activity = now_ms();
            self.host.db.update_thread(&summary);
        }
    }

    fn publish_entry(&self, index: usize) {
        if let Some(entry) = self.thread.entries.get(index) {
            self.host.publish_thread(Event::Entry { thread_id: self.id.clone(), index: index as u32, entry: entry.clone() }, &self.id);
        }
    }

    fn save(&mut self) {
        let Some(from) = self.dirty.take() else { return };
        let changed: Vec<_> = self.thread.entries.iter().enumerate().skip(from).collect();
        self.host.db.save_entries(&self.id, &changed, self.thread.entries.len());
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
            checkpoints: self.host.db.checkpoints(&self.id),
            config_errors: self.config_errors.clone(),
        }
    }

    fn publish_state(&mut self) {
        let state = self.state();
        if self.last_state.as_ref() != Some(&state) {
            self.host.set_live_state(&self.id, state.clone());
            self.host.publish_thread(Event::State { thread_id: self.id.clone(), state: state.clone() }, &self.id);
            self.last_state = Some(state);
        }
    }

    fn set_status(&mut self, status: ThreadStatus, reason: Option<String>) {
        let Some(mut summary) = self.host.db.thread(&self.id) else { return };
        if summary.status == status && summary.status_reason == reason {
            return;
        }
        summary.status = status;
        summary.status_reason = reason;
        if status == ThreadStatus::Working {
            // New activity wakes a snoozed or settled thread.
            summary.snoozed_until = None;
            summary.settled_at = None;
        }
        self.host.save_thread(summary);
    }

    fn shutdown(&mut self) {
        self.interrupt();
        self.save();
        if let Some(c) = self.connection.take() {
            c.terminate();
        }
        if let Some(turn) = self.turn.take() {
            self.host.db.end_run(turn.run, "cancelled", None, None);
        }
        self.set_status(ThreadStatus::Closed, None);
    }
}

fn is_conversation_update(update: &Value) -> bool {
    matches!(
        update["sessionUpdate"].as_str(),
        Some("user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk" | "tool_call" | "tool_call_update" | "plan")
    )
}

async fn deadline<T>(step: &str, request: impl std::future::Future<Output = Result<T, String>>) -> Result<T, String> {
    match tokio::time::timeout(Duration::from_secs(90), request).await {
        Ok(result) => result,
        Err(_) => Err(format!("Timed out while {step}.")),
    }
}
