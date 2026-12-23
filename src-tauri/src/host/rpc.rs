//! JSON-RPC method dispatch (`CONTRACT.md` is the list). Every call is authorized here against the caller's scopes
//! before it reaches an area; mutating calls carrying a `commandId` are deduplicated through the receipt table.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use tokio::time::Instant;

use crate::harness::capabilities::{self, Group};
use crate::harness::permission::Permission;
use crate::harness::thread::{Entry, ToolContent};
use crate::protocol::{CreateThread, ErrorCode, Event, Project, QueuedMessage, RpcError, SendMessage, ThreadDetail, ThreadStatus, ThreadSummary, Welcome, ensure_protocol_version};
use crate::store::db::{Stamp, now_ms};

/// How often a deferred handoff checks whether the running turn has ended.
pub(super) const HANDOFF_POLL: Duration = Duration::from_millis(500);
/// How long a deferred handoff waits: a turn that never ends must not hand over hours later.
pub(super) const HANDOFF_PATIENCE: Duration = Duration::from_secs(30 * 60);

use super::auth::Identity;
use super::session::Command;
use super::{Host, new_thread};

/// One socket's view: who it is and which threads it watches.
pub struct Client {
    pub connection: String,
    pub identity: Identity,
    pub subscriptions: HashSet<String>,
    /// It said at `host.hello` that it can join the end of an entry to what it has (`Event::Append`).
    pub appends: bool,
    /// It said at `host.hello` that it asks for a tool's pictures when it shows them (`threads.toolImage`).
    pub lazy_images: bool,
}

impl Client {
    pub fn new(connection: String, identity: Identity) -> Self {
        Self { connection, identity, subscriptions: Default::default(), appends: false, lazy_images: false }
    }
}

/// A call's named parameters, camelCase on the wire, each bound to a variable of its name.
macro_rules! params {
    ($params:expr => $($(#[$attribute:meta])* $name:ident: $kind:ty),+) => {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct P {
            $($(#[$attribute])* $name: $kind),+
        }
        let P { $($name),+ } = $crate::host::rpc::parse($params)?;
    };
}
pub(super) use params;

pub(super) fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

fn not_found(what: &str) -> RpcError {
    RpcError::new(ErrorCode::NotFound, format!("No such {what}."))
}

fn thread(host: &Host, id: &str) -> Result<ThreadSummary, RpcError> {
    host.db.thread(id).ok_or_else(|| not_found("thread"))
}

/// A conversation as it stands: a running session's own copy, which it saves a moment after it shows it, else the store's.
async fn entries_now(host: &Host, id: &str) -> Vec<Entry> {
    let live = match host.running_session(id) {
        Some(session) => session.snapshot().await.map(|live| live.entries),
        None => None,
    };
    live.unwrap_or_else(|| host.db.entries(id))
}

/// Keeps a session's queue from sending for as long as it lives.
struct QueueHold<'a>(&'a Host, Option<String>);

impl<'a> QueueHold<'a> {
    fn new(host: &'a Host, id: &str) -> Self {
        host.hold_queue(id);
        Self(host, Some(id.to_string()))
    }

    /// The session lifts it itself, as it takes a `Command::Release`.
    fn handed_over(mut self) {
        self.1 = None;
    }
}

impl Drop for QueueHold<'_> {
    fn drop(&mut self) {
        if let Some(id) = &self.1 {
            self.0.release_queue(id);
        }
    }
}

/// End the turn `id` is running, if any, and wait until it has: an agent still at work would write over files being
/// put back.
async fn stop_turn(host: &Host, id: &str) -> Result<(), RpcError> {
    // Working before its run is on record: it is still taking the checkpoint the turn starts from.
    let running = || host.db.turn_spans(id).last().is_some_and(|turn| turn.ended_at.is_none())
        || host.db.thread(id).is_some_and(|thread| thread.status == ThreadStatus::Working);
    if !running() || !host.tell_running(id, Command::Interrupt) {
        return Ok(());
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while running() {
        if Instant::now() >= deadline {
            return Err(RpcError::new(ErrorCode::Conflict, "The agent did not stop, so its files were left alone. Try again in a moment."));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Ok(())
}

fn ok() -> Result<Value, RpcError> {
    Ok(Value::Null)
}

/// The methods that only read, so a device holding the `read` scope may call exactly these. Spelled out rather than
/// guessed from the verb: `harness.config` reads and `harness.set` writes, `git.status` reads and `git.commit` writes,
/// and `platform.editors` reads while `platform.openEditor` runs something.
const READS: &[&str] = &[
    "host.hello",
    "host.visibility",
    "devices.list",
    "peers.list",
    "settings.get",
    "files.list",
    "files.read",
    "files.search",
    "files.symbols",
    "files.architecture",
    "fs.browse",
    "git.status",
    "git.diff",
    "git.branches",
    "git.checkpointDiff",
    "git.checkpointFiles",
    "worktrees.list",
    "worktrees.inspect",
    "worktrees.stored",
    "github.items",
    "github.choices",
    "github.detail",
    "github.repo",
    "harness.config",
    "harness.checkUpdate",
    "harness.models",
    "harness.doctor",
    "platform.checks",
    "platform.editors",
    "skills.list",
    "skills.repo",
    "skills.catalog",
    "threads.get",
    "threads.entryAttachments",
    "threads.toolImage",
    "threads.unsubscribe",
    "usage.windows",
    "intelligence.session",
    "intelligence.nudge",
    // A device says where its own notices go: what reaches it is what it may read already.
    "push.subscribe",
    "push.unsubscribe",
];

/// The methods that make the host run a program the caller pointed at, or write the setting that decides which one it
/// runs: a device with only `write` may write files, and must not be able to turn one of them into something this
/// machine executes at the next session start.
const EXECUTES: &[&str] = &[
    "harness.set",
    "harness.setModels",
    "harness.install",
    "harness.signIn",
    "harness.signOut",
    "platform.enableTailscaleHttps",
    "platform.openEditor",
    "platform.reveal",
];

/// The scope a method needs. Reads need `read`; everything else `write`, except terminals, pairing, the settings that
/// shape every session, and the ways to make the host run a program (`orchestrate`).
fn scope(method: &str) -> &'static str {
    if method.starts_with("replicas.") { return "orchestrate"; }
    if method.starts_with("terminal.") {
        return "terminal";
    }
    match method {
        "devices.pair" | "devices.revoke" | "peers.link" | "peers.unlink" | "peers.sync" | "peers.invite" | "settings.set" | "projects.update" => "orchestrate",
        _ if EXECUTES.contains(&method) => "orchestrate",
        _ if READS.contains(&method) => "read",
        _ => "write",
    }
}

pub async fn dispatch(host: &Arc<Host>, client: &mut Client, method: &str, params: Value) -> Result<Value, RpcError> {
    let needed = scope(method);
    if !client.identity.allows(needed) {
        return Err(RpcError::new(ErrorCode::Forbidden, format!("This device may not {method} (needs the {needed} scope).")));
    }
    if needed == "read" {
        return call(host, client, method, params).await;
    }
    let Some(command_id) = receipt_id(method, &params) else {
        return call(host, client, method, params).await;
    };
    let thread = receipt_thread(method, &params);
    // While another call holds this id, wait for its result however long it takes (a clone, a worktree): the caller
    // resent it after a dropped socket and would otherwise be told that a command which worked had failed. A call that
    // fails lets go of the id, and then this one runs it.
    let mut pause = std::time::Duration::from_millis(50);
    loop {
        if let Some((_, result)) = host.db.receipt(&command_id) {
            return Ok(result);
        }
        if host.db.claim_command(&command_id, thread.as_deref()) {
            break;
        }
        tokio::time::sleep(pause).await;
        pause = (pause * 2).min(std::time::Duration::from_secs(1));
    }
    // Lets go of the id unless the result was stored, also when the call panics, so a waiting retry can run it.
    let claim = Claim { host: host.clone(), id: command_id };
    let result = call(host, client, method, params).await?;
    let _ = host.db.commit_command(&claim.id, thread.as_deref(), method, &Value::Null, &result);
    Ok(result)
}

/// A command id held by the call that runs it. Releasing one whose result was stored does nothing.
struct Claim {
    host: Arc<Host>,
    id: String,
}

impl Drop for Claim {
    fn drop(&mut self) {
        self.host.db.release_command(&self.id);
    }
}

/// The id a mutating call carries so that a retry returns the first result. Per-keystroke calls (a terminal's, a
/// language server's) carry none: a receipt for each would be a row per character typed.
fn receipt_id(method: &str, params: &Value) -> Option<String> {
    if matches!(method, "terminal.input" | "terminal.resize" | "lsp.send") {
        return None;
    }
    params.get("commandId").and_then(Value::as_str).filter(|id| !id.is_empty()).map(String::from)
}

/// The thread a mutating call is about, so its receipt goes when the thread does. A delete's own receipt belongs to
/// nobody: the row it names is the one going away.
fn receipt_thread(method: &str, params: &Value) -> Option<String> {
    if method == "threads.delete" {
        return None;
    }
    let key = if method.starts_with("threads.") { "id" } else { "threadId" };
    params.get(key).and_then(Value::as_str).map(String::from)
}

async fn call(host: &Arc<Host>, client: &mut Client, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        name if name.starts_with("replicas.") => {
            let host = host.clone();
            let name = name.to_owned();
            tokio::task::spawn_blocking(move || super::replication::call(&host, &name, params)).await?
        }
        "host.hello" => {
            ensure_protocol_version(&params)?;
            if let Some(device_id) = client.identity.device.as_deref() {
                let kind = params.get("clientKind").and_then(|k| serde_json::from_value::<crate::protocol::ClientKind>(k.clone()).ok());
                // Bounded, since it is stored and passed on to every peer.
                let client_id = params.get("clientId").and_then(Value::as_str).filter(|id| !id.is_empty() && id.len() <= 64);
                host.db.set_device_client(device_id, kind, client_id);
            }
            client.appends = params["appends"] == true;
            client.lazy_images = params["lazyImages"] == true;
            // Read before the rows, so an event numbered past it may hold something they do not.
            let seq = host.seq();
            let welcome = Welcome {
                host: host.descriptor(),
                home: directories::BaseDirs::new().map(|d| d.home_dir().to_string_lossy().into_owned()).unwrap_or_default(),
                projects: projects(host),
                threads: host.decorate_summaries(host.db.threads()),
                harnesses: host.harnesses_for_hello(),
                usage: super::usage::windows(host),
                settings: host.settings_value(),
                peers: super::peers::list_peers(host),
                seq,
            };
            Ok(serde_json::to_value(welcome)?)
        }
        // The ids of the files a user message went out with: the entry itself holds only its words.
        "threads.entryAttachments" => {
            params!(params => id: String, entry_index: usize);
            Ok(json!(host.db.entry_attachments(&id, entry_index)))
        }
        "threads.toolImage" => {
            params!(params => id: String, tool_id: String, part: usize);
            let entries = entries_now(host, &id).await;
            let call = entries.iter().rev().find_map(|entry| match entry {
                Entry::Tool(call) if call.id == tool_id => Some(call),
                _ => None,
            });
            match call.and_then(|call| call.content.get(part)) {
                Some(ToolContent::Image { data, .. }) => Ok(json!(data)),
                _ => Err(not_found("picture")),
            }
        }
        "threads.get" => {
            let id = id_param(params)?;
            // One column: reading a thread must not write back a status that a running turn has since replaced.
            if !host.db.set_stamp(&id, Stamp::Visited, Some(now_ms())) {
                return Err(not_found("thread"));
            }
            // Subscribed before the read: an event published in between reaches the client, which replays it over the
            // answer, and whole-entry events make that harmless.
            client.subscriptions.insert(id.clone());
            host.set_thread_viewing(&client.connection, &id, true);
            let summary = host.decorate_summary(thread(host, &id)?);
            // A running session saves a quarter second behind what it has published, so it answers for itself.
            let live = match host.running_session(&id) {
                Some(session) => session.snapshot().await,
                None => None,
            };
            let mut detail = match live {
                Some(live) => {
                    let mut timestamps = host.db.entry_timestamps(&id);
                    timestamps.resize(live.entries.len(), None);
                    ThreadDetail { entries: live.entries, entry_timestamps: Some(timestamps), entry_origins: Some(live.origins), state: live.state, summary }
                }
                None => ThreadDetail {
                    entries: host.db.entries(&id),
                    entry_timestamps: Some(host.db.entry_timestamps(&id)),
                    entry_origins: Some(host.db.entry_origins(&id)),
                    state: host.live_state(&id),
                    summary,
                },
            };
            if client.lazy_images {
                detail.entries.iter_mut().for_each(Entry::strip_images);
            }
            Ok(serde_json::to_value(detail)?)
        }
        "threads.unsubscribe" => {
            let id = id_param(params)?;
            client.subscriptions.remove(&id);
            host.set_thread_viewing(&client.connection, &id, false);
            ok()
        }
        "threads.warm" => {
            let id = id_param(params)?;
            host.warm(&thread(host, &id)?);
            ok()
        }
        "threads.create" => {
            let p: CreateThread = parse(params)?;
            let thread = create_thread_in(host, p, client.identity.allows("orchestrate")).await?;
            Ok(serde_json::to_value(thread)?)
        }
        "threads.rename" => {
            params!(params => id: String, title: String);
            let trimmed = title.trim();
            if !host.db.set_title(&id, trimmed) {
                return Err(not_found("thread"));
            }
            host.publish_row(&id);
            host.tell_running(&id, Command::Rename(trimmed.to_string()));
            ok()
        }
        "threads.regenerateTitle" => {
            let id = id_param(params)?;
            Ok(json!(host.regenerate_title(&id).await?))
        }
        "threads.delete" => {
            let id = id_param(params)?;
            delete_thread(host, &id).await?;
            ok()
        }
        "threads.setOption" => {
            params!(params => id: String, category: String, value: String);
            thread(host, &id)?;
            match category.as_str() {
                "model" => apply_same_harness_options(host, &id, Some(value), None),
                "thought_level" => apply_same_harness_options(host, &id, None, Some(value)),
                _ => {
                    host.publish_row(&id);
                    host.tell_running(&id, Command::SetOption { category, value });
                }
            }
            ok()
        }
        "threads.setPermission" => {
            params!(params => id: String, permission: Permission);
            thread(host, &id)?;
            host.db.set_options(&id, None, None, Some(permission));
            host.publish_row(&id);
            host.tell_running(&id, Command::SetPermission(permission));
            ok()
        }
        "threads.setHarness" => {
            params!(params => id: String, harness: crate::harness::Harness, model: Option<String>, effort: Option<String>);
            handoff(host, &id, harness, model, effort).await?;
            ok()
        }
        "threads.resumeAtReset" => {
            params!(params => id: String, on: bool);
            super::workers::jobs::resume_at_reset(host, &id, on)?;
            ok()
        }
        "threads.triage" => {
            params!(params => id: String, action: String, until: Option<i64>, position: Option<i64>);
            if matches!(action.as_str(), "close" | "reopen") {
                set_closed(host, &id, action == "close")?;
                return ok();
            }
            thread(host, &id)?;
            let now = now_ms();
            let stamp = match action.as_str() {
                "pin" => (Stamp::Pinned, Some(now)),
                "unpin" => (Stamp::Pinned, None),
                "snooze" => (Stamp::Snoozed, Some(until.ok_or_else(|| RpcError::new(ErrorCode::BadRequest, "Snooze needs `until`."))?)),
                "unsnooze" => (Stamp::Snoozed, None),
                "move" => (Stamp::Position, Some(position.ok_or_else(|| RpcError::new(ErrorCode::BadRequest, "Move needs `position`."))?)),
                "read" => (Stamp::Visited, Some(now)),
                "unread" => (Stamp::Visited, Some(0)),
                other => return Err(RpcError::new(ErrorCode::BadRequest, format!("Unknown triage action {other}."))),
            };
            host.db.set_stamp(&id, stamp.0, stamp.1);
            // Closed and snoozed are mutually exclusive tucked-away states.
            if action == "snooze" {
                host.db.set_stamp(&id, Stamp::Closed, None);
            }
            // A pin moves the session between the pinned and the rest, so a place dragged to in the other group goes.
            if matches!(action.as_str(), "pin" | "unpin") {
                host.db.set_stamp(&id, Stamp::Position, None);
            }
            host.publish_row(&id);
            ok()
        }
        "threads.interrupt" => {
            let id = id_param(params)?;
            host.tell_running(&id, Command::Interrupt);
            ok()
        }
        "threads.compact" => {
            let id = id_param(params)?;
            thread(host, &id)?;
            host.session(&id).send(Command::Compact);
            ok()
        }
        "threads.attachGithub" => {
            params!(params => id: String, repo: Option<String>, pull: bool, number: u32, title: Option<String>, state: Option<crate::protocol::github::GithubState>);
            thread(host, &id)?;
            let repo = repo.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
            let item = crate::protocol::github::AttachedGithub { repo, pull, number, title, state };
            host.attach_github(&id, &item);
            ok()
        }
        "threads.detachGithub" => {
            params!(params => id: String, repo: Option<String>, pull: bool, number: u32);
            thread(host, &id)?;
            let repo = repo.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
            host.detach_github(&id, repo.as_deref(), pull, number);
            ok()
        }
        "threads.linkSession" => {
            params!(params => id: String, target_id: String);
            if host.db.thread(&id).is_none() || host.db.thread(&target_id).is_none() {
                return Err(not_found("thread"));
            }
            if id == target_id {
                return Err(RpcError::new(ErrorCode::BadRequest, "Cannot link a session to itself."));
            }
            host.link_sessions(&id, &target_id);
            ok()
        }
        "threads.unlinkSession" => {
            params!(params => id: String, target_id: String);
            thread(host, &id)?;
            host.unlink_sessions(&id, &target_id);
            ok()
        }
        "threads.rewind" => {
            params!(params => id: String, ordinal: u32, files: bool);
            let thread = thread(host, &id)?;
            if let Some(reason) = thread.harness.adapter().capabilities.get(Group::Rewind).refusal() {
                return Err(RpcError::new(ErrorCode::Failed, reason));
            }
            let checkpoint = host.db.checkpoints(&id).into_iter().find(|c| c.ordinal == ordinal).ok_or_else(|| not_found("checkpoint"))?;
            // From here until the cut, no queued message may start a turn that writes over what is put back.
            let hold = files.then(|| QueueHold::new(host, &id));
            if files {
                stop_turn(host, &id).await?;
                let cwd = std::path::PathBuf::from(&thread.cwd);
                // A checkpoint's snapshot is of the checkout it was taken in. Restoring it into another one, after the
                // session switched worktrees, would overwrite and delete that checkout's own work.
                if let Some(repo) = host.db.checkpoint_repo(&id, ordinal) {
                    let same = |a: &std::path::Path, b: &std::path::Path| {
                        a == b || matches!((a.canonicalize(), b.canonicalize()), (Ok(x), Ok(y)) if x == y)
                    };
                    if !same(std::path::Path::new(&repo), &cwd) {
                        return Err(RpcError::new(ErrorCode::Failed, format!(
                            "This checkpoint was made in {repo}, and the session now works in {}. Switch back to restore its files, or rewind the conversation only.",
                            thread.cwd
                        )));
                    }
                }
                let git_ref = checkpoint.git_ref.clone();
                tokio::task::spawn_blocking(move || {
                    let patch = crate::git::snapshot::capture(&cwd, &git_ref)?;
                    crate::git::snapshot::restore(&cwd, &git_ref, &patch)
                }).await??;
            }
            host.db.drop_checkpoints_after(&id, ordinal.saturating_sub(1));
            let len = checkpoint.entry_index as usize;
            match host.running_session(&id) {
                Some(session) => {
                    session.send(Command::Truncate(len));
                    // What was sent meanwhile goes out after the cut, unless the user stopped the queue.
                    if let Some(hold) = hold && !super::session::queue_stopped(host, &id) && session.send(Command::Release(None)) {
                        hold.handed_over();
                    }
                }
                None => {
                    let entries = host.db.entries(&id);
                    host.db.save_entries(&id, &[], len.min(entries.len()));
                    host.db.update_thread_meta(&id, |meta| meta["seedHistory"] = json!(len > 0));
                    host.db.set_session_id(&id, None);
                    host.publish_thread(Event::Truncate { thread_id: id.clone(), len: len as u32 }, &id);
                }
            }
            ok()
        }
        "threads.fork" => {
            params!(params => id: String, entry_index: usize);
            let source = thread(host, &id)?;
            if let Some(reason) = source.harness.adapter().capabilities.get(Group::Fork).refusal() {
                return Err(RpcError::new(ErrorCode::Failed, reason));
            }
            // Forked while it writes, a session has said more than it has saved.
            let entries = entries_now(host, &id).await;
            let mut thread = new_thread(&source.cwd, source.project_id.clone(), source.harness);
            thread.title = format!("{} (fork)", source.title);
            thread.model = source.model.clone();
            thread.effort = source.effort.clone();
            thread.permission = source.permission;
            thread.worktree = source.worktree.clone();
            host.db.insert_thread(&thread)?;
            // A client may name any index, including one past the end: the fork keeps what the source has.
            let kept: Vec<_> = entries.iter().take(entry_index.saturating_add(1).min(entries.len())).enumerate().collect();
            host.db.save_entries(&thread.id, &kept, kept.len());
            host.db.copy_entry_attachments(&id, &thread.id, kept.len());
            host.db.set_thread_meta(&thread.id, &json!({"seedHistory": true}));
            host.publish_new(&thread);
            Ok(serde_json::to_value(thread)?)
        }
        "threads.continueFresh" => {
            let id = id_param(params)?;
            let source = thread(host, &id)?;
            if let Some(reason) = source.harness.adapter().capabilities.get(Group::Fork).refusal() {
                return Err(RpcError::new(ErrorCode::Failed, reason));
            }
            let thread = super::fresh::continue_fresh(host, &id).await?;
            Ok(serde_json::to_value(thread)?)
        }
        "message.send" => {
            let p: SendMessage = parse(params)?;
            let thread = thread(host, &p.thread_id)?;
            if p.text.trim().is_empty() && p.attachments.is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "Nothing to send."));
            }
            host.check_attachments(&p.attachments)?;
            let busy = thread.status.busy();
            // A slash command is never steered into a running turn: it queues behind it for every harness.
            let steer = p.steer && !p.text.trim_start().starts_with('/');
            let origin = p.origin.filter(crate::protocol::EntryOrigin::from_client);
            if let Some(target) = p.handoff {
                // A message that waits to move the session elsewhere comes first, so this one has to name its harness too.
                let moving = host.queue_held(&p.thread_id) || host.db.queued(&p.thread_id).iter().any(|waiting| waiting.handoff.is_some());
                if target.harness != thread.harness || moving {
                    if target.harness != thread.harness && let Some(reason) = capabilities::handoff(thread.harness, target.harness).refusal() {
                        return Err(RpcError::new(ErrorCode::Unsupported, reason));
                    }
                    let message = QueuedMessage { attachments: p.attachments, ..QueuedMessage::new(p.text, origin) };
                    if moving || (busy && !steer) {
                        // The session moves over when the message's turn comes (`start_queued_handoff`).
                        // Stored first, so the next send sees it, and a host that stops now still has it.
                        let message = QueuedMessage { handoff: Some(target), ..message };
                        host.db.enqueue(&p.thread_id, &message);
                        host.deliver(&p.thread_id, message, false);
                        return Ok(json!({"queued": true, "outcome": "queued"}));
                    }
                    handoff(host, &p.thread_id, target.harness, target.model, target.effort).await?;
                    host.deliver(&p.thread_id, message, false);
                    return Ok(json!({"queued": false, "outcome": if busy { "restarted" } else { "sent" }}));
                }
                apply_same_harness_options(host, &p.thread_id, target.model, target.effort);
            }
            let outcome = if busy && steer {
                match super::session::decide_steer(thread.harness.adapter(), !p.attachments.is_empty()) {
                    super::session::SteerPlan::Active
                    | super::session::SteerPlan::InterruptRestart
                    | super::session::SteerPlan::FollowUp => "steered",
                    super::session::SteerPlan::Refuse(reason) => {
                        return Err(RpcError::new(ErrorCode::Unsupported, reason));
                    }
                }
            } else if busy {
                "queued"
            } else {
                "sent"
            };
            let queued = outcome == "queued";
            let message = QueuedMessage { attachments: p.attachments, ..QueuedMessage::new(p.text, origin) };
            host.deliver(&p.thread_id, message, steer);
            Ok(json!({"queued": queued, "outcome": outcome}))
        }
        "queue.sendNow" | "queue.remove" => {
            params!(params => thread_id: String, id: String);
            if method == "queue.sendNow" {
                if host.db.queued(&thread_id).iter().any(|message| message.id == id) {
                    // A session that starts for this sends the head of its stored queue as soon as it opens, before
                    // it reads this command: put the chosen message there first.
                    if host.running_session(&thread_id).is_none() {
                        host.db.promote_queued(&thread_id, &id);
                    }
                    host.session(&thread_id).send(Command::SendQueued(id));
                }
                return ok();
            }
            match host.running_session(&thread_id) {
                Some(session) => { session.send(Command::RemoveQueued(id)); }
                None => host.db.set_queued(&id, "cancelled", None),
            }
            ok()
        }
        "approval.respond" => {
            params!(params => thread_id: String, request_id: String, option_id: Option<String>);
            let session = host.running_session(&thread_id).ok_or_else(not_running)?;
            session.send(Command::Approve { request_id, option_id });
            ok()
        }
        "question.respond" => {
            params!(params => thread_id: String, request_id: String, answers: Option<Map<String, Value>>);
            let session = host.running_session(&thread_id).ok_or_else(not_running)?;
            session.send(Command::Answer { request_id, answers });
            ok()
        }
        "projects.add" => {
            params!(params => path: String);
            // A folder outside home becomes a trusted project, so it takes the scope that means "this device runs
            // things on this machine", not the plain write scope.
            let anywhere = client.identity.allows("orchestrate");
            let path = host.workspace(&path, anywhere).map_err(|(code, why)| RpcError::new(code, why))?;
            let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
            let id = host.db.add_project(&path.to_string_lossy(), &name, true)?;
            publish_projects(host);
            super::workers::sync_skills(host.clone(), None);
            let project = projects(host).into_iter().find(|p| p.id == id).ok_or_else(|| not_found("project"))?;
            Ok(serde_json::to_value(project)?)
        }
        "projects.remove" => {
            let id = id_param(params)?;
            host.db.remove_project(&id);
            publish_projects(host);
            super::workers::sync_skills(host.clone(), None);
            ok()
        }
        "projects.update" => {
            params!(params => id: String, name: Option<String>, trusted: Option<bool>);
            host.db.set_project(&id, name.as_deref(), trusted);
            publish_projects(host);
            ok()
        }
        "settings.get" => Ok(host.settings_value()),
        m if m.starts_with("intelligence.") => super::intelligence::call(host, m, params),
        "settings.set" => {
            #[derive(Deserialize)]
            struct Update { path: String, value: Value }
            #[derive(Deserialize)]
            #[serde(untagged)]
            enum P {
                One { path: String, value: Value },
                Many { updates: Vec<Update> },
            }
            let updates: Vec<(String, Value)> = match parse::<P>(params)? {
                P::One { path, value } => vec![(path, value)],
                P::Many { updates } => updates.into_iter().map(|u| (u.path, u.value)).collect(),
            };
            if updates.is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "settings.set requires at least one update"));
            }
            let (registrar, pending) = (host.clone(), updates.clone());
            tokio::task::spawn_blocking(move || registrar.sync_autostart(&pending))
                .await?
                .map_err(|e| RpcError::new(ErrorCode::BadRequest, e))?;
            host.set_settings(&updates).map_err(|e| RpcError::new(ErrorCode::BadRequest, e))?;
            if updates.iter().any(|(path, _)| super::peers::is_shared_setting(path)) {
                super::peers::schedule_push(host.clone());
            }
            if updates.iter().any(|(path, _)| path.starts_with("enabled_harnesses") || path.ends_with("_path")) {
                host.refresh_harnesses();
                host.refresh_models();
            }
            ok()
        }
        "harness.doctor" => {
            super::workers::invalidate_harness_auth(None);
            let refreshed = host.clone();
            tokio::task::spawn_blocking(move || {
                crate::platform::reload_path();
                refreshed.refresh_harnesses();
            })
            .await?;
            host.refresh_models();
            Ok(serde_json::to_value(host.harnesses())?)
        }
        "devices.list" => {
            Ok(serde_json::to_value(host.devices_with_status(client.identity.device.as_deref()))?)
        }
        "devices.pair" => {
            let (code, expires_at) = host.auth.open_pairing();
            let url = host
                .pair_address()
                .unwrap_or_else(|| format!("m4code://pair?host={}&code={code}", host.environment_id));
            Ok(serde_json::to_value(crate::protocol::Pairing { code, expires_at, url })?)
        }
        "push.subscribe" => {
            let device = paired_device(client)?;
            params!(params => endpoint: String, p256dh: String, auth: String, vapid_private: String, vapid_public: String);
            let subscription = super::push::parse_subscription(&endpoint, &p256dh, &auth, &vapid_private, &vapid_public)
                .map_err(|why| RpcError::new(ErrorCode::BadRequest, why))?;
            host.db.save_push_subscription(&device, &subscription);
            ok()
        }
        "push.unsubscribe" => {
            let device = paired_device(client)?;
            params!(params => endpoint: String);
            host.db.remove_push_subscription_of(&device, &endpoint);
            ok()
        }
        "host.visibility" => {
            params!(params => visible: bool);
            host.set_connection_visible(&client.connection, visible);
            ok()
        }
        "devices.revoke" => {
            let id = id_param(params)?;
            host.db.revoke_device(&id);
            host.publish(Event::Settings { settings: host.settings_value() });
            ok()
        }
        "peers.list" => Ok(serde_json::to_value(super::peers::list_peers(host))?),
        "peers.link" => {
            params!(params => address: String, code: String);
            let summary = super::peers::link_peer(host, &address, &code).await?;
            Ok(serde_json::to_value(summary)?)
        }
        "peers.unlink" => {
            params!(params => host_id: String);
            super::peers::unlink_peer(host, &host_id).await?;
            ok()
        }
        "peers.sync" => {
            super::peers::push_to_peers(host.clone(), None).await;
            Ok(serde_json::to_value(super::peers::list_peers(host))?)
        }
        "peers.invite" => {
            params!(params => host_id: String);
            let invite = super::peers::invite_peer(host, &host_id, 0, client.identity.device.is_none()).await?;
            Ok(serde_json::to_value(invite)?)
        }
        m if m.starts_with("files.") || m.starts_with("fs.") => super::workers::files(host, m, params).await,
        m if m.starts_with("git.") => super::workers::git(host, m, params).await,
        m if m.starts_with("architecture.") => super::workers::architecture(host, m, params).await,
        m if m.starts_with("worktrees.") => super::worktrees::call(host, m, params).await,
        m if m.starts_with("terminal.") => super::terminals::call(host, m, params).await,
        m if m.starts_with("lsp.") => super::lsp::call(host, m, params).await,
        m if m.starts_with("usage.") => super::usage::call(host, m, params).await,
        m if m.starts_with("skills.") => super::workers::extras(host, m, params).await,
        m if m.starts_with("github.") => super::workers::github(host, m, params).await,
        m if m.starts_with("harness.") => super::workers::harnesses(host, m, params).await,
        m if m.starts_with("platform.") => super::workers::platform(host, m, params).await,
        other => Err(RpcError::new(ErrorCode::Unsupported, format!("Unknown method {other}."))),
    }
}

fn not_running() -> RpcError {
    RpcError::new(ErrorCode::Conflict, "That session is no longer running.")
}

/// The paired device behind this socket. The desktop's own window has none: it shows notices natively.
fn paired_device(client: &Client) -> Result<String, RpcError> {
    client
        .identity
        .device
        .clone()
        .ok_or_else(|| RpcError::new(ErrorCode::Unsupported, "Only a paired device subscribes to push notices."))
}

pub(super) fn id_param(params: Value) -> Result<String, RpcError> {
    #[derive(Deserialize)]
    struct P { id: String }
    Ok(parse::<P>(params)?.id)
}

pub fn projects(host: &Host) -> Vec<Project> {
    host.db.projects().into_iter().map(|mut project| {
        project.branch = crate::platform::git_branch(std::path::Path::new(&project.path));
        project
    }).collect()
}

fn publish_projects(host: &Host) {
    host.publish(Event::Projects { seq: host.next_seq(), projects: projects(host) });
}

/// A new thread, and its first message when one came with it.
pub async fn create_thread(host: &Arc<Host>, p: CreateThread) -> Result<ThreadSummary, RpcError> {
    // Host-internal callers (a schedule, a reviewer, one of m4code's own tools) named a folder the host already uses.
    create_thread_in(host, p, true).await
}

/// A new thread in a folder the guard accepts. `anywhere` is the `orchestrate` scope: without it the folder must be
/// one the host already works in, because a new thread in a folder makes that folder a trusted project.
pub async fn create_thread_in(host: &Arc<Host>, p: CreateThread, anywhere: bool) -> Result<ThreadSummary, RpcError> {
    create_profiled_thread(host, p, anywhere, None).await
}

pub(super) struct ThreadOptions {
    pub harness: crate::harness::Harness,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission: Option<crate::protocol::Permission>,
    pub in_linked_worktree: bool,
    /// A thread with a parent (a delegated child or a bounded worker): it runs at its model's own
    /// defaults unless told otherwise, and never inherits the user's default effort.
    pub parented: bool,
}

/// Builds a `ThreadSummary` with consistent model, effort, permission, and linked-worktree defaults.
pub(super) fn prepare_thread(
    settings: &crate::store::Settings,
    cwd: &str,
    project_id: Option<String>,
    options: ThreadOptions,
) -> ThreadSummary {
    let mut thread = new_thread(cwd, project_id, options.harness);
    if options.in_linked_worktree {
        thread.worktree = Some(cwd.to_owned());
    }
    thread.model = options.model.or_else(|| (settings.harness == options.harness).then(|| settings.new_session.model.clone()).flatten());
    // The default effort is for the user's own sessions. A parented thread inherits nothing: a default
    // its model refuses would fail its start for a spawn the caller did nothing wrong on.
    thread.effort = options.effort.or_else(|| if options.parented { None } else { settings.new_session.effort.map(|e| e.name().to_string()) });
    thread.permission = options.permission.or(settings.new_session.permission_mode);
    thread
}

pub(super) async fn create_profiled_thread(
    host: &Arc<Host>, mut p: CreateThread, anywhere: bool, worker: Option<(crate::mcp::McpProfile, &str, &str)>,
) -> Result<ThreadSummary, RpcError> {
    host.check_attachments(&p.attachments)?;
    let (prompt, attachments, origin) = (p.prompt.take().unwrap_or_default(), std::mem::take(&mut p.attachments), p.origin.take());
    let thread = store_thread(host, p, anywhere, worker).await?;
    host.publish_new(&thread);
    host.session(&thread.id);
    if !prompt.trim().is_empty() || !attachments.is_empty() {
        host.deliver(&thread.id, QueuedMessage { attachments, ..QueuedMessage::new(prompt, origin) }, false);
    }
    Ok(thread)
}

/// The row of a new thread, stored without telling anyone or starting its agent, so a caller can give it a history
/// first: an agent's session reads the conversation once, when it starts.
pub(super) async fn store_thread(
    host: &Arc<Host>, p: CreateThread, anywhere: bool, worker: Option<(crate::mcp::McpProfile, &str, &str)>,
) -> Result<ThreadSummary, RpcError> {
    let path = host.workspace(&p.cwd, anywhere).map_err(|(code, why)| RpcError::new(code, why))?;
    let settings = host.settings();
    let harness = p.harness.unwrap_or(settings.harness);
    let cwd = path.to_string_lossy().into_owned();
    // The deepest one, as a project may sit inside another.
    let in_project = |folder: &std::path::Path| {
        host.db
            .projects()
            .into_iter()
            .filter_map(|project| Some((host.resolve_path(std::path::Path::new(&project.path))?, project.id)))
            .filter(|(root, _)| crate::platform::is_same_or_under(folder, root))
            .max_by_key(|(root, _)| root.components().count())
            .map(|(_, id)| id)
    };
    // A linked worktree lives outside its repository (m4code keeps its own in the data folder): it belongs to the
    // project of its main checkout, and the session is in a worktree from the start.
    let linked = match in_project(&path) {
        Some(_) => None,
        None => {
            let folder = path.clone();
            tokio::task::spawn_blocking(move || crate::git::detect(&folder).filter(|git| !git.is_main(&git.root)).map(|git| git.main_checkout().to_path_buf()))
                .await
                .ok()
                .flatten()
        }
    };
    let project_id = in_project(&path).or_else(|| linked.as_deref().and_then(in_project));
    let in_linked_worktree = linked.is_some() && project_id.is_some();
    let project_id = match project_id {
        None if p.parent_id.is_none() => {
            let name = path.file_name().map_or_else(|| cwd.clone(), |n| n.to_string_lossy().into_owned());
            let id = host.db.add_project(&cwd, &name, true).ok();
            publish_projects(host);
            id
        }
        known => known,
    };
    let mut thread = prepare_thread(
        &settings,
        &cwd,
        project_id,
        ThreadOptions { harness, model: p.model, effort: p.effort, permission: p.permission, in_linked_worktree, parented: p.parent_id.is_some() },
    );
    thread.effort = super::intelligence::fit_effort(host, harness, thread.model.as_deref(), thread.effort.take());
    let named = p.worktree_name.map(|name| name.trim().to_string()).filter(|name| !name.is_empty() && !name.eq_ignore_ascii_case("main"));
    let made = if let Some(name) = named {
        let base = super::worktrees::base_of(p.worktree_base.unwrap_or_default());
        Some(tokio::task::spawn_blocking(move || super::worktrees::start_in(&path, &name, base)).await??)
    } else if p.worktree {
        Some(super::workers::create_worktree(&path, &thread.id).await?)
    } else {
        None
    };
    if let Some(folder) = made {
        thread.cwd = folder.to_string_lossy().into_owned();
        thread.worktree = Some(thread.cwd.clone());
    }
    thread.parent_id = p.parent_id;
    thread.side = p.side;
    host.db.insert_thread(&thread)?;
    // The actor opens MCP immediately, before it receives its first command.
    if let Some((profile, kind, title)) = worker {
        host.db.set_thread_meta(&thread.id, &json!({"mcpProfile": profile.as_str(), "asymmetricKind": kind}));
        host.db.set_title(&thread.id, title);
        thread.title = title.to_owned();
    }
    Ok(thread)
}

fn apply_same_harness_options(host: &Arc<Host>, id: &str, model: Option<String>, effort: Option<String>) {
    if model.is_none() && effort.is_none() {
        return;
    }
    // Either change rereads the conversation on the next turn.
    super::intelligence::bust(host, id, "settings");
    set_options(host, id, model, effort);
}

/// Set a session's model, effort or both: on its row, and in its agent when one runs.
pub(super) fn set_options(host: &Host, id: &str, model: Option<String>, effort: Option<String>) {
    host.db.set_options(id, model.as_deref(), effort.as_deref(), None);
    host.publish_row(id);
    for (category, value) in [("model", model), ("thought_level", effort)] {
        if let Some(value) = value {
            host.tell_running(id, Command::SetOption { category: category.into(), value });
        }
    }
}

/// Moves a session to the harness `message`, first in its queue, was written for, and then sends it. The queue is held
/// until the session takes the message. If the move fails, the message still goes, to the harness the session has,
/// rather than being lost.
pub(super) fn start_queued_handoff(host: &Arc<Host>, id: &str, mut message: QueuedMessage) {
    let Some(target) = message.handoff.take() else { return };
    host.hold_queue(id);
    let (host, id) = (host.clone(), id.to_string());
    tokio::spawn(async move {
        // The turn before it may still be putting itself away.
        turn_ends(Duration::from_secs(10), Duration::from_millis(50), || host.db.thread(&id).map(|thread| thread.status)).await;
        let moved = match move_target(&host, &id, target.harness) {
            Ok(Some(thread)) => {
                let brief = super::fresh::live_brief(&host, &id).await;
                if super::session::queue_stopped(&host, &id) {
                    return host.release_queue(&id);
                }
                // Taken back meanwhile: the session stays, and what is next in the queue goes.
                if host.db.queued_state(&message.id).as_deref() != Some("queued") {
                    host.tell(&id, Command::Release(None));
                    return;
                }
                move_over(&host, &thread, target.harness, target.model, target.effort, brief).await
            }
            Ok(None) => {
                apply_same_harness_options(&host, &id, target.model, target.effort);
                Ok(())
            }
            Err(why) => Err(why),
        };
        if let Err(why) = moved {
            tracing::warn!(thread = %id, "queued handoff failed, sending on the current harness: {}", why.message);
        }
        // The session lifts the hold and sends the message as it takes this.
        host.tell(&id, Command::Release(Some(message)));
        if host.db.thread(&id).is_none() {
            host.release_queue(&id);
        }
    });
}

/// Whether the session stopped answering within `patience`, looking every `poll`: a deferred handoff waits here
/// instead of stopping the agent mid-turn. A session that is gone counts as finished.
pub(super) async fn turn_ends(patience: Duration, poll: Duration, status: impl Fn() -> Option<ThreadStatus>) -> bool {
    let deadline = Instant::now() + patience;
    loop {
        if !status().is_some_and(ThreadStatus::busy) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(poll).await;
    }
}

/// Move a conversation to another harness: the old session ends, and the new one is seeded with the transcript.
pub async fn handoff(
    host: &Arc<Host>,
    id: &str,
    harness: crate::harness::Harness,
    model: Option<String>,
    effort: Option<String>,
) -> Result<(), RpcError> {
    let Some(thread) = move_target(host, id, harness)? else {
        apply_same_harness_options(host, id, model, effort);
        return Ok(());
    };
    // With a warm cache, the outgoing session writes the brief itself. It must then stop before anything queued can
    // start, so the brief still describes where the session is.
    let brief = super::fresh::live_brief(host, id).await;
    if brief.is_some() && let Some(actor) = host.running_session(id) {
        let (tx, rx) = tokio::sync::oneshot::channel();
        actor.send(Command::StopIfIdle(tx));
        if !matches!(tokio::time::timeout(Duration::from_secs(5), rx).await, Ok(Ok(true))) {
            return Err(RpcError::new(ErrorCode::Conflict, "The session changed during handoff. Finish the current work first."));
        }
    }
    move_over(host, &thread, harness, model, effort, brief).await
}

/// The session as it stands before a move to `harness`, or `None` when it already runs there.
fn move_target(host: &Host, id: &str, harness: crate::harness::Harness) -> Result<Option<ThreadSummary>, RpcError> {
    let thread = thread(host, id)?;
    if thread.harness == harness {
        return Ok(None);
    }
    match capabilities::handoff(thread.harness, harness).refusal() {
        Some(reason) => Err(RpcError::new(ErrorCode::Unsupported, reason)),
        None => Ok(Some(thread)),
    }
}

/// Stop `thread`'s agent and start `harness` in its place, with `brief` or else the transcript to go on.
async fn move_over(
    host: &Arc<Host>,
    thread: &ThreadSummary,
    harness: crate::harness::Harness,
    model: Option<String>,
    effort: Option<String>,
    brief: Option<String>,
) -> Result<(), RpcError> {
    let id = thread.id.as_str();
    let place = host.place_lock(id);
    let _place = place.lock().await;
    // The old actor must be gone before the row changes: while it lives it keeps saving its own status and turns, and
    // `host.session` would hand back its handle instead of a new one. An actor that will not stop is an error, not a
    // handoff that silently did nothing.
    if !host.stop_session(id, std::time::Duration::from_secs(5)).await {
        return Err(RpcError::new(ErrorCode::Conflict, "The running session did not stop. Try again in a moment."));
    }
    let from = thread.harness.name().to_string();
    host.db.set_harness(id, harness, model.as_deref(), effort.as_deref());
    // One a message started in between still runs the old harness.
    if host.running_session(id).is_some() {
        host.stop_session(id, std::time::Duration::from_secs(5)).await;
    }
    host.db.set_session_id(id, None);
    let seed = !host.db.entries(id).is_empty();
    host.db.update_thread_meta(id, |meta| {
        meta["seedHistory"] = json!(seed);
        meta["seedFrom"] = json!(from);
        meta["handoffBrief"] = json!(brief);
        meta["cacheBust"] = json!("handoff");
    });
    host.append_entries(id, vec![Entry::notice(format!("Handed off from {from} to {}.", harness.name()), false)]);
    host.publish_row(id);
    host.session(id);
    Ok(())
}

/// Delete a thread, every thread under it, and their rows. The sessions go first: an actor's final save would
/// otherwise put back a row that was just deleted.
async fn delete_thread(host: &Arc<Host>, id: &str) -> Result<(), RpcError> {
    thread(host, id)?;
    let tree = tree_of(&host.db.threads(), id);
    if !host.stop_sessions(&tree, std::time::Duration::from_secs(5)).await {
        return Err(RpcError::new(ErrorCode::Conflict, "That thread's session is still stopping. Try again in a moment."));
    }
    // Deepest first, so a client never sees a child outlive the thread it hangs from.
    let mut notify_unlinked = HashSet::new();
    for thread in tree.iter().rev() {
        for linked in host.db.linked_sessions(thread) {
            if !tree.contains(&linked) {
                notify_unlinked.insert(linked);
            }
        }
        host.forget_session(thread);
        host.set_cache_deadline(thread, None);
        if let Some(row) = host.db.thread(thread) {
            // Its checkpoints' refs are in the project's repository, which its worktree may no longer be there to name.
            let project = row.project_id.and_then(|id| host.db.projects().into_iter().find(|p| p.id == id)).map(|p| std::path::PathBuf::from(p.path));
            let folder = Some(std::path::PathBuf::from(row.cwd)).filter(|cwd| cwd.is_dir()).or(project);
            let id = thread.clone();
            if let Some(folder) = folder {
                let _ = tokio::task::spawn_blocking(move || crate::git::snapshot::forget(&folder, &id)).await;
            }
        }
        host.db.delete_thread(thread);
        host.publish(Event::ThreadRemoved { seq: host.next_seq(), id: thread.clone() });
    }
    for linked in notify_unlinked {
        host.publish_attached_state(&linked);
    }
    Ok(())
}

/// Close or reopen a thread, publishing the updated row. Closing stops everything in it (`shut_down`) and cleans up a
/// merged worktree.
pub(super) fn set_closed(host: &Arc<Host>, id: &str, closed: bool) -> Result<(), RpcError> {
    thread(host, id)?;
    if closed {
        host.db.set_stamp(id, Stamp::Closed, Some(now_ms()));
        host.db.set_stamp(id, Stamp::Snoozed, None);
    } else {
        host.db.set_stamp(id, Stamp::Closed, None);
    }
    publish_close(host, id, closed);
    Ok(())
}

pub(super) fn publish_close(host: &Arc<Host>, id: &str, closed: bool) {
    host.publish_row(id);
    super::peers::schedule_push(host.clone());
    if closed {
        let (host, id) = (host.clone(), id.to_string());
        tokio::spawn(async move {
            shut_down(&host, &id).await;
            super::worktrees::remove_if_merged(&host, &id).await;
        });
    }
}

/// End what a closed session still has running: its agent and every subagent under it, whose reports would otherwise
/// start it again. What waited in a queue stays there until the user sends something.
async fn shut_down(host: &Arc<Host>, id: &str) {
    let closed = || host.db.thread(id).is_some_and(|thread| thread.closed_at.is_some());
    if !closed() {
        return;
    }
    // Only what waited before the close: a message sent from here on is the user's word to go on.
    for thread in tree_of(&host.db.threads(), id).iter().filter(|thread| !host.db.queued(thread).is_empty()) {
        super::session::set_queue_stopped(host, thread, true);
    }
    // An agent can start one more subagent while it is being stopped, so look again until nothing runs.
    for _ in 0..3 {
        let tree = tree_of(&host.db.threads(), id);
        if !closed() || !tree.iter().any(|thread| host.running_session(thread).is_some()) {
            break;
        }
        super::subagents::silence(host, &tree);
        host.stop_sessions(&tree, Duration::from_secs(10)).await;
    }
    // A message the user sent while the agent stopped is in the queue, with nobody left to read it.
    if host.running_session(id).is_none() && !super::session::queue_stopped(host, id) && !host.db.queued(id).is_empty() {
        host.session(id);
    }
}

/// Whether `thread` is closed, itself or with the session it works for.
pub(super) fn is_closed(all: &[ThreadSummary], thread: &ThreadSummary) -> bool {
    let mut at = Some(thread);
    // Bounded by the list, so a row that names itself as its parent cannot hold it.
    for _ in 0..=all.len() {
        let Some(current) = at else { return false };
        if current.closed_at.is_some() {
            return true;
        }
        at = current.parent_id.as_deref().and_then(|parent| all.iter().find(|thread| thread.id == parent));
    }
    false
}

/// `id` and every thread below it, the thread itself first.
pub(super) fn tree_of(all: &[ThreadSummary], id: &str) -> Vec<String> {
    let mut tree = vec![id.to_string()];
    let mut at = 0;
    while at < tree.len() {
        let parent = tree[at].clone();
        tree.extend(all.iter().filter(|thread| thread.parent_id.as_deref() == Some(parent.as_str())).map(|thread| thread.id.clone()));
        at += 1;
    }
    tree
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_subagent_is_closed_with_the_session_it_works_for() {
        let row = |id: &str, parent: Option<&str>, closed_at| ThreadSummary { id: id.into(), parent_id: parent.map(String::from), closed_at, ..Default::default() };
        let all = [row("root", None, Some(1)), row("child", Some("root"), None), row("grandchild", Some("child"), None), row("other", None, None), row("loop", Some("loop"), None)];
        assert_eq!(all.iter().map(|t| is_closed(&all, t)).collect::<Vec<_>>(), [true, true, true, false, false]);
    }

    #[test]
    fn a_parented_thread_does_not_inherit_the_default_effort() {
        let mut settings = crate::store::Settings::default();
        settings.new_session.effort = Some(crate::harness::defaults::Effort::High);
        let options = |parented: bool| ThreadOptions {
            harness: crate::harness::Harness::Claude,
            model: None,
            effort: None,
            permission: None,
            in_linked_worktree: false,
            parented,
        };
        // The user's own sessions keep the default; a parented thread runs at its model's own default.
        assert_eq!(prepare_thread(&settings, "/tmp", None, options(false)).effort.as_deref(), Some("high"));
        assert_eq!(prepare_thread(&settings, "/tmp", None, options(true)).effort, None);
        // An effort asked for still applies to a parented thread.
        let mut asked = options(true);
        asked.effort = Some("low".into());
        assert_eq!(prepare_thread(&settings, "/tmp", None, asked).effort.as_deref(), Some("low"));
    }

    fn client(scopes: &[&str]) -> Client {
        Client::new(String::new(), Identity { device: None, scopes: scopes.iter().map(|s| s.to_string()).collect() })
    }

    #[tokio::test]
    async fn hello_rejects_missing_and_mismatched_protocol_versions() {
        let (_data, host) = crate::host::test_host();
        let mut client = client(&["read", "write", "orchestrate"]);
        for params in [json!({}), json!({"protocolVersion": 1}), json!({"protocolVersion": 3})] {
            let error = dispatch(&host, &mut client, "host.hello", params).await.unwrap_err();
            assert_eq!(error.code, ErrorCode::Unsupported);
            assert_eq!(error.message, "Update m4code");
        }
        let welcome = dispatch(
            &host,
            &mut client,
            "host.hello",
            json!({"protocolVersion": crate::protocol::PROTOCOL_VERSION}),
        ).await.unwrap();
        assert_eq!(welcome["host"]["protocolVersion"], json!(crate::protocol::PROTOCOL_VERSION));
    }

    fn thread(host: &Host, id: &str, parent: Option<&str>) {
        let summary = ThreadSummary { id: id.into(), cwd: "/w".into(), title: format!("thread {id}"), parent_id: parent.map(String::from), ..Default::default() };
        host.db.insert_thread(&summary).unwrap();
    }

    #[test]
    fn a_read_only_device_reads_the_harness_page_and_writes_nothing() {
        for method in ["harness.config", "harness.models", "platform.editors", "github.items", "git.status", "skills.list"] {
            assert_eq!(scope(method), "read", "{method} only reads");
        }
        for method in ["github.change", "github.createIssue", "git.pull", "git.commit", "git.putFile", "skills.toggle"] {
            assert_ne!(scope(method), "read", "{method} changes something");
        }
        // A write-scope device may write files; it must not be able to make the host run one of them.
        for method in ["harness.set", "harness.setModels", "platform.openEditor", "platform.reveal"] {
            assert_eq!(scope(method), "orchestrate", "{method} can start a program");
        }
        assert_eq!(scope("settings.set"), "orchestrate");
        assert_eq!(scope("terminal.spawn"), "terminal");
    }

    #[tokio::test]
    async fn a_retry_of_a_command_id_returns_the_first_result_and_does_not_run_again() {
        let (_data, host) = crate::host::test_host();
        thread(&host, "t", None);
        let mut client = client(&["read", "write"]);
        let first = dispatch(&host, &mut client, "threads.rename", json!({"id": "t", "title": "one", "commandId": "c1"})).await.unwrap();
        let again = dispatch(&host, &mut client, "threads.rename", json!({"id": "t", "title": "two", "commandId": "c1"})).await.unwrap();
        assert_eq!(first, again);
        assert_eq!(host.db.thread("t").unwrap().title, "one", "the retry never ran");
        let moved = dispatch(&host, &mut client, "threads.rename", json!({"id": "t", "title": "two", "commandId": "c2"})).await.unwrap();
        assert_eq!(moved, Value::Null);
        assert_eq!(host.db.thread("t").unwrap().title, "two");
    }

    #[tokio::test]
    async fn a_retry_waits_for_the_call_that_holds_its_command_id() {
        let (_data, host) = crate::host::test_host();
        thread(&host, "t", None);
        assert!(host.db.claim_command("c1", Some("t")));
        let mut client = client(&["read", "write"]);
        let first = host.clone();
        tokio::spawn(async move {
            // Longer than the two seconds a retry used to wait.
            tokio::time::sleep(std::time::Duration::from_millis(2_500)).await;
            first.db.commit_command("c1", Some("t"), "threads.rename", &Value::Null, &json!("first")).unwrap();
        });
        let result = dispatch(&host, &mut client, "threads.rename", json!({"id": "t", "title": "x", "commandId": "c1"})).await.unwrap();
        assert_eq!(result, json!("first"));
        assert_ne!(host.db.thread("t").unwrap().title, "x", "it never ran a second time");

        // A claim whose call failed leaves the id to the retry.
        assert!(host.db.claim_command("c2", Some("t")));
        host.db.release_command("c2");
        dispatch(&host, &mut client, "threads.rename", json!({"id": "t", "title": "y", "commandId": "c2"})).await.unwrap();
        assert_eq!(host.db.thread("t").unwrap().title, "y");
        // So does a call that fails here.
        dispatch(&host, &mut client, "threads.rename", json!({"id": "t", "commandId": "c3"})).await.unwrap_err();
        assert!(!host.db.command_pending("c3"));
    }

    #[tokio::test]
    async fn opening_and_leaving_a_thread_tracks_who_is_viewing_it() {
        let (_data, host) = crate::host::test_host();
        thread(&host, "t", None);
        let mut client = client(&["read"]);
        client.connection = "socket-1".into();
        dispatch(&host, &mut client, "threads.get", json!({"id": "t"})).await.unwrap();
        assert!(host.thread_is_viewed("t"));
        dispatch(&host, &mut client, "threads.unsubscribe", json!({"id": "t"})).await.unwrap();
        assert!(!host.thread_is_viewed("t"));
        dispatch(&host, &mut client, "threads.get", json!({"id": "t"})).await.unwrap();
        host.clear_connection_viewing("socket-1");
        assert!(!host.thread_is_viewed("t"));
    }

    #[tokio::test]
    async fn a_client_that_asks_for_pictures_gets_the_conversation_without_them() {
        use crate::harness::thread::ToolCall;
        let (_data, host) = crate::host::test_host();
        thread(&host, "t", None);
        let picture = |data: &str| ToolContent::Image { mime: "image/png".into(), data: data.into() };
        let call = ToolCall { id: "shot".into(), content: vec![ToolContent::Text("two".into()), picture("AAAA"), picture("BBBB")], ..Default::default() };
        host.db.save_entries("t", &[(0, &Entry::Tool(call))], 1);
        let shown = |detail: &Value| detail["entries"][0]["Tool"]["content"].clone();

        let mut old = client(&["read"]);
        let whole = dispatch(&host, &mut old, "threads.get", json!({"id": "t"})).await.unwrap();
        assert_eq!(shown(&whole)[1]["Image"]["data"], "AAAA", "a client that cannot ask still gets them");

        let mut client = client(&["read"]);
        dispatch(&host, &mut client, "host.hello", json!({"protocolVersion": 2, "lazyImages": true})).await.unwrap();
        let light = dispatch(&host, &mut client, "threads.get", json!({"id": "t"})).await.unwrap();
        assert_eq!(shown(&light), json!([{"Text": "two"}, {"Image": {"mime": "image/png", "data": ""}}, {"Image": {"mime": "image/png", "data": ""}}]));

        let ask = |tool: &str, part: usize| json!({"id": "t", "toolId": tool, "part": part});
        assert_eq!(dispatch(&host, &mut client, "threads.toolImage", ask("shot", 2)).await.unwrap(), "BBBB");
        for missing in [ask("shot", 0), ask("shot", 3), ask("other", 1)] {
            assert_eq!(dispatch(&host, &mut client, "threads.toolImage", missing).await.unwrap_err().code, ErrorCode::NotFound);
        }
    }

    #[tokio::test]
    async fn rewinding_files_refuses_a_checkpoint_from_another_folder() {
        let (_data, host) = crate::host::test_host();
        let (taken, now) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(now.path().join("work.txt"), "the other checkout's own work").unwrap();
        for harness in crate::harness::Harness::registered() {
            if harness.adapter().capabilities.get(Group::Rewind).refusal().is_none() {
                let summary = ThreadSummary { id: "t".into(), cwd: now.path().to_string_lossy().into(), harness, ..Default::default() };
                host.db.insert_thread(&summary).unwrap();
                break;
            }
        }
        let checkpoint = crate::protocol::Checkpoint { ordinal: 1, git_ref: "refs/m4code/x".into(), entry_index: 0, created_at: 0, prompt: "p".into() };
        host.db.add_checkpoint("t", &taken.path().to_string_lossy(), &checkpoint);
        let mut client = client(&["read", "write"]);
        let error = dispatch(&host, &mut client, "threads.rewind", json!({"id": "t", "ordinal": 1, "files": true})).await.unwrap_err();
        assert!(error.message.contains("Switch back"), "{}", error.message);
        assert_eq!(std::fs::read_to_string(now.path().join("work.txt")).unwrap(), "the other checkout's own work");
        assert_eq!(host.db.checkpoints("t").len(), 1, "nothing was cut");
    }

    #[tokio::test]
    async fn deleting_a_thread_takes_its_children_and_grandchildren() {
        let (_data, host) = crate::host::test_host();
        thread(&host, "root", None);
        thread(&host, "child", Some("root"));
        thread(&host, "grandchild", Some("child"));
        thread(&host, "other", None);
        let mut client = client(&["read", "write"]);
        dispatch(&host, &mut client, "threads.delete", json!({"id": "root"})).await.unwrap();
        assert!(host.db.thread("root").is_none());
        assert!(host.db.thread("child").is_none());
        assert!(host.db.thread("grandchild").is_none(), "a grandchild goes too");
        assert!(host.db.thread("other").is_some(), "another thread stays");
    }

    #[tokio::test]
    async fn a_whole_filesystem_is_no_workspace_for_a_thread_or_a_project() {
        let (_data, host) = crate::host::test_host();
        let mut wide = client(&["read", "write", "orchestrate"]);
        let create = json!({"cwd": "/", "attachments": [], "side": false, "worktree": false});
        let error = dispatch(&host, &mut wide, "threads.create", create).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::BadRequest, "a thread cannot run on top of a whole filesystem");
        let error = dispatch(&host, &mut wide, "projects.add", json!({"path": "/"})).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::BadRequest);
        let outside = tempfile::tempdir().unwrap();
        let raw = outside.path().to_string_lossy().into_owned();
        let under_home = crate::host::path_under_home(outside.path());
        if !under_home {
            let mut plain = client(&["read", "write"]);
            let error = dispatch(&host, &mut plain, "projects.add", json!({"path": raw})).await.unwrap_err();
            assert_eq!(error.code, ErrorCode::Forbidden, "a write-scope device may not make any folder a project");
        }
    }

    #[tokio::test]
    async fn a_send_with_handoff_moves_an_idle_thread_and_preserves_effort() {
        let (_data, host) = crate::host::test_host();
        thread(&host, "t", None);
        let prior = [
            crate::harness::thread::Entry::User("plan it".into()),
            crate::harness::thread::Entry::Agent("step 1".into()),
        ];
        host.db.save_entries("t", &prior.iter().enumerate().collect::<Vec<_>>(), prior.len());
        let mut client = client(&["read", "write"]);
        let res = dispatch(
            &host,
            &mut client,
            "message.send",
            json!({
                "threadId": "t",
                "text": "now implement step 2",
                "attachments": [],
                "steer": false,
                "handoff": { "harness": "codex", "model": "gpt-5", "effort": "high" }
            }),
        )
        .await
        .unwrap();
        assert_eq!(res["outcome"], "sent");
        assert_eq!(res["queued"], false);
        let row = host.db.thread("t").unwrap();
        assert_eq!(row.harness, crate::harness::Harness::Codex);
        assert_eq!(row.model.as_deref(), Some("gpt-5"));
        assert_eq!(row.effort.as_deref(), Some("high"));
        let meta = host.db.thread_meta("t");
        assert_eq!(meta["seedHistory"], json!(true));
        assert_eq!(meta["seedFrom"], json!("Claude Code"));
        let entries = host.db.entries("t");
        assert!(
            matches!(entries.get(2), Some(crate::harness::thread::Entry::Notice { text, .. }) if text == "Handed off from Claude Code to Codex."),
            "expected handoff notice after prior conversation, got {entries:?}"
        );
        host.stop_session("t", Duration::from_secs(1)).await;
    }
}
