//! JSON-RPC method dispatch (`CONTRACT.md` is the list). Every call is authorized here against the caller's scopes
//! before it reaches an area; mutating calls carrying a `commandId` are deduplicated through the receipt table.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use tokio::time::Instant;

use crate::harness::capabilities::{self, Initiator};
use crate::harness::permission::Permission;
use crate::protocol::{CreateThread, ErrorCode, Event, Project, QueuedMessage, RpcError, SendMessage, ThreadDetail, ThreadStatus, Welcome};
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
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

fn not_found(what: &str) -> RpcError {
    RpcError::new(ErrorCode::NotFound, format!("No such {what}."))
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
    "worktrees.list",
    "worktrees.inspect",
    "worktrees.stored",
    "github.items",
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
    "threads.unsubscribe",
    "usage.windows",
    "intelligence.history",
    "intelligence.session",
    "intelligence.forecast",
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
    if method.starts_with("terminal.") {
        return "terminal";
    }
    match method {
        "devices.pair" | "devices.revoke" | "peers.link" | "peers.unlink" | "peers.sync" | "peers.invite" | "settings.set" | "projects.update" => "orchestrate",
        "intelligence.import" | "intelligence.backlog" => "orchestrate",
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
    if let Some((_, result)) = host.db.receipt(&command_id) {
        return Ok(result);
    }
    let thread = receipt_thread(method, &params);
    if !host.db.claim_command(&command_id, thread.as_deref()) {
        // Another call holds this id: wait for its result rather than running the method a second time.
        for _ in 0..40 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            if let Some((_, result)) = host.db.receipt(&command_id) {
                return Ok(result);
            }
            if !host.db.command_pending(&command_id) {
                break;
            }
        }
        return Err(RpcError::new(ErrorCode::Conflict, "That command is still running on this host."));
    }
    match call(host, client, method, params).await {
        Ok(result) => {
            let _ = host.db.commit_command(&command_id, thread.as_deref(), method, &Value::Null, &result);
            Ok(result)
        }
        Err(why) => {
            // A call that failed leaves nothing behind: a retry with the same id may run it.
            host.db.release_command(&command_id);
            Err(why)
        }
    }
}

/// The id a mutating call carries so that a retry returns the first result. Per-keystroke terminal calls carry none: a
/// receipt for each would be a row per character typed.
fn receipt_id(method: &str, params: &Value) -> Option<String> {
    if matches!(method, "terminal.input" | "terminal.resize") {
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
        "host.hello" => {
            if let Some(device_id) = client.identity.device.as_deref() {
                let kind = params.get("clientKind").and_then(|k| serde_json::from_value::<crate::protocol::ClientKind>(k.clone()).ok());
                // Bounded, since it is stored and passed on to every peer.
                let client_id = params.get("clientId").and_then(Value::as_str).filter(|id| !id.is_empty() && id.len() <= 64);
                host.db.set_device_client(device_id, kind, client_id);
            }
            let welcome = Welcome {
                host: host.descriptor(),
                home: directories::BaseDirs::new().map(|d| d.home_dir().to_string_lossy().into_owned()).unwrap_or_default(),
                projects: projects(host),
                threads: host.decorate_summaries(host.db.threads()),
                harnesses: host.harnesses_for_hello(),
                usage: super::usage::windows(host),
                settings: host.settings_value(),
                peers: super::peers::list_peers(host),
                seq: host.seq(),
            };
            Ok(serde_json::to_value(welcome)?)
        }
        "threads.get" => {
            #[derive(Deserialize)]
            struct P { id: String }
            let P { id } = parse(params)?;
            // One column: reading a thread must not write back a status that a running turn has since replaced.
            if !host.db.set_stamp(&id, Stamp::Visited, Some(now_ms())) {
                return Err(not_found("thread"));
            }
            // Subscribed before the read: an event published in between reaches the client, which replays it over the
            // answer, and whole-entry events make that harmless.
            client.subscriptions.insert(id.clone());
            host.set_thread_viewing(&client.connection, &id, true);
            let summary = host.decorate_summary(host.db.thread(&id).ok_or_else(|| not_found("thread"))?);
            // A running session saves a quarter second behind what it has published, so it answers for itself.
            let live = match host.running_session(&id) {
                Some(session) => session.snapshot().await,
                None => None,
            };
            let detail = match live {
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
            Ok(serde_json::to_value(detail)?)
        }
        "threads.unsubscribe" => {
            #[derive(Deserialize)]
            struct P { id: String }
            let P { id } = parse(params)?;
            client.subscriptions.remove(&id);
            host.set_thread_viewing(&client.connection, &id, false);
            ok()
        }
        "threads.create" => {
            super::intelligence::backlog::yield_to_user(host);
            let role = params["autoRole"].as_str().map(str::to_owned);
            let allow_reserve = params["overrideReserve"] == true;
            let mut p: CreateThread = parse(params)?;
            let _guard = if role.is_some() { Some(host.routing.lock().await) } else { None };
            let decision = if let Some(role) = role {
                let permission = p.permission.or(host.settings().new_session.permission_mode);
                let eligible: Vec<_> = host.harnesses().iter()
                    .filter(|h| permission.is_none_or(|v| h.permissions.contains(&v)))
                    .map(|h| h.harness.key().to_owned()).collect();
                let d = super::intelligence::route(host, &role, p.prompt.as_deref().unwrap_or_default(), allow_reserve, Some(&eligible))?;
                p.harness = Some(d.harness);
                p.model = Some(d.model.clone());
                p.effort = d.effort.clone();
                Some(d)
            } else { None };
            let defer_prompt = decision.as_ref().is_some_and(|d| d.role == "Think") && p.parent_id.is_none()
                && p.prompt.as_deref().is_some_and(|t| !t.trim().is_empty());
            let mut deferred = None;
            if defer_prompt {
                deferred = Some((p.prompt.take(), std::mem::take(&mut p.attachments), p.origin.take()));
            }
            let thread = create_routed(host, p, client.identity.allows("orchestrate"), decision).await?;
            let planned_scout = deferred
                .as_ref()
                .and_then(|(prompt, _, _)| prompt.as_deref())
                .and_then(|prompt| super::intelligence::asymmetric::plan_turn0_scout(host, &thread, prompt));
            drop(_guard);
            if let Some((Some(prompt), attachments, origin)) = deferred {
                if let Some(scout_decision) = planned_scout {
                    tokio::spawn(super::intelligence::asymmetric::run_turn0_scout(
                        host.clone(),
                        thread.clone(),
                        scout_decision,
                        prompt,
                        attachments,
                        origin,
                    ));
                } else {
                    let message = QueuedMessage { id: uuid::Uuid::now_v7().to_string(), text: prompt, attachments, created_at: now_ms(), origin };
                    host.session(&thread.id).send(Command::Send(message, false));
                }
            }
            Ok(serde_json::to_value(thread)?)
        }
        "threads.rename" => {
            #[derive(Deserialize)]
            struct P { id: String, title: String }
            let P { id, title } = parse(params)?;
            let trimmed = title.trim();
            if !host.db.set_title(&id, trimmed) {
                return Err(not_found("thread"));
            }
            host.publish_row(&id);
            if let Some(session) = host.running_session(&id) {
                session.send(Command::Rename(trimmed.to_string()));
            }
            ok()
        }
        "threads.regenerateTitle" => {
            #[derive(Deserialize)]
            struct P { id: String }
            let P { id } = parse(params)?;
            let title = host.regenerate_title(&id).await?;
            Ok(serde_json::to_value(title)?)
        }
        "threads.delete" => {
            #[derive(Deserialize)]
            struct P { id: String }
            let P { id } = parse(params)?;
            delete_thread(host, &id).await?;
            ok()
        }
        "threads.setOption" => {
            #[derive(Deserialize)]
            struct P { id: String, category: String, value: String }
            let P { id, category, value } = parse(params)?;
            if host.db.thread(&id).is_none() {
                return Err(not_found("thread"));
            }
            match category.as_str() {
                "model" => host.db.set_options(&id, Some(&value), None, None),
                "thought_level" => {
                    host.db.set_options(&id, None, Some(&value), None);
                    // Pin manual effort choices on Auto sessions so per-turn effort scaling does not override them.
                    let mut meta = host.db.thread_meta(&id);
                    if !meta["autoRole"].is_null() {
                        meta["manualEffortPinned"] = json!(true);
                        meta["autoEffortReason"] = json!("Pinned manually");
                        host.db.set_thread_meta(&id, &meta);
                    }
                }
                _ => {}
            }
            host.publish_row(&id);
            if let Some(session) = host.running_session(&id) {
                session.send(Command::SetOption { category, value });
            }
            ok()
        }
        "threads.setPermission" => {
            #[derive(Deserialize)]
            struct P { id: String, permission: Permission }
            let P { id, permission } = parse(params)?;
            if host.db.thread(&id).is_none() {
                return Err(not_found("thread"));
            }
            host.db.set_options(&id, None, None, Some(permission));
            host.publish_row(&id);
            if let Some(session) = host.running_session(&id) {
                session.send(Command::SetPermission(permission));
            }
            ok()
        }
        "threads.setHarness" => {
            #[derive(Deserialize)]
            struct P {
                id: String,
                harness: crate::harness::Harness,
                model: Option<String>,
                #[serde(default)]
                effort: Option<String>,
            }
            let P { id, harness, model, effort } = parse(params)?;
            handoff(host, &id, harness, model, effort).await?;
            ok()
        }
        "threads.triage" => {
            #[derive(Deserialize)]
            struct P { id: String, action: String, until: Option<i64>, position: Option<i64> }
            let P { id, action, until, position } = parse(params)?;
            if action == "archive" {
                set_archived(host, &id, true)?;
                return ok();
            }
            if action == "unarchive" {
                set_archived(host, &id, false)?;
                return ok();
            }
            if host.db.thread(&id).is_none() {
                return Err(not_found("thread"));
            }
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
            // Archived and snoozed are mutually exclusive tucked-away states.
            if action == "snooze" {
                host.db.set_stamp(&id, Stamp::Archived, None);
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
            if let Some(session) = host.running_session(&id) {
                session.send(Command::Interrupt);
            }
            ok()
        }
        "threads.compact" => {
            let id = id_param(params)?;
            host.session(&id).send(Command::Compact);
            ok()
        }
        "threads.attachGithub" => {
            #[derive(Deserialize)]
            struct P {
                id: String,
                #[serde(default)]
                repo: Option<String>,
                pull: bool,
                number: u32,
                #[serde(default)]
                title: Option<String>,
                #[serde(default)]
                state: Option<crate::protocol::github::GithubState>,
            }
            let P { id, repo, pull, number, title, state } = parse(params)?;
            if host.db.thread(&id).is_none() {
                return Err(not_found("thread"));
            }
            let repo = repo.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
            let item = crate::protocol::github::AttachedGithub { repo, pull, number, title, state };
            host.attach_github(&id, &item);
            ok()
        }
        "threads.detachGithub" => {
            #[derive(Deserialize)]
            struct P {
                id: String,
                #[serde(default)]
                repo: Option<String>,
                pull: bool,
                number: u32,
            }
            let P { id, repo, pull, number } = parse(params)?;
            if host.db.thread(&id).is_none() {
                return Err(not_found("thread"));
            }
            let repo = repo.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
            host.detach_github(&id, repo.as_deref(), pull, number);
            ok()
        }
        "threads.linkSession" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { id: String, target_id: String }
            let P { id, target_id } = parse(params)?;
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
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { id: String, target_id: String }
            let P { id, target_id } = parse(params)?;
            if host.db.thread(&id).is_none() {
                return Err(not_found("thread"));
            }
            host.unlink_sessions(&id, &target_id);
            ok()
        }
        "threads.rewind" => {
            #[derive(Deserialize)]
            struct P { id: String, ordinal: u32, files: bool }
            let P { id, ordinal, files } = parse(params)?;
            let thread = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
            if let Some(reason) = thread.harness.adapter().capabilities.rewind().refusal() {
                return Err(RpcError::new(ErrorCode::Failed, reason));
            }
            let checkpoint = host.db.checkpoints(&id).into_iter().find(|c| c.ordinal == ordinal).ok_or_else(|| not_found("checkpoint"))?;
            if files {
                let cwd = std::path::PathBuf::from(&thread.cwd);
                let git_ref = checkpoint.git_ref.clone();
                tokio::task::spawn_blocking(move || {
                    let patch = crate::git::snapshot::capture(&cwd, &git_ref)?;
                    crate::git::snapshot::restore(&cwd, &git_ref, &patch)
                }).await.map_err(|e| RpcError::from(e.to_string()))?.map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
            }
            host.db.drop_checkpoints_after(&id, ordinal.saturating_sub(1));
            let len = checkpoint.entry_index as usize;
            match host.running_session(&id) {
                Some(session) => { session.send(Command::Truncate(len)); }
                None => {
                    let entries = host.db.entries(&id);
                    host.db.save_entries(&id, &[], len.min(entries.len()));
                    let mut meta = host.db.thread_meta(&id);
                    meta["seedHistory"] = json!(len > 0);
                    host.db.set_thread_meta(&id, &meta);
                    host.db.set_session_id(&id, None);
                    host.publish_thread(Event::Truncate { thread_id: id.clone(), len: len as u32 }, &id);
                }
            }
            ok()
        }
        "threads.fork" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { id: String, entry_index: usize }
            let P { id, entry_index } = parse(params)?;
            let source = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
            if let Some(reason) = source.harness.adapter().capabilities.fork().refusal() {
                return Err(RpcError::new(ErrorCode::Failed, reason));
            }
            let entries = host.db.entries(&id);
            let mut thread = new_thread(&source.cwd, source.project_id.clone(), source.harness);
            thread.title = format!("{} (fork)", source.title);
            thread.model = source.model.clone();
            thread.effort = source.effort.clone();
            thread.permission = source.permission;
            host.db.insert_thread(&thread).map_err(RpcError::from)?;
            // A client may name any index, including one past the end: the fork keeps what the source has.
            let kept: Vec<_> = entries.iter().take(entry_index.saturating_add(1).min(entries.len())).enumerate().collect();
            host.db.save_entries(&thread.id, &kept, kept.len());
            host.db.set_thread_meta(&thread.id, &json!({"seedHistory": true}));
            host.publish(Event::Thread { seq: host.next_seq(), thread: thread.clone() });
            Ok(serde_json::to_value(thread)?)
        }
        "threads.continueFresh" => {
            let id = id_param(params)?;
            let source = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
            if let Some(reason) = source.harness.adapter().capabilities.continue_fresh().refusal() {
                return Err(RpcError::new(ErrorCode::Failed, reason));
            }
            let thread = super::fresh::continue_fresh(host, &id).await?;
            Ok(serde_json::to_value(thread)?)
        }
        "message.send" => {
            super::intelligence::backlog::yield_to_user(host);
            let override_reserve = params["overrideReserve"] == true;
            let requested = params["autoRole"].as_str().map(str::to_owned);
            let mut p: SendMessage = parse(params)?;
            let thread = host.db.thread(&p.thread_id).ok_or_else(|| not_found("thread"))?;
            if p.text.trim().is_empty() && p.attachments.is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "Nothing to send."));
            }
            let busy = matches!(thread.status, ThreadStatus::Working | ThreadStatus::NeedsYou | ThreadStatus::Starting);
            let meta = host.db.thread_meta(&thread.id);
            let auto_on = !meta["autoRole"].is_null() && super::intelligence::config(host)["enabled"] == true;
            // Routing decisions and the spends they admit are serialized, so two sends cannot book the same headroom.
            let mut routing = if auto_on { Some(host.routing.lock().await) } else { None };
            // A slash command (a compaction, a skill) spends like any turn: under a guarded reserve it needs the same fit.
            if auto_on && p.text.trim_start().starts_with('/') && !override_reserve
                && super::intelligence::config(host)["strict"] == true && !super::intelligence::can_spend(host, &thread.id)
            {
                return Err(RpcError::new(ErrorCode::BadRequest, "Reserve protected. Override once to proceed with uncertain or low capacity."));
            }
            let mut next = None;
            if let Some(previous) = meta["autoRole"].as_str()
                && p.handoff.is_none() && !p.text.starts_with('/')
                && super::intelligence::config(host)["enabled"] == true
            {
                // A task boundary (the agent's hint, or the user's own words) or a cold cache reassesses.
                let shift = if requested.is_none() && !busy { super::intelligence::phase_shift(host, &thread.id, previous, &p.text) } else { None };
                let role = requested.as_deref().or(shift.as_deref()).unwrap_or(previous);
                let strict = super::intelligence::config(host)["strict"] == true;
                let stall = !busy && super::intelligence::stalled(host, &thread.id);
                let cold = !busy && super::intelligence::is_cold_pivot(host, &thread, now_ms());
                if shift.as_deref() == Some("Build") && super::intelligence::normalize(previous) == Some("Think") {
                    super::intelligence::asymmetric::capture_blueprint(host, &thread.id, &p.text);
                }
                if requested.is_some() || shift.is_some() || stall || cold || strict || thread.status == ThreadStatus::Limited {
                    if busy && requested.is_some() {
                        return Err(RpcError::new(ErrorCode::Conflict, "Finish the current turn before changing roles."));
                    }
                    let reselect = |role: &str| super::intelligence::select(host, role, &p.text, override_reserve, None, Some(&thread));
                    // A boundary Auto inferred is never a reason to refuse the message: without a fit it keeps the
                    // session (or, when the reserve is guarded, checks it against the session's own role).
                    let inferred = requested.is_none() && (shift.is_some() || stall || cold);
                    let picked = match reselect(role) {
                        Err(_) if inferred && !strict && thread.status != ThreadStatus::Limited => None,
                        Err(_) if inferred && shift.is_some() => Some(reselect(previous)?),
                        other => Some(other?),
                    };
                    if let Some(mut d) = picked {
                        let changes = d.harness != thread.harness || Some(&d.model) != thread.model.as_ref()
                            || d.effort.is_some() && d.effort != thread.effort;
                        if busy && changes {
                            return Err(RpcError::new(ErrorCode::Conflict, "The running model would breach the reserve. Wait for it to finish."));
                        }
                        if changes {
                            p.handoff = Some(crate::protocol::HandoffTarget {
                                harness: d.harness, model: Some(d.model.clone()), effort: d.effort.clone(),
                            });
                        }
                        if stall && changes { d.reason = format!("Escalated after two failed or undone turns · {}", d.reason); }
                        else if cold && changes { d.reason = format!("Cold cache pivot · {}", d.reason); }
                        else if shift.is_some() { d.reason = format!("Task boundary · {}", d.reason); }
                        next = Some(d);
                    }
                }
                // Staying on the same warm Auto model: scale thinking effort per turn without breaking prompt cache.
                let is_retry = matches!(p.origin, Some(crate::protocol::EntryOrigin::Retry { .. }));
                if !busy && p.handoff.is_none()
                    && let Some((effort, why)) = super::intelligence::scale_turn_effort(host, &thread, &p.text, is_retry)
                {
                    if thread.effort.as_deref() != Some(effort.as_str()) {
                        apply_same_harness_options(host, &p.thread_id, None, Some(effort.clone()));
                    }
                    let mut m = host.db.thread_meta(&p.thread_id);
                    m["autoEffortReason"] = json!(format!("{effort} · {why}"));
                    host.db.set_thread_meta(&p.thread_id, &m);
                }
            }
            // A slash command is never steered into a running turn: it queues behind it for every harness.
            let steer = p.steer && !p.text.trim_start().starts_with('/');
            let origin = p.origin.filter(crate::protocol::EntryOrigin::from_client);
            if let Some(target) = p.handoff {
                if target.harness != thread.harness {
                    if let Some(reason) = capabilities::handoff(thread.harness, target.harness, Initiator::User).refusal() {
                        return Err(RpcError::new(ErrorCode::Unsupported, reason));
                    }
                    let message = QueuedMessage {
                        id: uuid::Uuid::now_v7().to_string(),
                        text: p.text,
                        attachments: p.attachments,
                        created_at: now_ms(),
                        origin: origin.clone(),
                    };
                    if busy && !steer {
                        // Queued handoff: let the running turn finish before stopping the old harness and moving over.
                        let host = host.clone();
                        let thread_id = p.thread_id.clone();
                        tokio::spawn(async move {
                            let status = || host.db.thread(&thread_id).map(|thread| thread.status);
                            if !turn_ends(HANDOFF_PATIENCE, HANDOFF_POLL, status).await {
                                return;
                            }
                            if host.db.thread(&thread_id).is_none() {
                                return;
                            }
                            match handoff(&host, &thread_id, target.harness, target.model, target.effort).await {
                                Ok(()) => {
                                    host.session(&thread_id).send(Command::Send(message, false));
                                }
                                Err(why) => {
                                    tracing::warn!(thread = %thread_id, "deferred handoff failed: {}", why.message);
                                }
                            }
                        });
                        return Ok(json!({"queued": true, "outcome": "queued"}));
                    }
                    // The live brief can take a while: let other sessions route meanwhile. The role changes only once
                    // the handoff has happened, so the brief is still checked against the outgoing model.
                    drop(routing.take());
                    handoff(host, &p.thread_id, target.harness, target.model, target.effort).await?;
                    if let Some(d) = &next { super::intelligence::assign(host, &p.thread_id, d); }
                    host.session(&p.thread_id).send(Command::Send(message, false));
                    return Ok(json!({"queued": false, "outcome": if busy { "restarted" } else { "sent" }}));
                }
                apply_same_harness_options(host, &p.thread_id, target.model, target.effort);
            }
            let outcome = if busy && steer {
                match super::session::decide_steer(thread.harness.adapter(), !p.attachments.is_empty()) {
                    super::session::SteerPlan::Active => "steered",
                    super::session::SteerPlan::FollowUp => "steered",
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
            if let Some(d) = &next { super::intelligence::assign(host, &p.thread_id, d); }
            let message = QueuedMessage { id: uuid::Uuid::now_v7().to_string(), text: p.text, attachments: p.attachments, created_at: now_ms(), origin };
            host.session(&p.thread_id).send(Command::Send(message, steer));
            Ok(json!({"queued": queued, "outcome": outcome}))
        }
        "queue.remove" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { thread_id: String, id: String }
            let P { thread_id, id } = parse(params)?;
            match host.running_session(&thread_id) {
                Some(session) => { session.send(Command::RemoveQueued(id)); }
                None => host.db.set_queued(&id, "cancelled", None),
            }
            ok()
        }
        "approval.respond" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { thread_id: String, request_id: String, option_id: Option<String> }
            let P { thread_id, request_id, option_id } = parse(params)?;
            let session = host.running_session(&thread_id).ok_or_else(|| RpcError::new(ErrorCode::Conflict, "That session is no longer running."))?;
            session.send(Command::Approve { request_id, option_id });
            ok()
        }
        "question.respond" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { thread_id: String, request_id: String, answers: Option<Map<String, Value>> }
            let P { thread_id, request_id, answers } = parse(params)?;
            let session = host.running_session(&thread_id).ok_or_else(|| RpcError::new(ErrorCode::Conflict, "That session is no longer running."))?;
            session.send(Command::Answer { request_id, answers });
            ok()
        }
        "projects.add" => {
            #[derive(Deserialize)]
            struct P { path: String }
            let P { path } = parse(params)?;
            // A folder outside home becomes a trusted project, so it takes the scope that means "this device runs
            // things on this machine", not the plain write scope.
            let anywhere = client.identity.allows("orchestrate");
            let path = host.workspace(&path, anywhere).map_err(|(code, why)| RpcError::new(code, why))?;
            let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
            let id = host.db.add_project(&path.to_string_lossy(), &name, true).map_err(RpcError::from)?;
            host.publish(Event::Projects { seq: host.next_seq(), projects: projects(host) });
            super::workers::sync_skills(host.clone(), None);
            let project = projects(host).into_iter().find(|p| p.id == id).ok_or_else(|| not_found("project"))?;
            Ok(serde_json::to_value(project)?)
        }
        "projects.remove" => {
            let id = id_param(params)?;
            host.db.remove_project(&id);
            host.publish(Event::Projects { seq: host.next_seq(), projects: projects(host) });
            super::workers::sync_skills(host.clone(), None);
            ok()
        }
        "projects.update" => {
            #[derive(Deserialize)]
            struct P { id: String, name: Option<String>, trusted: Option<bool> }
            let P { id, name, trusted } = parse(params)?;
            host.db.set_project(&id, name.as_deref(), trusted);
            host.publish(Event::Projects { seq: host.next_seq(), projects: projects(host) });
            ok()
        }
        "settings.get" => Ok(host.settings_value()),
        "intelligence.backlog" => super::intelligence::backlog::update(host, params).await,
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
                .await
                .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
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
            .await
            .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?;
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
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { endpoint: String, p256dh: String, auth: String, vapid_private: String, vapid_public: String }
            let device = paired_device(client)?;
            let P { endpoint, p256dh, auth, vapid_private, vapid_public } = parse(params)?;
            let subscription = super::push::parse_subscription(&endpoint, &p256dh, &auth, &vapid_private, &vapid_public)
                .map_err(|why| RpcError::new(ErrorCode::BadRequest, why))?;
            host.db.save_push_subscription(&device, &subscription);
            ok()
        }
        "push.unsubscribe" => {
            #[derive(Deserialize)]
            struct P { endpoint: String }
            let device = paired_device(client)?;
            let P { endpoint } = parse(params)?;
            host.db.remove_push_subscription_of(&device, &endpoint);
            ok()
        }
        "host.visibility" => {
            #[derive(Deserialize)]
            struct P { visible: bool }
            let P { visible } = parse(params)?;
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
            #[derive(Deserialize)]
            struct P { address: String, code: String }
            let P { address, code } = parse(params)?;
            let summary = super::peers::link_peer(host, &address, &code).await?;
            Ok(serde_json::to_value(summary)?)
        }
        "peers.unlink" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { host_id: String }
            let P { host_id } = parse(params)?;
            super::peers::unlink_peer(host, &host_id).await?;
            ok()
        }
        "peers.sync" => {
            super::peers::push_to_peers(host.clone(), None).await;
            Ok(serde_json::to_value(super::peers::list_peers(host))?)
        }
        "peers.invite" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { host_id: String }
            let P { host_id } = parse(params)?;
            let invite = super::peers::invite_peer(host, &host_id, 0).await?;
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

/// The paired device behind this socket. The desktop's own window has none: it shows notices natively.
fn paired_device(client: &Client) -> Result<String, RpcError> {
    client
        .identity
        .device
        .clone()
        .ok_or_else(|| RpcError::new(ErrorCode::Unsupported, "Only a paired device subscribes to push notices."))
}

fn id_param(params: Value) -> Result<String, RpcError> {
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

/// A new thread, and its first message when one came with it.
pub async fn create_thread(host: &Arc<Host>, p: CreateThread) -> Result<crate::protocol::ThreadSummary, RpcError> {
    // Host-internal callers (a schedule, a reviewer, one of m4code's own tools) named a folder the host already uses.
    create_thread_in(host, p, true).await
}

/// A new thread in a folder the guard accepts. `anywhere` is the `orchestrate` scope: without it the folder must be
/// one the host already works in, because a new thread in a folder makes that folder a trusted project.
pub async fn create_thread_in(host: &Arc<Host>, p: CreateThread, anywhere: bool) -> Result<crate::protocol::ThreadSummary, RpcError> {
    create_routed(host, p, anywhere, None).await
}

pub(super) async fn create_routed(host: &Arc<Host>, p: CreateThread, anywhere: bool, decision: Option<super::intelligence::Decision>) -> Result<crate::protocol::ThreadSummary, RpcError> {
    let path = host.workspace(&p.cwd, anywhere).map_err(|(code, why)| RpcError::new(code, why))?;
    let settings = host.settings();
    let harness = p.harness.unwrap_or(settings.harness);
    let mut cwd = path.to_string_lossy().into_owned();
    let in_project = |folder: &std::path::Path| {
        host.db
            .projects()
            .into_iter()
            .find(|project| host.resolve_path(std::path::Path::new(&project.path)).is_some_and(|root| crate::platform::is_same_or_under(folder, &root)))
            .map(|project| project.id)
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
        Some(id) => Some(id),
        None if p.parent_id.is_none() => {
            let name = path.file_name().map_or_else(|| cwd.clone(), |n| n.to_string_lossy().into_owned());
            let id = host.db.add_project(&cwd, &name, true).ok();
            host.publish(Event::Projects { seq: host.next_seq(), projects: projects(host) });
            id
        }
        None => None,
    };
    let mut thread = new_thread(&cwd, project_id, harness);
    if in_linked_worktree {
        thread.worktree = Some(cwd.clone());
    }
    if let Some(name) = p.worktree_name.as_deref().map(str::trim).filter(|name| !name.is_empty() && !name.eq_ignore_ascii_case("main")) {
        let (main, name, base) = (path.clone(), name.to_string(), super::worktrees::base_of(p.worktree_base.unwrap_or_default()));
        let folder = tokio::task::spawn_blocking(move || super::worktrees::start_in(&main, &name, base))
            .await
            .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
            .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
        cwd = folder.to_string_lossy().into_owned();
        thread.cwd = cwd.clone();
        thread.worktree = Some(cwd.clone());
    } else if p.worktree {
        let created = super::workers::create_worktree(&path, &thread.id).await.map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
        cwd = created.to_string_lossy().into_owned();
        thread.cwd = cwd.clone();
        thread.worktree = Some(cwd.clone());
    }
    thread.model = p.model.or_else(|| (settings.harness == harness).then(|| settings.new_session.model.clone()).flatten());
    thread.effort = if decision.is_some() { p.effort } else { p.effort.or_else(|| settings.new_session.effort.map(|e| e.name().to_string())) };
    thread.permission = p.permission.or(settings.new_session.permission_mode);
    thread.parent_id = p.parent_id;
    thread.side = p.side;
    if decision.is_some() { thread.status = ThreadStatus::Starting; }
    host.db.insert_thread(&thread).map_err(RpcError::from)?;
    // The composer shows the choice and its reason (`intelligence.session`), so the conversation itself stays clean.
    if let Some(d) = decision {
        super::intelligence::assign(host, &thread.id, &d);
    }
    host.publish(Event::Thread { seq: host.next_seq(), thread: thread.clone() });
    let session = host.session(&thread.id);
    if let Some(prompt) = p.prompt.filter(|t| !t.trim().is_empty()) {
        let message = QueuedMessage { id: uuid::Uuid::now_v7().to_string(), text: prompt, attachments: p.attachments, created_at: now_ms(), origin: p.origin };
        session.send(Command::Send(message, false));
    }
    Ok(thread)
}

fn apply_same_harness_options(host: &Arc<Host>, id: &str, model: Option<String>, effort: Option<String>) {
    if model.is_none() && effort.is_none() {
        return;
    }
    host.db.set_options(id, model.as_deref(), effort.as_deref(), None);
    host.publish_row(id);
    if let Some(session) = host.running_session(id) {
        if let Some(model) = model {
            session.send(Command::SetOption { category: "model".into(), value: model });
        }
        if let Some(effort) = effort {
            session.send(Command::SetOption { category: "thought_level".into(), value: effort });
        }
    }
}

/// Whether the session stopped answering within `patience`, looking every `poll`: a deferred handoff waits here
/// instead of stopping the agent mid-turn. A session that is gone counts as finished.
pub(super) async fn turn_ends(patience: Duration, poll: Duration, status: impl Fn() -> Option<ThreadStatus>) -> bool {
    let deadline = Instant::now() + patience;
    loop {
        if !matches!(status(), Some(ThreadStatus::Working | ThreadStatus::Starting | ThreadStatus::NeedsYou)) {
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
    let thread = host.db.thread(id).ok_or_else(|| not_found("thread"))?;
    if thread.harness == harness {
        apply_same_harness_options(host, id, model, effort);
        return Ok(());
    }
    if let Some(reason) = capabilities::handoff(thread.harness, harness, Initiator::User).refusal() {
        return Err(RpcError::new(ErrorCode::Unsupported, reason));
    }
    let brief = super::fresh::live_brief(host, id).await;
    if thread.status == ThreadStatus::Idle && !host.db.thread_meta(id)["autoRole"].is_null()
        && let Some(actor) = host.running_session(id)
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        actor.send(Command::StopIfIdle(tx));
        if !matches!(tokio::time::timeout(Duration::from_secs(5), rx).await, Ok(Ok(true))) {
            return Err(RpcError::new(ErrorCode::Conflict, "The session changed during handoff. Finish the current work first."));
        }
    }
    // The old actor must be gone before the row changes: while it lives it keeps saving its own status and turns, and
    // `host.session` would hand back its handle instead of a new one. An actor that will not stop is an error, not a
    // handoff that silently did nothing.
    if !host.stop_session(id, std::time::Duration::from_secs(5)).await {
        return Err(RpcError::new(ErrorCode::Conflict, "The running session did not stop. Try again in a moment."));
    }
    let from = thread.harness.name().to_string();
    host.db.set_harness(id, harness, model.as_deref(), effort.as_deref());
    host.db.set_session_id(id, None);
    let mut entries = host.db.entries(id);
    let mut meta = host.db.thread_meta(id);
    meta["seedHistory"] = json!(!entries.is_empty());
    meta["seedFrom"] = json!(from);
    meta["handoffBrief"] = json!(brief);
    host.db.set_thread_meta(id, &meta);
    entries.push(crate::harness::thread::Entry::notice(format!("Handed off from {from} to {}.", harness.name()), false));
    let len = entries.len();
    host.db.save_entries(id, &[(len - 1, &entries[len - 1])], len);
    host.publish_thread(Event::Entry { thread_id: id.to_string(), index: (len - 1) as u32, entry: entries[len - 1].clone(), origin: None }, id);
    host.publish_row(id);
    host.session(id);
    Ok(())
}

/// Delete a thread, every thread under it, and their rows. The sessions go first: an actor's final save would
/// otherwise put back a row that was just deleted.
async fn delete_thread(host: &Arc<Host>, id: &str) -> Result<(), RpcError> {
    if host.db.thread(id).is_none() {
        return Err(not_found("thread"));
    }
    let tree = children_of(host, id);
    if !host.stop_sessions(&tree, std::time::Duration::from_secs(5)).await {
        return Err(RpcError::new(ErrorCode::Conflict, "That thread's session is still stopping. Try again in a moment."));
    }
    // Deepest first, so a client never sees a child outlive the thread it hangs from.
    let mut notify_unlinked = HashSet::new();
    for thread in tree.iter().rev() {
        host.set_cache_deadline(thread, None);
        for linked in host.db.linked_sessions(thread) {
            if !tree.contains(&linked) {
                notify_unlinked.insert(linked);
            }
        }
        host.forget_session(thread);
        host.db.delete_thread(thread);
        host.publish(Event::ThreadRemoved { seq: host.next_seq(), id: thread.clone() });
    }
    for linked in notify_unlinked {
        host.publish_attached_state(&linked);
    }
    Ok(())
}

/// Archive or unarchive a thread, publishing the updated row and cleaning up a merged worktree when archiving.
pub(super) fn set_archived(host: &Arc<Host>, id: &str, archived: bool) -> Result<(), RpcError> {
    if host.db.thread(id).is_none() {
        return Err(not_found("thread"));
    }
    if archived {
        host.db.set_stamp(id, Stamp::Archived, Some(now_ms()));
        host.db.set_stamp(id, Stamp::Snoozed, None);
    } else {
        host.db.set_stamp(id, Stamp::Archived, None);
    }
    publish_archive(host, id, archived);
    Ok(())
}

pub(super) fn publish_archive(host: &Arc<Host>, id: &str, archived: bool) {
    host.publish_row(id);
    super::peers::schedule_push(host.clone());
    if archived {
        let (host, id) = (host.clone(), id.to_string());
        tokio::spawn(async move { super::worktrees::remove_if_merged(&host, &id).await });
    }
}

/// `id` and every thread below it, the thread itself first.
fn children_of(host: &Host, id: &str) -> Vec<String> {
    let all = host.db.threads();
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
    use crate::protocol::ThreadSummary;

    fn host() -> (Arc<Host>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        (host, dir)
    }

    fn client(scopes: &[&str]) -> Client {
        Client { connection: String::new(), identity: Identity { device: None, scopes: scopes.iter().map(|s| s.to_string()).collect() }, subscriptions: Default::default() }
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
        for method in ["git.pull", "git.commit", "skills.toggle"] {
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
        let (host, _data) = host();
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
    async fn a_command_id_another_call_holds_is_busy_rather_than_run_twice() {
        let (host, _data) = host();
        thread(&host, "t", None);
        assert!(host.db.claim_command("c1", Some("t")));
        let mut client = client(&["read", "write"]);
        let error = dispatch(&host, &mut client, "threads.rename", json!({"id": "t", "title": "x", "commandId": "c1"})).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        assert_ne!(host.db.thread("t").unwrap().title, "x");
        // A claim that dies with its call leaves the id usable again.
        host.db.release_command("c1");
        dispatch(&host, &mut client, "threads.rename", json!({"id": "t", "title": "y", "commandId": "c1"})).await.unwrap();
        assert_eq!(host.db.thread("t").unwrap().title, "y");
    }

    #[tokio::test]
    async fn opening_and_leaving_a_thread_tracks_who_is_viewing_it() {
        let (host, _data) = host();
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
    async fn deleting_a_thread_takes_its_children_and_grandchildren() {
        let (host, _data) = host();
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
        let (host, _data) = host();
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
        let (host, _data) = host();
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
