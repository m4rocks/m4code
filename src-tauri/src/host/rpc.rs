//! JSON-RPC method dispatch (`CONTRACT.md` is the list). Every call is authorized here against the caller's scopes
//! before it reaches an area; mutating calls carrying a `commandId` are deduplicated through the receipt table.

use std::collections::HashSet;
use std::sync::Arc;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

use crate::harness::permission::Permission;
use crate::protocol::{CreateThread, ErrorCode, Event, LimitPolicy, Project, QueuedMessage, RpcError, SendMessage, ThreadDetail, ThreadStatus, Welcome};
use crate::store::db::now_ms;

use super::auth::Identity;
use super::session::Command;
use super::{Host, new_thread};

/// One socket's view: who it is and which threads it watches.
pub struct Client {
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

/// The scope a method needs. Reads need `read`; everything else `write`, except terminals and pairing.
fn scope(method: &str) -> &'static str {
    let verb = method.split('.').nth(1).unwrap_or("");
    match method {
        m if m.starts_with("terminal.") => "terminal",
        "devices.pair" | "devices.revoke" | "settings.set" | "projects.update" => "orchestrate",
        _ if matches!(verb, "hello" | "get" | "unsubscribe" | "list" | "status" | "diff" | "checkpointDiff" | "read" | "search" | "browse" | "windows" | "spend" | "branches" | "preview") => "read",
        _ => "write",
    }
}

pub async fn dispatch(host: &Arc<Host>, client: &mut Client, method: &str, params: Value) -> Result<Value, RpcError> {
    let needed = scope(method);
    if !client.identity.allows(needed) {
        return Err(RpcError::new(ErrorCode::Forbidden, format!("This device may not {method} (needs the {needed} scope).")));
    }
    let command_id = params.get("commandId").and_then(Value::as_str).map(String::from);
    if needed != "read"
        && let Some(id) = &command_id
        && let Some((_, result)) = host.db.receipt(id)
    {
        return Ok(result);
    }
    let result = call(host, client, method, params).await?;
    if needed != "read"
        && let Some(id) = command_id
    {
        let _ = host.db.commit_command(&id, None, method, &Value::Null, &result);
    }
    Ok(result)
}

async fn call(host: &Arc<Host>, client: &mut Client, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "host.hello" => {
            let welcome = Welcome {
                host: host.descriptor(),
                home: directories::BaseDirs::new().map(|d| d.home_dir().to_string_lossy().into_owned()).unwrap_or_default(),
                projects: projects(host),
                threads: host.db.threads(),
                harnesses: host.harnesses(),
                usage: super::usage::windows(host),
                settings: host.settings_value(),
                seq: host.seq(),
            };
            Ok(serde_json::to_value(welcome)?)
        }
        "threads.get" => {
            #[derive(Deserialize)]
            struct P { id: String }
            let P { id } = parse(params)?;
            let mut summary = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
            client.subscriptions.insert(id.clone());
            summary.last_visited_at = Some(now_ms());
            host.db.update_thread(&summary);
            let detail = ThreadDetail { entries: host.db.entries(&id), state: host.live_state(&id), summary };
            Ok(serde_json::to_value(detail)?)
        }
        "threads.unsubscribe" => {
            #[derive(Deserialize)]
            struct P { id: String }
            let P { id } = parse(params)?;
            client.subscriptions.remove(&id);
            ok()
        }
        "threads.create" => {
            let p: CreateThread = parse(params)?;
            let thread = create_thread(host, p).await?;
            Ok(serde_json::to_value(thread)?)
        }
        "threads.rename" => {
            #[derive(Deserialize)]
            struct P { id: String, title: String }
            let P { id, title } = parse(params)?;
            let mut thread = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
            thread.title = title.trim().to_string();
            host.save_thread(thread);
            ok()
        }
        "threads.delete" => {
            #[derive(Deserialize)]
            struct P { id: String }
            let P { id } = parse(params)?;
            if let Some(session) = host.running_session(&id) {
                session.send(Command::Stop);
            }
            for child in host.db.threads().into_iter().filter(|t| t.parent_id.as_deref() == Some(&id)) {
                if let Some(session) = host.running_session(&child.id) {
                    session.send(Command::Stop);
                }
                host.db.delete_thread(&child.id);
                host.publish(Event::ThreadRemoved { seq: host.next_seq(), id: child.id });
            }
            host.db.delete_thread(&id);
            host.publish(Event::ThreadRemoved { seq: host.next_seq(), id });
            ok()
        }
        "threads.setOption" => {
            #[derive(Deserialize)]
            struct P { id: String, category: String, value: String }
            let P { id, category, value } = parse(params)?;
            let mut thread = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
            match category.as_str() {
                "model" => thread.model = Some(value.clone()),
                "thought_level" => thread.effort = Some(value.clone()),
                _ => {}
            }
            host.save_thread(thread);
            if let Some(session) = host.running_session(&id) {
                session.send(Command::SetOption { category, value });
            }
            ok()
        }
        "threads.setPermission" => {
            #[derive(Deserialize)]
            struct P { id: String, permission: Permission }
            let P { id, permission } = parse(params)?;
            let mut thread = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
            thread.permission = Some(permission);
            host.save_thread(thread);
            if let Some(session) = host.running_session(&id) {
                session.send(Command::SetPermission(permission));
            }
            ok()
        }
        "threads.setHarness" => {
            #[derive(Deserialize)]
            struct P { id: String, harness: crate::harness::Harness, model: Option<String> }
            let P { id, harness, model } = parse(params)?;
            handoff(host, &id, harness, model).await?;
            ok()
        }
        "threads.setLimitPolicy" => {
            #[derive(Deserialize)]
            struct P { id: String, policy: LimitPolicy }
            let P { id, policy } = parse(params)?;
            let mut thread = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
            thread.limit_policy = policy;
            host.save_thread(thread);
            ok()
        }
        "threads.triage" => {
            #[derive(Deserialize)]
            struct P { id: String, action: String, until: Option<i64> }
            let P { id, action, until } = parse(params)?;
            let mut thread = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
            let now = now_ms();
            match action.as_str() {
                "settle" => thread.settled_at = Some(now),
                "unsettle" => thread.settled_at = None,
                "pin" => thread.pinned_at = Some(now),
                "unpin" => thread.pinned_at = None,
                "archive" => thread.archived_at = Some(now),
                "unarchive" => thread.archived_at = None,
                "snooze" => thread.snoozed_until = Some(until.ok_or_else(|| RpcError::new(ErrorCode::BadRequest, "Snooze needs `until`."))?),
                "unsnooze" => thread.snoozed_until = None,
                "read" => thread.last_visited_at = Some(now),
                "unread" => thread.last_visited_at = Some(0),
                other => return Err(RpcError::new(ErrorCode::BadRequest, format!("Unknown triage action {other}."))),
            }
            host.save_thread(thread);
            ok()
        }
        "threads.interrupt" => {
            let id = id_param(params)?;
            if let Some(session) = host.running_session(&id) {
                session.send(Command::Interrupt);
            }
            ok()
        }
        "threads.stop" => {
            let id = id_param(params)?;
            if let Some(session) = host.running_session(&id) {
                session.send(Command::Stop);
            }
            ok()
        }
        "threads.compact" => {
            let id = id_param(params)?;
            host.session(&id).send(Command::Compact);
            ok()
        }
        "threads.rewind" => {
            #[derive(Deserialize)]
            struct P { id: String, ordinal: u32, files: bool }
            let P { id, ordinal, files } = parse(params)?;
            let thread = host.db.thread(&id).ok_or_else(|| not_found("thread"))?;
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
            let entries = host.db.entries(&id);
            let mut thread = new_thread(&source.cwd, source.project_id.clone(), source.harness);
            thread.title = format!("{} (fork)", source.title);
            thread.model = source.model.clone();
            thread.effort = source.effort.clone();
            thread.permission = source.permission;
            host.db.insert_thread(&thread).map_err(RpcError::from)?;
            let kept: Vec<_> = entries.iter().take(entry_index + 1).enumerate().collect();
            host.db.save_entries(&thread.id, &kept, kept.len());
            host.db.set_thread_meta(&thread.id, &json!({"seedHistory": true}));
            host.publish(Event::Thread { seq: host.next_seq(), thread: thread.clone() });
            Ok(serde_json::to_value(thread)?)
        }
        "threads.review" => {
            let id = id_param(params)?;
            let reviewer = super::workers::start_reviewer(host, &id).await?;
            Ok(serde_json::to_value(reviewer)?)
        }
        "message.send" => {
            let p: SendMessage = parse(params)?;
            let thread = host.db.thread(&p.thread_id).ok_or_else(|| not_found("thread"))?;
            if p.text.trim().is_empty() && p.attachments.is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "Nothing to send."));
            }
            let queued = matches!(thread.status, ThreadStatus::Working | ThreadStatus::NeedsYou | ThreadStatus::Starting) && !p.steer;
            let message = QueuedMessage { id: uuid::Uuid::now_v7().to_string(), text: p.text, attachments: p.attachments, created_at: now_ms() };
            host.session(&p.thread_id).send(Command::Send(message, p.steer));
            Ok(json!({"queued": queued}))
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
        "queue.edit" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P { thread_id: String, id: String, text: String }
            let P { thread_id, id, text } = parse(params)?;
            match host.running_session(&thread_id) {
                Some(session) => { session.send(Command::EditQueued(id, text)); }
                None => host.db.set_queued(&id, "queued", Some(&text)),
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
            let path = std::path::absolute(&path).map_err(RpcError::from)?;
            if !path.is_dir() {
                return Err(RpcError::new(ErrorCode::NotFound, format!("{} is not a folder.", path.display())));
            }
            let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
            let id = host.db.add_project(&path.to_string_lossy(), &name, true).map_err(RpcError::from)?;
            host.publish(Event::Projects { seq: host.next_seq(), projects: projects(host) });
            let project = projects(host).into_iter().find(|p| p.id == id).ok_or_else(|| not_found("project"))?;
            Ok(serde_json::to_value(project)?)
        }
        "projects.remove" => {
            let id = id_param(params)?;
            host.db.remove_project(&id);
            host.publish(Event::Projects { seq: host.next_seq(), projects: projects(host) });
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
        "settings.set" => {
            #[derive(Deserialize)]
            struct P { path: String, value: Value }
            let P { path, value } = parse(params)?;
            host.set_setting(&path, value).map_err(|e| RpcError::new(ErrorCode::BadRequest, e))?;
            if path.starts_with("enabled_harnesses") || path.ends_with("_path") {
                host.refresh_harnesses();
            }
            ok()
        }
        "harness.doctor" => {
            host.refresh_harnesses();
            Ok(serde_json::to_value(host.harnesses())?)
        }
        "devices.list" => {
            let devices: Vec<crate::protocol::Device> = host.db.devices().into_iter().map(|(id, name, scopes, paired_at, last_seen_at)| crate::protocol::Device {
                current: client.identity.device.as_deref() == Some(&id),
                id, name, scopes, paired_at, last_seen_at,
            }).collect();
            Ok(serde_json::to_value(devices)?)
        }
        "devices.pair" => {
            let (code, expires_at) = host.auth.open_pairing();
            let url = format!("m4code://pair?host={}&code={code}", host.environment_id);
            Ok(serde_json::to_value(crate::protocol::Pairing { code, expires_at, url })?)
        }
        "devices.revoke" => {
            let id = id_param(params)?;
            host.db.revoke_device(&id);
            host.publish(Event::Settings { settings: host.settings_value() });
            ok()
        }
        m if m.starts_with("files.") || m.starts_with("fs.") => super::workers::files(host, m, params).await,
        m if m.starts_with("git.") => super::workers::git(host, m, params).await,
        m if m.starts_with("terminal.") => super::terminals::call(host, m, params).await,
        m if m.starts_with("usage.") => super::usage::call(host, m, params).await,
        m if m.starts_with("scheduled.") => super::workers::scheduled(host, m, params).await,
        m if m.starts_with("skills.") || m.starts_with("github.") => super::workers::extras(host, m, params).await,
        m if m.starts_with("importer.") => super::importer::call(host, m, params).await,
        other => Err(RpcError::new(ErrorCode::Unsupported, format!("Unknown method {other}."))),
    }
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
    let path = std::path::absolute(&p.cwd).map_err(RpcError::from)?;
    if !path.is_dir() {
        return Err(RpcError::new(ErrorCode::NotFound, format!("{} is not a folder.", path.display())));
    }
    let settings = host.settings();
    let harness = p.harness.unwrap_or(settings.harness);
    let mut cwd = path.to_string_lossy().into_owned();
    let project_id = host.db.projects().into_iter().find(|project| path.starts_with(&project.path)).map(|project| project.id);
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
    if p.worktree {
        let created = super::workers::create_worktree(&path, &thread.id).await.map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
        cwd = created.to_string_lossy().into_owned();
        thread.cwd = cwd.clone();
        thread.worktree = Some(cwd.clone());
    }
    thread.model = p.model.or_else(|| (settings.harness == harness).then(|| settings.new_session.model.clone()).flatten());
    thread.effort = p.effort.or_else(|| settings.new_session.effort.map(|e| e.name().to_string()));
    thread.permission = p.permission.or(settings.new_session.permission_mode);
    thread.parent_id = p.parent_id;
    thread.side = p.side;
    host.db.insert_thread(&thread).map_err(RpcError::from)?;
    host.publish(Event::Thread { seq: host.next_seq(), thread: thread.clone() });
    let session = host.session(&thread.id);
    if let Some(prompt) = p.prompt.filter(|t| !t.trim().is_empty()) {
        let message = QueuedMessage { id: uuid::Uuid::now_v7().to_string(), text: prompt, attachments: p.attachments, created_at: now_ms() };
        session.send(Command::Send(message, false));
    }
    Ok(thread)
}

/// Move a conversation to another harness: the old session ends, and the new one is seeded with the transcript.
pub async fn handoff(host: &Arc<Host>, id: &str, harness: crate::harness::Harness, model: Option<String>) -> Result<(), RpcError> {
    let mut thread = host.db.thread(id).ok_or_else(|| not_found("thread"))?;
    if thread.harness == harness {
        if let Some(model) = model {
            thread.model = Some(model.clone());
            host.save_thread(thread);
            if let Some(session) = host.running_session(id) {
                session.send(Command::SetOption { category: "model".into(), value: model });
            }
        }
        return Ok(());
    }
    if let Some(session) = host.running_session(id) {
        session.send(Command::Stop);
    }
    // Wait for the old actor to go so the new one does not share the row with it.
    for _ in 0..50 {
        if host.running_session(id).is_none() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let from = thread.harness.name().to_string();
    thread.harness = harness;
    thread.model = model;
    thread.effort = None;
    host.db.set_session_id(id, None);
    let mut meta = host.db.thread_meta(id);
    meta["seedHistory"] = json!(true);
    host.db.set_thread_meta(id, &meta);
    let mut entries = host.db.entries(id);
    entries.push(crate::harness::thread::Entry::notice(format!("Handed off from {from} to {}.", harness.name()), false));
    let len = entries.len();
    host.db.save_entries(id, &[(len - 1, &entries[len - 1])], len);
    host.publish_thread(Event::Entry { thread_id: id.to_string(), index: (len - 1) as u32, entry: entries[len - 1].clone() }, id);
    host.save_thread(thread);
    host.session(id);
    Ok(())
}
