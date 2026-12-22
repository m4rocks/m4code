//! Answers the requests the MCP helper (`m4code --mcp-title`, `src/mcp/`) files under `<data>/bridge/req`, and
//! peer-forwarded requests from linked desktops (`POST /peer-bridge`). Answering here, in the host, means a tool call
//! works with no window open and reaches across linked devices in the mesh.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::Host;
use super::peers::{self, DeviceTarget};
use super::rpc::{HANDOFF_PATIENCE, HANDOFF_POLL, turn_ends};
use super::session::{Asker, Command};
use crate::harness::Harness;
use crate::harness::acp::{ElicitationField, ElicitationKind, ElicitationOption};
use crate::harness::permission::Permission;
use crate::harness::thread::Entry;
use crate::protocol::{CreateThread, EntryOrigin, PendingRequest, QueuedMessage, ThreadStatus, ThreadSummary};
use crate::store::db::{StoredPeer, now_ms};

/// How often the request folder is read. The helper waits up to `bridge::PATIENCE` for the answer.
const TICK: Duration = Duration::from_millis(200);
/// Longest prompt a session may pass to another session or a newly started session.
const MAX_PROMPT: usize = 20_000;
/// Default timeout for fast peer-bridge HTTP calls (listing, searching, starting, closing).
const PEER_BRIDGE_TIMEOUT: Duration = Duration::from_secs(15);

/// Payload for `POST /peer-bridge` between linked hosts (orchestrate bearer auth).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerBridgeRequest {
    pub tool: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub origin: Option<EntryOrigin>,
    #[serde(default)]
    pub from_harness: Option<Harness>,
    #[serde(default)]
    pub from_host: Option<String>,
    #[serde(default)]
    pub deadline: Option<i64>,
}

/// Snapshot transferred when moving a session to another device.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionTransfer {
    title: String,
    project_name: Option<String>,
    harness: Harness,
    model: Option<String>,
    effort: Option<String>,
    permission: Option<Permission>,
    entries: Vec<Entry>,
}

pub fn start(host: Arc<Host>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let mut pending = tokio::task::spawn_blocking(crate::mcp::bridge::take_requests).await.unwrap_or_default();
            // A cancellation can be collected in the same scan as its question. Queue Ask before Defer.
            pending.sort_by_key(|r| r.tool == crate::mcp::bridge::DETACH_ASK);
            // Each request answers on its own task: a question or wait must not hold up the rest.
            for request in pending {
                let host = host.clone();
                if request.tool == crate::mcp::bridge::DETACH_ASK {
                    if let Some(id) = opt_str(&request.args, "id")
                        && let Some(session) = host.running_session(requester(&request.from))
                    {
                        session.send(Command::Defer(id.to_string()));
                    }
                    continue;
                }
                if request.tool == "ask_user" {
                    let wait = ask_user(&host, requester(&request.from), &request.args, request.deadline, request.id.clone());
                    tokio::spawn(async move {
                        let result = match wait {
                            Ok(answer) => answer.await,
                            Err(error) => Err(error),
                        };
                        respond(&request, result);
                    });
                } else {
                    tokio::spawn(async move { respond(&request, handle(&host, &request).await) });
                }
            }
        }
    });
}

fn respond(request: &crate::mcp::bridge::Request, result: Result<String, String>) {
    // Nobody is reading an answer past the deadline; the file would only linger.
    if request.deadline <= crate::store::now() {
        return;
    }
    match result {
        Ok(text) => crate::mcp::bridge::respond(&request.id, true, text),
        Err(text) => crate::mcp::bridge::respond(&request.id, false, text),
    }
}

async fn handle(host: &Arc<Host>, request: &crate::mcp::bridge::Request) -> Result<String, String> {
    let asking = requester(&request.from);
    let args = &request.args;
    match request.tool.as_str() {
        "list_devices" => Ok(list_devices(host)),
        "list_code_sessions" => list_sessions(host, asking, args).await,
        "search_sessions" => search_sessions(host, asking, args).await,
        "search_projects" => search_projects(host, args).await,
        "read_code_session" => read_session(host, args).await,
        "list_models" => list_models(host, asking, args).await,
        "set_model" => set_model(host, asking, args).await,
        "start_code_session" => start_session(host, asking, args).await,
        "send_session_message" => send_session_message(host, asking, args, request.deadline).await,
        "set_session_device" => set_session_device(host, asking, args).await,
        "close_session" => close_session(host, asking, args).await,
        "set_tab_title" => set_title(host, asking, args),
        "list_worktrees" => super::worktrees::describe(host, asking).await,
        "architecture_map" | "architecture_lookup" => super::workers::architecture::tool(host, asking, request.tool.as_str(), args).await,
        tool if crate::mcp::LSP_TOOLS.contains(&tool) => super::lsp::pool::tool(host, asking, tool, args).await,
        "run_check" => super::check::run_check(host, asking, args, request.deadline).await,
        tool if crate::mcp::ASYMMETRIC_TOOLS.contains(&tool) => super::intelligence::asymmetric::tool(host, asking, tool, args, request.deadline).await,
        "switch_worktree" => {
            let wanted = args["worktree"].as_str().map(str::trim).filter(|w| !w.is_empty())
                .ok_or("Name the worktree: `main`, one list_worktrees prints, or a new name.")?;
            let base = if args["base"].as_str() == Some("current") { crate::protocol::WorktreeBase::Current } else { crate::protocol::WorktreeBase::Main };
            super::worktrees::switch_after_turn(host, asking, wanted, base).await
        }
        tool if crate::mcp::SUBAGENT_TOOLS.contains(&tool) => super::subagents::handle(host, asking, tool, args, request.deadline).await,
        "ask_user_async" => ask_later(host, asking, args),
        other => Err(format!("m4code has no answer for {other}.")),
    }
}

/// Answer a bridge request forwarded from a linked peer host over `POST /peer-bridge`.
/// Never re-forwards to another peer so routing stays single-hop and loop-free.
pub async fn handle_peer(host: &Arc<Host>, req: PeerBridgeRequest) -> Result<String, String> {
    let args = &req.args;
    let deadline = req.deadline.unwrap_or_else(|| crate::store::now() + 240);
    match req.tool.as_str() {
        "list_code_sessions" => Ok(list_sessions_local(host, "", args, false)),
        "search_sessions" => Ok(search_sessions_local(host, "", args, false)),
        "search_projects" => Ok(search_projects_local(host, args)),
        "read_code_session" => read_session_local(host, args),
        "list_models" => Ok(model_lines(host, "")),
        "start_code_session" => start_session_local(host, "", req.origin, req.from_harness, args).await,
        "send_session_message" => send_session_message_local(host, "", req.origin, req.from_harness, args, deadline).await,
        "set_model" => set_model_local(host, "", args).await,
        "close_session" => close_session_local(host, "", args),
        "export_session" => export_session_local(host, args),
        "receive_session" => receive_moved_session(host, args, req.from_host.as_deref()).await,
        other => Err(format!("m4code peer bridge does not handle {other}.")),
    }
}

/// The session a request came from: `code:<thread id>`.
fn requester(from: &str) -> &str {
    from.split_once(':').map_or(from, |(_, id)| id)
}

fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn sender_origin(host: &Host, asking: &str) -> Option<EntryOrigin> {
    host.db.thread(asking).map(|from| EntryOrigin::Session { id: from.id, title: from.title })
}

fn sender_harness(host: &Host, asking: &str) -> Option<Harness> {
    host.db.thread(asking).map(|from| from.harness)
}

/// Resolve where a session `id` lives: explicit `device` wins, then local DB, then synced peer lists.
fn resolve_session_target(host: &Host, id: &str, device: Option<&str>) -> Result<DeviceTarget, String> {
    let named = peers::resolve_device(host, device)?;
    // Two computers can share a name, which then means this one: the id says which has the session.
    if matches!(named, DeviceTarget::Local)
        && host.db.thread(id).is_none()
        && let Some(peer) = peers::peer_for_thread(host, id)
    {
        return Ok(DeviceTarget::Peer(peer));
    }
    Ok(named)
}

async fn forward_to_peer(
    host: &Host,
    peer: &StoredPeer,
    tool: &str,
    args: Value,
    asking: &str,
    deadline: Option<i64>,
    timeout: Duration,
) -> Result<String, String> {
    let payload = PeerBridgeRequest {
        tool: tool.to_string(),
        args,
        origin: sender_origin(host, asking),
        from_harness: sender_harness(host, asking),
        from_host: Some(host.host_name.clone()),
        deadline,
    };
    let body = serde_json::to_value(payload).map_err(|e| e.to_string())?;
    peers::call_peer_bridge(peer, body, timeout).await
}

// ---- devices ----------------------------------------------------------------------------------------------------

fn list_devices(host: &Host) -> String {
    let projects = host.db.projects().len();
    let active = host.db.threads().into_iter().filter(|t| t.parent_id.is_none() && t.closed_at.is_none()).count();
    let mut lines = vec![format!(
        "- {} · id {} · this device · {} projects · {} active sessions",
        host.host_name, host.environment_id, projects, active
    )];
    for peer in peers::list_peers(host) {
        let link = if peer.linked { "linked" } else { "discovered (link in Settings → Devices to interact)" };
        let reach = if peer.reachable { "reachable" } else { "offline" };
        let count = peer.threads.len();
        lines.push(format!(
            "- {} · id {} · {link} · {reach} · {count} sessions",
            peer.host_name, peer.host_id
        ));
    }
    lines.join("\n")
}

// ---- other sessions ---------------------------------------------------------------------------------------------

fn status_label(status: ThreadStatus) -> &'static str {
    match status {
        ThreadStatus::Stopped => "stopped",
        ThreadStatus::Starting => "starting",
        ThreadStatus::Idle => "idle",
        ThreadStatus::Working => "working",
        ThreadStatus::NeedsYou => "needs_you",
        ThreadStatus::Failed => "failed",
        ThreadStatus::Limited => "limited",
    }
}

fn model_tag(thread: &ThreadSummary) -> String {
    match thread.model.as_deref().filter(|m| !m.is_empty()) {
        Some(model) => format!("{}:{model}", thread.harness.key()),
        None => thread.harness.key().to_string(),
    }
}

fn format_session_line(
    thread: &ThreadSummary,
    folder_name: &str,
    asking: &str,
    device: Option<&str>,
    snippet: Option<&str>,
) -> String {
    let mut parts = vec![
        format!("id {}", thread.id),
        thread.title.clone(),
        folder_name.to_string(),
        model_tag(thread),
        status_label(thread.status).to_string(),
    ];
    if thread.closed_at.is_some() {
        parts.push("closed".into());
    }
    if thread.pinned_at.is_some() {
        parts.push("pinned".into());
    }
    if let Some(device) = device {
        parts.push(format!("device {device}"));
    }
    parts.push(stamps(thread.created_at, thread.last_activity));
    if !asking.is_empty() && thread.id == asking {
        parts.push("this session".into());
    }
    let line = format!("- {}", parts.join(" · "));
    match snippet {
        Some(text) if !text.is_empty() => format!("{line}\n  match: {text}"),
        _ => line,
    }
}

fn matches_filters(
    thread: &ThreadSummary,
    folder_name: &str,
    include_closed: bool,
    project_filter: Option<&str>,
    harness_filter: Option<&str>,
    status_filter: Option<&str>,
) -> bool {
    if !include_closed && thread.closed_at.is_some() {
        return false;
    }
    if let Some(pf) = project_filter {
        let pf = pf.to_lowercase();
        if !folder_name.to_lowercase().contains(&pf) && !thread.cwd.to_lowercase().contains(&pf) {
            return false;
        }
    }
    if let Some(hf) = harness_filter
        && !thread.harness.key().eq_ignore_ascii_case(hf)
        && !thread.harness.name().eq_ignore_ascii_case(hf)
    {
        return false;
    }
    if let Some(sf) = status_filter {
        let sf = sf.to_lowercase();
        let ok = match sf.as_str() {
            "active" | "open" => thread.closed_at.is_none(),
            "closed" => thread.closed_at.is_some(),
            "running" => matches!(thread.status, ThreadStatus::Working | ThreadStatus::Starting | ThreadStatus::NeedsYou | ThreadStatus::Idle),
            other => status_label(thread.status) == other,
        };
        if !ok {
            return false;
        }
    }
    true
}

async fn list_sessions(host: &Host, asking: &str, args: &Value) -> Result<String, String> {
    let device = opt_str(args, "device");
    match peers::resolve_device(host, device)? {
        DeviceTarget::Local => Ok(list_sessions_local(host, asking, args, device.is_none())),
        DeviceTarget::Peer(peer) => forward_to_peer(host, &peer, "list_code_sessions", args.clone(), asking, None, PEER_BRIDGE_TIMEOUT).await,
    }
}

fn list_sessions_local(host: &Host, asking: &str, args: &Value, include_peers: bool) -> String {
    let include_closed = args.get("include_closed").and_then(Value::as_bool).unwrap_or(false);
    let project_filter = opt_str(args, "project");
    let harness_filter = opt_str(args, "harness");
    let status_filter = opt_str(args, "status");
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 100) as usize;
    let projects = host.db.projects();

    let mut rows: Vec<(i64, String)> = host
        .db
        .threads()
        .into_iter()
        .filter(|t| t.parent_id.is_none())
        .filter_map(|thread| {
            let name = folder(&thread, &projects);
            if !matches_filters(&thread, &name, include_closed, project_filter, harness_filter, status_filter) {
                return None;
            }
            Some((thread.last_activity, format_session_line(&thread, &name, asking, None, None)))
        })
        .collect();

    if include_peers {
        for peer in peers::list_peers(host) {
            for thread in peer.threads {
                if thread.parent_id.is_some() {
                    continue;
                }
                let name = path_label(&thread.cwd);
                if !matches_filters(&thread, &name, include_closed, project_filter, harness_filter, status_filter) {
                    continue;
                }
                rows.push((
                    thread.last_activity,
                    format_session_line(&thread, &name, "", Some(&peer.host_name), None),
                ));
            }
        }
    }

    rows.sort_by_key(|(activity, _)| std::cmp::Reverse(*activity));
    let lines: Vec<String> = rows.into_iter().take(limit).map(|(_, line)| line).collect();
    if lines.is_empty() { "No coding sessions.".into() } else { lines.join("\n") }
}

async fn search_sessions(host: &Host, asking: &str, args: &Value) -> Result<String, String> {
    let device = opt_str(args, "device");
    match peers::resolve_device(host, device)? {
        DeviceTarget::Local => Ok(search_sessions_local(host, asking, args, device.is_none())),
        DeviceTarget::Peer(peer) => forward_to_peer(host, &peer, "search_sessions", args.clone(), asking, None, PEER_BRIDGE_TIMEOUT).await,
    }
}

fn search_sessions_local(host: &Host, asking: &str, args: &Value, include_peers: bool) -> String {
    let words = words(args);
    let include_closed = args.get("include_closed").and_then(Value::as_bool).unwrap_or(true);
    let project_filter = opt_str(args, "project");
    let harness_filter = opt_str(args, "harness");
    let status_filter = opt_str(args, "status");
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 50) as usize;
    let projects = host.db.projects();
    let snippets = host.db.search_thread_snippets(&words);

    // Sort key: (metadata match first, then newest activity).
    let mut found: Vec<(bool, i64, String)> = host
        .db
        .threads()
        .into_iter()
        .filter(|thread| thread.parent_id.is_none())
        .filter_map(|thread| {
            let name = folder(&thread, &projects);
            if !matches_filters(&thread, &name, include_closed, project_filter, harness_filter, status_filter) {
                return None;
            }
            let meta_haystack = format!(
                "{} {name} {} {} {} {}",
                thread.title,
                thread.cwd,
                thread.worktree.as_deref().unwrap_or(""),
                thread.harness.key(),
                thread.model.as_deref().unwrap_or("")
            )
            .to_lowercase();
            let meta_hit = words.iter().all(|word| meta_haystack.contains(word));
            let snippet = snippets.get(&thread.id).map(String::as_str);
            if !words.is_empty() && !meta_hit && snippet.is_none() {
                return None;
            }
            let line = format_session_line(&thread, &name, asking, None, snippet);
            Some((meta_hit, thread.last_activity, line))
        })
        .collect();

    if include_peers {
        for peer in peers::list_peers(host) {
            for thread in peer.threads {
                if thread.parent_id.is_some() {
                    continue;
                }
                let name = path_label(&thread.cwd);
                if !matches_filters(&thread, &name, include_closed, project_filter, harness_filter, status_filter) {
                    continue;
                }
                let meta_haystack = format!(
                    "{} {name} {} {} {} {} {}",
                    thread.title,
                    thread.cwd,
                    thread.worktree.as_deref().unwrap_or(""),
                    thread.harness.key(),
                    thread.model.as_deref().unwrap_or(""),
                    peer.host_name
                )
                .to_lowercase();
                if !words.iter().all(|word| meta_haystack.contains(word)) {
                    continue;
                }
                let line = format_session_line(&thread, &name, "", Some(&peer.host_name), None);
                found.push((true, thread.last_activity, line));
            }
        }
    }

    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    let lines: Vec<String> = found.into_iter().take(limit).map(|(_, _, line)| line).collect();
    if lines.is_empty() { "Nothing matches.".into() } else { lines.join("\n") }
}

async fn search_projects(host: &Host, args: &Value) -> Result<String, String> {
    match peers::resolve_device(host, opt_str(args, "device"))? {
        DeviceTarget::Local => Ok(search_projects_local(host, args)),
        DeviceTarget::Peer(peer) => forward_to_peer(host, &peer, "search_projects", args.clone(), "", None, PEER_BRIDGE_TIMEOUT).await,
    }
}

fn search_projects_local(host: &Host, args: &Value) -> String {
    let words = words(args);
    let lines: Vec<String> = host.db.projects().into_iter().filter(|project| {
        let haystack = format!("{} {}", project.name, project.path).to_lowercase();
        words.iter().all(|word| haystack.contains(word))
    }).take(30).map(|project| {
        let branch = crate::platform::git_branch(std::path::Path::new(&project.path)).map_or(String::new(), |branch| format!(" · branch {branch}"));
        format!("- {} · {}{branch}", project.name, project.path)
    }).collect();
    if lines.is_empty() { "No project matches.".into() } else { lines.join("\n") }
}

async fn read_session(host: &Host, args: &Value) -> Result<String, String> {
    let id = opt_str(args, "id").ok_or("Give the id of a session, from list_code_sessions or search_sessions.")?;
    match resolve_session_target(host, id, opt_str(args, "device"))? {
        DeviceTarget::Local => read_session_local(host, args),
        DeviceTarget::Peer(peer) => forward_to_peer(host, &peer, "read_code_session", args.clone(), "", None, PEER_BRIDGE_TIMEOUT).await,
    }
}

fn read_session_local(host: &Host, args: &Value) -> Result<String, String> {
    let id = opt_str(args, "id").ok_or("Give the id of a session, from list_code_sessions or search_sessions.")?;
    let thread = host.db.thread(id).ok_or("No session has that id. Find one with list_code_sessions or search_sessions.")?;
    let count = args.get("lines").and_then(Value::as_u64).unwrap_or(120).clamp(1, 400) as usize;
    let lines = transcript(&host.db.entries(id));
    let projects = host.db.projects();
    let linked = host.db.linked_sessions(id);
    let mut meta = vec![
        format!("folder {}", folder(&thread, &projects)),
        model_tag(&thread),
        status_label(thread.status).to_string(),
    ];
    if let Some(wt) = &thread.worktree {
        meta.push(format!("worktree {}", path_label(wt)));
    }
    if thread.closed_at.is_some() {
        meta.push("closed".into());
    }
    if !linked.is_empty() {
        meta.push(format!("linked: {}", linked.join(", ")));
    }
    let header = format!("“{}” ({})\n{}", thread.title, stamps(thread.created_at, thread.last_activity), meta.join(" · "));
    if lines.is_empty() {
        return Ok(format!("{header}\n\nNo conversation yet."));
    }
    let total = lines.len();
    let (start_idx, end_idx) = match args.get("start").and_then(Value::as_u64) {
        Some(one_based) => {
            let start = (one_based.saturating_sub(1) as usize).min(total);
            let end = (start + count).min(total);
            (start, end)
        }
        None => {
            let start = total.saturating_sub(count);
            (start, total)
        }
    };
    let slice = &lines[start_idx..end_idx];
    Ok(format!(
        "{header}\nShowing lines {}–{} of {total}:\n\n{}",
        start_idx + 1,
        end_idx,
        slice.join("\n")
    ))
}

/// The conversation as plain lines, so a model reads it the way a person would.
fn transcript(entries: &[Entry]) -> Vec<String> {
    let mut lines = Vec::new();
    for entry in entries {
        match entry {
            Entry::User(text) => lines.push(format!("user: {text}")),
            Entry::Agent(text) => lines.push(format!("agent: {text}")),
            Entry::Notice { text, .. } => lines.push(format!("[m4code] {text}")),
            Entry::Tool(call) if !crate::harness::thread::is_harness_start(call) => lines.push(format!("[tool] {} ({:?})", call.title, call.status)),
            Entry::Tool(_) | Entry::Thought(_) | Entry::WorkspaceBoundary(_) => {}
        }
    }
    lines
}

fn folder(thread: &ThreadSummary, projects: &[crate::protocol::Project]) -> String {
    projects.iter().find(|project| Some(&project.id) == thread.project_id.as_ref()).map_or_else(|| thread.cwd.clone(), |project| project.name.clone())
}

fn path_label(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| path.to_string())
}

fn words(args: &Value) -> Vec<String> {
    args["query"].as_str().unwrap_or_default().to_lowercase().split_whitespace().map(String::from).collect()
}

/// `created 2d ago · updated 5m ago`, so the model can tell how old a session is.
fn stamps(created: i64, updated: i64) -> String {
    let now = now_ms();
    format!("created {} · updated {}", ago(created, now), ago(updated, now))
}

fn ago(time: i64, now: i64) -> String {
    let seconds = (now - time).max(0) / 1000;
    match seconds {
        0..=59 => "just now".into(),
        60..=3599 => format!("{}m ago", seconds / 60),
        3600..=86_399 => format!("{}h ago", seconds / 3600),
        _ => format!("{}d ago", seconds / 86_400),
    }
}

// ---- models -----------------------------------------------------------------------------------------------------

async fn list_models(host: &Host, asking: &str, args: &Value) -> Result<String, String> {
    match peers::resolve_device(host, opt_str(args, "device"))? {
        DeviceTarget::Local => Ok(model_lines(host, asking)),
        DeviceTarget::Peer(peer) => forward_to_peer(host, &peer, "list_models", args.clone(), asking, None, PEER_BRIDGE_TIMEOUT).await,
    }
}

fn model_lines(host: &Host, asking: &str) -> String {
    let models = host.available_models();
    let thread = (!asking.is_empty()).then(|| host.db.thread(asking)).flatten();
    let lines: Vec<String> = models.iter().filter(|model| !model.id.is_empty()).map(|model| {
        let here = thread.as_ref().is_some_and(|thread| thread.harness == model.harness && thread.model.as_deref() == Some(model.id.as_str()));
        let efforts = match &model.efforts {
            Some(levels) if levels.is_empty() => " · no effort control".to_string(),
            Some(levels) => format!(" · efforts: {}", levels.iter().map(|level| level.name()).collect::<Vec<_>>().join(", ")),
            None => String::new(),
        };
        format!("- {}:{} · {} ({}){}{}", model.harness.key(), model.id, model.name, model.harness.name(), efforts, if here { " · current" } else { "" })
    }).collect();
    let mut out = if lines.is_empty() { "No models are listed yet.".into() } else { lines.join("\n") };
    if let Some(usage) = super::usage::usage_overview(host, now_ms()) {
        out.push_str("\n\n");
        out.push_str(&usage);
    }
    out
}

/// The model `wanted` names, as `list_models` prints it. A bare id works when only one harness offers it.
pub(super) fn find_model(models: &[crate::harness::CatalogModel], wanted: &str) -> Result<crate::harness::CatalogModel, String> {
    let wanted = wanted.trim();
    let found: Vec<&crate::harness::CatalogModel> = models.iter().filter(|model| !model.id.is_empty()).filter(|model| match wanted.split_once(':') {
        Some((key, id)) if Harness::registered().any(|harness| harness.key() == key) => model.harness.key() == key && model.id == id,
        _ => model.id == wanted,
    }).collect();
    match found.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err(format!("No model “{wanted}”. Use one as list_models prints it.")),
        _ => Err(format!("More than one harness offers “{wanted}”; name it as harness:model-id.")),
    }
}

async fn set_model(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let target_id = opt_str(args, "id").unwrap_or(asking);
    match resolve_session_target(host, target_id, opt_str(args, "device"))? {
        DeviceTarget::Local => set_model_local(host, asking, args).await,
        DeviceTarget::Peer(peer) => {
            let mut remote_args = args.clone();
            if let Some(obj) = remote_args.as_object_mut() {
                obj.insert("id".into(), json!(target_id));
                obj.remove("device");
            }
            forward_to_peer(host, &peer, "set_model", remote_args, asking, None, PEER_BRIDGE_TIMEOUT).await
        }
    }
}

async fn set_model_local(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let target_id = opt_str(args, "id").unwrap_or(asking);
    let is_self = !asking.is_empty() && target_id == asking;
    let wanted = opt_str(args, "model");
    // Owned: a handoff to another harness carries it into a task that outlives this call.
    let effort = opt_str(args, "effort").map(str::to_string);
    if let Some(effort) = &effort {
        check_effort(effort)?;
    }
    let Some(thread) = host.db.thread(target_id) else {
        return Err(if is_self { "m4code doesn't know this session.".into() } else { format!("No session has id “{target_id}”.") });
    };
    let Some(wanted) = wanted else {
        let Some(effort) = &effort else { return Err("Give a model (as list_models prints it), an effort, or both.".into()) };
        set_effort(host, target_id, effort).await?;
        return Ok(if is_self {
            format!("Effort is now {effort} from the next request.")
        } else {
            format!("Effort for “{}” is now {effort}.", thread.title)
        });
    };
    let model = find_model(&host.available_models(), wanted)?;
    if model.harness == thread.harness {
        host.db.set_options(target_id, Some(&model.id), effort.as_deref(), None);
        host.publish_row(target_id);
        if let Some(session) = host.running_session(target_id) {
            session.send(Command::SetOption { category: "model".into(), value: model.id.clone() });
            if let Some(effort) = &effort {
                session.send(Command::SetOption { category: "thought_level".into(), value: effort.clone() });
            }
        }
        return Ok(if is_self {
            format!("Switched to {} from the next request. The system prompt may still name the previous model; ignore that.", model.name)
        } else {
            format!("Switched “{}” (id {}) to {}.", thread.title, thread.id, model.name)
        });
    }
    // Another harness: if this is the calling session or a busy session, defer until the running turn ends; otherwise
    // hand off immediately so the caller gets an immediate confirmation or error.
    let busy = matches!(thread.status, ThreadStatus::Working | ThreadStatus::Starting | ThreadStatus::NeedsYou);
    if !is_self && !busy {
        super::rpc::handoff(host, target_id, model.harness, Some(model.id), effort).await.map_err(|e| e.message)?;
        return Ok(format!("Handed “{}” (id {}) over to {} ({}).", thread.title, thread.id, model.name, model.harness.name()));
    }
    let harness = model.harness;
    let id = model.id.clone();
    let target = target_id.to_string();
    let host = host.clone();
    tokio::spawn(async move {
        let status = || host.db.thread(&target).map(|thread| thread.status);
        if !turn_ends(HANDOFF_PATIENCE, HANDOFF_POLL, status).await {
            return;
        }
        let _ = super::rpc::handoff(&host, &target, harness, Some(id), effort).await;
    });
    if is_self {
        Ok(format!(
            "m4code hands this conversation to {} ({}) as soon as this turn ends, so end your turn now: reply in one line and make no more tool calls.",
            model.name,
            model.harness.name()
        ))
    } else {
        Ok(format!(
            "“{}” (id {}) is busy; m4code will hand it over to {} ({}) as soon as its current turn ends.",
            thread.title,
            thread.id,
            model.name,
            model.harness.name()
        ))
    }
}

pub(super) fn check_effort(effort: &str) -> Result<(), String> {
    if crate::harness::defaults::Effort::ALL.iter().any(|known| known.name() == effort) {
        Ok(())
    } else {
        Err("Choose low, medium, high, xhigh or max effort.".into())
    }
}

async fn set_effort(host: &Arc<Host>, target_id: &str, effort: &str) -> Result<(), String> {
    if host.db.thread(target_id).is_none() {
        return Err("m4code doesn't know that session.".into());
    }
    host.db.set_options(target_id, None, Some(effort), None);
    host.publish_row(target_id);
    if let Some(session) = host.running_session(target_id) {
        session.send(Command::SetOption { category: "thought_level".into(), value: effort.to_string() });
    }
    Ok(())
}

fn set_title(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let Some(title) = opt_str(args, "title") else {
        return Err("Give a non-empty title.".into());
    };
    let title: String = title.chars().take(120).collect();
    if !host.db.set_title(asking, &title) {
        return Err("m4code doesn't know this session.".into());
    }
    host.publish_row(asking);
    Ok(format!("This session is now named “{title}”."))
}

// ---- starting, messaging, moving, closing sessions ------------------------------------------------------------

async fn start_session(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    match peers::resolve_device(host, opt_str(args, "device"))? {
        DeviceTarget::Local => start_session_local(host, asking, sender_origin(host, asking), sender_harness(host, asking), args).await,
        DeviceTarget::Peer(peer) => {
            let reply = forward_to_peer(host, &peer, "start_code_session", args.clone(), asking, None, PEER_BRIDGE_TIMEOUT).await?;
            Ok(format!("{reply} (on device {})", peer.host_name))
        }
    }
}

async fn start_session_local(
    host: &Arc<Host>,
    asking: &str,
    origin: Option<EntryOrigin>,
    from_harness: Option<Harness>,
    args: &Value,
) -> Result<String, String> {
    let settings = host.settings();
    let projects = host.db.projects();
    let names = projects.iter().map(|project| project.name.as_str()).collect::<Vec<_>>().join(", ");
    let folder = opt_str(args, "folder")
        .ok_or_else(|| format!("Say which project or folder to open it in (the folder argument). Projects: {names}."))?;
    let path = resolve_folder(host, asking, folder, &projects, &names)?;
    let available = host.available_models();
    let chosen = match opt_str(args, "model") {
        Some(wanted) => Some(find_model(&available, wanted)?),
        None => None,
    };
    let harness = chosen.as_ref().map(|model| model.harness).unwrap_or_else(|| {
        available
            .iter()
            .find(|model| model.harness == settings.harness)
            .or_else(|| available.first())
            .map_or(settings.harness, |model| model.harness)
    });
    if let Some(from) = from_harness
        && let Some(refusal) = crate::harness::capabilities::crossing(&settings, from, harness).refusal()
    {
        return Err(refusal.into());
    }
    let prompt = opt_str(args, "prompt").map(String::from);
    if let Some(prompt) = &prompt
        && prompt.chars().count() > MAX_PROMPT
    {
        return Err(format!("The first message is too long ({MAX_PROMPT} characters at most). Shorten it, or write the details to a file and point to it."));
    }
    let effort = opt_str(args, "effort");
    if let Some(effort) = effort {
        check_effort(effort)?;
    }
    let thread = super::rpc::create_thread(host, CreateThread {
        cwd: path.to_string_lossy().into_owned(),
        harness: Some(harness),
        model: chosen.map(|model| model.id),
        effort: effort.map(str::to_string),
        prompt,
        origin,
        ..Default::default()
    }).await.map_err(|e| e.message)?;
    if !asking.is_empty() {
        host.link_sessions(asking, &thread.id);
    }
    Ok(format!("Started “{}” (id {}) in {}.", thread.title, thread.id, path.display()))
}

fn resolve_folder(
    host: &Host,
    asking: &str,
    folder: &str,
    projects: &[crate::protocol::Project],
    names: &str,
) -> Result<PathBuf, String> {
    let path = match projects.iter().find(|project| project.name.eq_ignore_ascii_case(folder)) {
        Some(project) => PathBuf::from(&project.path),
        None => {
            let path = PathBuf::from(folder);
            let path = match (path.is_relative(), (!asking.is_empty()).then(|| host.db.thread(asking)).flatten()) {
                (true, Some(thread)) => PathBuf::from(&thread.cwd).join(path),
                _ => path,
            };
            dunce::canonicalize(&path).unwrap_or(path)
        }
    };
    if !path.is_dir() {
        return Err(format!("No project or folder “{folder}”. Projects: {names}."));
    }
    if !host.allowed_path(&path) {
        return Err("That folder is outside the folders m4code may use.".into());
    }
    Ok(path)
}

async fn send_session_message(host: &Arc<Host>, asking: &str, args: &Value, deadline: i64) -> Result<String, String> {
    let id = opt_str(args, "id").ok_or("Pass the target session's `id`, from list_code_sessions or search_sessions.")?;
    let device = opt_str(args, "device");
    match resolve_session_target(host, id, device)? {
        DeviceTarget::Local => send_session_message_local(host, asking, sender_origin(host, asking), sender_harness(host, asking), args, deadline).await,
        DeviceTarget::Peer(peer) => {
            let wait = args.get("wait").and_then(Value::as_bool).unwrap_or(false);
            let timeout = if wait {
                let asked = args.get("timeout_seconds").and_then(Value::as_u64).unwrap_or(120).clamp(1, 240);
                let left = u64::try_from(deadline - crate::store::now() - 2).unwrap_or(15);
                Duration::from_secs(asked.min(left).max(1) + 5)
            } else {
                PEER_BRIDGE_TIMEOUT
            };
            forward_to_peer(host, &peer, "send_session_message", args.clone(), asking, Some(deadline), timeout).await
        }
    }
}

async fn send_session_message_local(
    host: &Arc<Host>,
    asking: &str,
    origin: Option<EntryOrigin>,
    from_harness: Option<Harness>,
    args: &Value,
    deadline: i64,
) -> Result<String, String> {
    let id = opt_str(args, "id").ok_or("Pass the target session's `id`, from list_code_sessions or search_sessions.")?;
    if !asking.is_empty() && id == asking {
        return Err("Cannot send a message to this session itself.".into());
    }
    let text = opt_str(args, "message").ok_or("Write the message to send in `message`.")?;
    if text.chars().count() > MAX_PROMPT {
        return Err(format!("The message is too long ({MAX_PROMPT} characters at most). Shorten it, or write the details to a file and point to it."));
    }
    let target = host.db.thread(id).ok_or("No session has that id. Find one with list_code_sessions or search_sessions.")?;
    if target.native {
        return Err("That session is managed natively by its harness and cannot receive messages.".into());
    }
    let settings = host.settings();
    if let Some(from) = from_harness
        && let Some(refusal) = crate::harness::capabilities::crossing(&settings, from, target.harness).refusal()
    {
        return Err(refusal.into());
    }
    let busy = matches!(target.status, ThreadStatus::Working | ThreadStatus::Starting | ThreadStatus::NeedsYou);
    let steer = args.get("steer").and_then(Value::as_bool).unwrap_or(false) && !text.trim_start().starts_with('/');
    if busy && steer
        && let super::session::SteerPlan::Refuse(reason) = super::session::decide_steer(target.harness.adapter(), false)
    {
        return Err(reason.into());
    }
    let since = host.db.entries(&target.id).len();
    let message = QueuedMessage {
        id: uuid::Uuid::now_v7().to_string(),
        text: text.to_string(),
        attachments: vec![],
        created_at: now_ms(),
        origin,
    };
    let message_id = message.id.clone();
    let wait = args.get("wait").and_then(Value::as_bool).unwrap_or(false);
    // A message that waits in the queue gets the reply to its own turn, not whichever turn ends next.
    let watched = wait && !(busy && steer);
    if watched {
        host.watch_send(&message_id);
    }
    host.deliver(&target.id, message, steer);

    if !wait {
        let outcome = if busy && steer { "steered" } else if busy { "queued" } else { "sent" };
        return Ok(format!(
            "Message {outcome} to “{}” (id {}). Use read_code_session to inspect its reply later.",
            target.title, target.id
        ));
    }
    let asked = args.get("timeout_seconds").and_then(Value::as_u64).unwrap_or(120).clamp(1, 240);
    let left = u64::try_from(deadline - crate::store::now() - 2).unwrap_or(0);
    let patience = Duration::from_secs(asked.min(left).max(1));
    if watched {
        let reply = super::subagents::reply_to(host, &target.id, &message_id, patience).await;
        host.unwatch_send(&message_id);
        return Ok(match reply {
            Some(Some(reply)) => format!("Reply from “{}” (id {}):\n\n{reply}", target.title, target.id),
            Some(None) => format!("“{}” (id {}) ended its turn without a text reply.", target.title, target.id),
            None => {
                let status = host.db.thread(&target.id).map(|t| status_label(t.status)).unwrap_or("unknown");
                format!(
                    "Message sent to “{}” (id {}), which has not finished answering it ({status}). Use read_code_session to check its reply later.",
                    target.title, target.id
                )
            }
        });
    }
    if !super::subagents::turn_done(host, &target.id, since, patience).await {
        let status = host.db.thread(&target.id).map(|t| status_label(t.status)).unwrap_or("unknown");
        return Ok(format!(
            "Message sent to “{}” (id {}), which is still working ({status}). Use read_code_session to check its reply later.",
            target.title, target.id
        ));
    }
    Ok(super::subagents::report(host, &target.id, since)
        .map(|reply| format!("Reply from “{}” (id {}):\n\n{reply}", target.title, target.id))
        .unwrap_or_else(|| format!("“{}” (id {}) ended its turn without a text reply.", target.title, target.id)))
}

async fn set_session_device(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let dest_name = opt_str(args, "device").ok_or("Name the target device in `device` (from list_devices).")?;
    let target_id = opt_str(args, "id").unwrap_or(asking);
    if target_id.is_empty() {
        return Err("Pass the session's `id` to move.".into());
    }
    let source_target = resolve_session_target(host, target_id, opt_str(args, "source_device"))?;
    let dest_target = peers::resolve_device(host, Some(dest_name))?;

    let same_device = match (&source_target, &dest_target) {
        (DeviceTarget::Local, DeviceTarget::Local) => true,
        (DeviceTarget::Peer(a), DeviceTarget::Peer(b)) => a.host_id == b.host_id,
        _ => false,
    };
    if same_device {
        let name = match &dest_target {
            DeviceTarget::Local => host.host_name.as_str(),
            DeviceTarget::Peer(p) => p.host_name.as_str(),
        };
        return Ok(format!("Session {target_id} is already on {name}."));
    }

    // Another session's turn keeps writing to its history after the export: the move would leave its last words
    // behind in the closed copy. Its own session may move, since it ends its turn right after.
    let moving_self = matches!(source_target, DeviceTarget::Local) && !asking.is_empty() && target_id == asking;
    let status = match &source_target {
        DeviceTarget::Local => host.db.thread(target_id).map(|t| t.status),
        DeviceTarget::Peer(peer) => host.peer_threads_for(&peer.host_id).into_iter().find(|t| t.id == target_id).map(|t| t.status),
    };
    if !moving_self && let Some(status @ (ThreadStatus::Working | ThreadStatus::Starting | ThreadStatus::NeedsYou)) = status {
        return Err(format!(
            "Session {target_id} is busy ({}). Move it once its turn ends, so nothing it is still writing is left behind.",
            status_label(status)
        ));
    }

    // 1. Export the session snapshot from its source device without mutating it yet.
    let (transfer, from_host_name) = match &source_target {
        DeviceTarget::Local => {
            let raw = export_session_local(host, &json!({ "id": target_id }))?;
            let snap: SessionTransfer = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            (snap, host.host_name.clone())
        }
        DeviceTarget::Peer(peer) => {
            let raw = forward_to_peer(host, peer, "export_session", json!({ "id": target_id }), asking, None, PEER_BRIDGE_TIMEOUT).await?;
            let snap: SessionTransfer = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            (snap, peer.host_name.clone())
        }
    };

    // 2. Import the session on the destination device (with history seeded via `seedHistory`).
    let mut receive_args = json!({
        "transfer": transfer,
        "folder": opt_str(args, "folder"),
        "model": opt_str(args, "model"),
        "effort": opt_str(args, "effort"),
        "prompt": opt_str(args, "prompt"),
    });
    if let Some(obj) = receive_args.as_object_mut() {
        obj.retain(|_, v| !v.is_null());
    }
    let (created_raw, dest_label) = match &dest_target {
        DeviceTarget::Local => {
            let raw = receive_moved_session(host, &receive_args, Some(&from_host_name)).await?;
            (raw, host.host_name.clone())
        }
        DeviceTarget::Peer(peer) => {
            let payload = PeerBridgeRequest {
                tool: "receive_session".into(),
                args: receive_args,
                origin: sender_origin(host, asking),
                from_harness: sender_harness(host, asking),
                from_host: Some(from_host_name),
                deadline: None,
            };
            let body = serde_json::to_value(payload).map_err(|e| e.to_string())?;
            let raw = peers::call_peer_bridge(peer, body, PEER_BRIDGE_TIMEOUT).await?;
            (raw, peer.host_name.clone())
        }
    };
    let created: Value = serde_json::from_str(&created_raw).unwrap_or_else(|_| json!({}));
    let new_id = created["id"].as_str().unwrap_or("");
    let new_title = created["title"].as_str().unwrap_or(&transfer.title);
    let new_folder = created["folder"].as_str().unwrap_or("");

    if new_id.is_empty() {
        return Err("The destination did not confirm a new session ID. The original was left in place.".into());
    }
    let partial = |why: String| format!("Created session {new_id} on {dest_label}, but could not close {target_id}: {why}");

    // 3. Close the old copy on the source device and leave a clear notice where it went.
    let is_self = moving_self;
    match &source_target {
        DeviceTarget::Local => {
            let notice = format!("Moved to {dest_label} (session {new_id}).");
            if let Some(session) = host.running_session(target_id) {
                session.send(Command::Notice(notice));
            } else {
                append_notice_to_stopped(host, target_id, notice);
            }
            if is_self {
                let host = host.clone();
                let target = target_id.to_string();
                tokio::spawn(async move {
                    let status = || host.db.thread(&target).map(|t| t.status);
                    // A message the user queued here after the export is this session's own: it stays open to answer it.
                    if turn_ends(HANDOFF_PATIENCE, HANDOFF_POLL, status).await && host.db.queued(&target).is_empty() {
                        let _ = super::rpc::set_closed(&host, &target, true);
                        host.stop_session(&target, Duration::from_secs(5)).await;
                    }
                });
            } else {
                super::rpc::set_closed(host, target_id, true).map_err(|e| partial(e.message))?;
            }
        }
        DeviceTarget::Peer(peer) => {
            forward_to_peer(host, peer, "close_session", json!({ "id": target_id, "closed": true }), asking, None, PEER_BRIDGE_TIMEOUT).await.map_err(partial)?;
        }
    }

    if is_self {
        Ok(format!(
            "Moved “{new_title}” to {dest_label} (new id {new_id} in {new_folder}). End your turn now: reply in one line and make no more tool calls."
        ))
    } else {
        Ok(format!(
            "Moved “{new_title}” to {dest_label} (new id {new_id} in {new_folder}) and closed the old copy."
        ))
    }
}

fn export_session_local(host: &Host, args: &Value) -> Result<String, String> {
    let id = opt_str(args, "id").ok_or("Pass the session's `id`.")?;
    let thread = host.db.thread(id).ok_or("No session has that id.")?;
    // The queue does not travel, and a message left in a closed copy would be answered there or not at all.
    let waiting = host.db.queued(id).len();
    if waiting > 0 {
        let messages = if waiting == 1 { "a queued message".to_string() } else { format!("{waiting} queued messages") };
        return Err(format!("“{}” has {messages}. Move it once the user has sent or removed them.", thread.title));
    }
    let projects = host.db.projects();
    let project_name = thread
        .project_id
        .as_deref()
        .and_then(|pid| projects.iter().find(|p| p.id == pid))
        .map(|p| p.name.clone())
        .or_else(|| Some(path_label(&thread.cwd)));
    let transfer = SessionTransfer {
        title: thread.title,
        project_name,
        harness: thread.harness,
        model: thread.model,
        effort: thread.effort,
        permission: thread.permission,
        entries: host.db.entries(id),
    };
    serde_json::to_string(&transfer).map_err(|e| e.to_string())
}

async fn receive_moved_session(host: &Arc<Host>, args: &Value, from_host: Option<&str>) -> Result<String, String> {
    let transfer: SessionTransfer = serde_json::from_value(args["transfer"].clone())
        .map_err(|e| format!("Invalid session transfer payload: {e}"))?;
    let projects = host.db.projects();
    let names = projects.iter().map(|p| p.name.as_str()).collect::<Vec<_>>().join(", ");
    let wanted_folder = opt_str(args, "folder")
        .or(transfer.project_name.as_deref())
        .ok_or_else(|| format!("Specify `folder` on {}. Projects: {names}.", host.host_name))?;
    let path = resolve_folder(host, "", wanted_folder, &projects, &names)
        .map_err(|e| format!("On {}: {e} Pass `folder` explicitly to choose a project or folder there.", host.host_name))?;

    let settings = host.settings();
    let available = host.available_models();
    let (harness, model) = if let Some(wanted) = opt_str(args, "model") {
        let chosen = find_model(&available, wanted)?;
        (chosen.harness, Some(chosen.id))
    } else if settings.enabled_harnesses_list().contains(&transfer.harness) {
        (transfer.harness, transfer.model.clone())
    } else {
        (settings.harness, settings.new_session.model.clone())
    };
    let effort = match opt_str(args, "effort") {
        Some(e) => {
            check_effort(e)?;
            Some(e.to_string())
        }
        None => transfer.effort.clone(),
    };
    let prompt = opt_str(args, "prompt").map(String::from);
    if let Some(p) = &prompt
        && p.chars().count() > MAX_PROMPT
    {
        return Err(format!("The follow-up prompt is too long ({MAX_PROMPT} characters at most)."));
    }

    let created = super::rpc::create_thread(host, CreateThread {
        cwd: path.to_string_lossy().into_owned(),
        harness: Some(harness),
        model,
        effort,
        permission: transfer.permission,
        prompt: None,
        ..Default::default()
    }).await.map_err(|e| e.message)?;

    let from_label = from_host.unwrap_or("another device");
    let now = now_ms();
    let entries: Vec<(Entry, Option<i64>, Option<crate::protocol::EntryOrigin>)> =
        transfer.entries.into_iter().map(|entry| (entry, Some(now), None)).collect();
    {
        let mut db = host.db.lock();
        let tx = db.transaction().map_err(|e| e.to_string())?;
        tx.execute("UPDATE threads SET title=?2 WHERE id=?1", rusqlite::params![created.id, transfer.title])
            .map_err(|e| e.to_string())?;
        super::replication::seed_imported_history_in(
            &tx,
            &created.id,
            &entries,
            from_label,
            format!("Moved from {from_label}."),
            None,
            None,
        )
        .map_err(|e| e.message)?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    host.publish_row(&created.id);

    if let Some(text) = prompt {
        let message = QueuedMessage {
            id: uuid::Uuid::now_v7().to_string(),
            text,
            attachments: vec![],
            created_at: now_ms(),
            origin: None,
        };
        host.deliver(&created.id, message, false);
    }

    Ok(json!({
        "id": created.id,
        "title": transfer.title,
        "folder": path.to_string_lossy(),
    }).to_string())
}

fn append_notice_to_stopped(host: &Host, id: &str, text: String) {
    let mut entries = host.db.entries(id);
    entries.push(Entry::notice(text, false));
    let len = entries.len();
    host.db.save_entries(id, &[(len - 1, &entries[len - 1])], len);
    host.publish_thread(
        crate::protocol::Event::Entry { thread_id: id.to_string(), index: (len - 1) as u32, entry: entries[len - 1].clone(), origin: None },
        id,
    );
}

async fn close_session(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let id = opt_str(args, "id").ok_or("Pass the session's `id`, from list_code_sessions or search_sessions.")?;
    match resolve_session_target(host, id, opt_str(args, "device"))? {
        DeviceTarget::Local => close_session_local(host, asking, args),
        DeviceTarget::Peer(peer) => forward_to_peer(host, &peer, "close_session", args.clone(), asking, None, PEER_BRIDGE_TIMEOUT).await,
    }
}

fn close_session_local(host: &Arc<Host>, _asking: &str, args: &Value) -> Result<String, String> {
    let id = opt_str(args, "id").ok_or("Pass the session's `id`, from list_code_sessions or search_sessions.")?;
    let closed = args.get("closed").and_then(Value::as_bool).unwrap_or(true);
    let thread = host.db.thread(id).ok_or("No session has that id.")?;
    super::rpc::set_closed(host, id, closed).map_err(|e| e.message)?;
    Ok(if closed {
        format!("Closed “{}” (id {}).", thread.title, thread.id)
    } else {
        format!("Reopened “{}” (id {}).", thread.title, thread.id)
    })
}

// ---- questions --------------------------------------------------------------------------------------------------

/// Shows the question in the asking session's chat, like a question the agent asks over ACP, and waits for the user.
/// Enqueue synchronously so a later cancellation always finds the question. Only waiting for the answer is async.
fn ask_user(host: &Arc<Host>, asking: &str, args: &Value, deadline: i64, id: String)
    -> Result<impl Future<Output = Result<String, String>> + use<>, String>
{
    let shown = question(args, id.clone())?;
    let session = host.running_session(asking).ok_or("This session is not running, so nobody can see a question.")?;
    let (reply, answer) = tokio::sync::oneshot::channel();
    if !session.send(Command::Ask { shown, asker: Asker::Tool(reply) }) {
        return Err("This session stopped before the question could be shown.".into());
    }
    Ok(async move {
        let wait = Duration::from_secs(deadline.saturating_sub(crate::store::now()).max(0) as u64);
        match tokio::time::timeout(wait, answer).await {
            Ok(Ok(answers)) => Ok(match answers.get("answer") {
                Some(Value::Array(chosen)) => chosen.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
                Some(Value::String(chosen)) => chosen.clone(),
                _ => return Err("The user answered with nothing selected.".into()),
            }),
            Ok(Err(_)) => Err("The user dismissed the question.".into()),
            Err(_) => {
                session.send(Command::Defer(id));
                Err(crate::mcp::bridge::DETACHED_ASK.into())
            }
        }
    })
}

/// `ask_user_async`: show the question and return at once; the answer reaches the session as the user's next message.
fn ask_later(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let shown = question(args, uuid::Uuid::now_v7().to_string())?;
    let session = host.running_session(asking).ok_or("This session is not running, so nobody can see a question.")?;
    if !session.send(Command::Ask { shown, asker: Asker::Message }) {
        return Err("This session stopped before the question could be shown.".into());
    }
    Ok("The question is showing in m4code. The user's answer will reach you as their next message, quoting the question; don't ask again.".into())
}

/// The `ask_user` arguments as a one-field question whose option values are their labels, so the answer reads back.
fn question(args: &Value, id: String) -> Result<PendingRequest, String> {
    let title = opt_str(args, "question").ok_or("Give a non-empty `question`.")?;
    let options: Vec<ElicitationOption> = args["options"]
        .as_array()
        .ok_or("Give at least one option in `options`.")?
        .iter()
        .filter_map(|option| {
            let label = option["label"].as_str().or_else(|| option.as_str())?.trim();
            (!label.is_empty()).then(|| ElicitationOption {
                value: label.to_string(),
                label: label.to_string(),
                description: option["description"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from),
            })
        })
        .collect();
    if options.is_empty() {
        return Err("Give at least one option in `options`.".into());
    }
    let kind = if args["multi_select"].as_bool().unwrap_or(false) { ElicitationKind::MultiChoice } else { ElicitationKind::Choice };
    Ok(PendingRequest::Question {
        id,
        title: title.to_string(),
        fields: vec![ElicitationField { title: title.to_string(), field: "answer".into(), kind, options, note: None }],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ThreadStatus;
    use serde_json::json;

    fn host() -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        (dir, host)
    }

    #[tokio::test]
    async fn starting_a_session_needs_a_folder_m4code_may_use() {
        let (dirs, host) = host();
        let error = start_session(&host, "t1", &json!({})).await.unwrap_err();
        assert!(error.contains("Say which project or folder"), "{error}");
        let error = start_session(&host, "t1", &json!({"folder": "/nowhere/at/all"})).await.unwrap_err();
        assert!(error.contains("No project or folder"), "{error}");
        let outside = dirs.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        if !crate::host::path_under_home(&outside) {
            let error = start_session(&host, "t1", &json!({"folder": outside.to_string_lossy()})).await.unwrap_err();
            assert!(error.contains("outside the folders"), "{error}");
        }
    }

    #[tokio::test]
    async fn a_handoff_waits_until_the_turn_that_asked_for_it_ends() {
        let states = [ThreadStatus::Working, ThreadStatus::Working, ThreadStatus::Idle];
        let seen = std::cell::Cell::new(0);
        let status = || {
            let at = seen.get();
            seen.set(at + 1);
            Some(states[at.min(states.len() - 1)])
        };
        assert!(turn_ends(Duration::from_secs(30), Duration::from_millis(1), status).await);
        assert_eq!(seen.get(), 3);
        assert!(turn_ends(Duration::from_secs(30), Duration::from_millis(1), || None).await);
        assert!(!turn_ends(Duration::from_millis(20), Duration::from_millis(1), || Some(ThreadStatus::Working)).await);
    }

    #[tokio::test]
    async fn search_finds_sessions_by_transcript_content_and_filters() {
        let (_dirs, host) = host();
        let mut t1 = ThreadSummary {
            id: "t1".into(),
            cwd: "/work/alpha".into(),
            title: "Refactor auth".into(),
            harness: Harness::Claude,
            model: Some("opus".into()),
            status: ThreadStatus::Idle,
            last_activity: 200,
            ..Default::default()
        };
        let mut t2 = ThreadSummary {
            id: "t2".into(),
            cwd: "/work/beta".into(),
            title: "Misc notes".into(),
            harness: Harness::Codex,
            model: Some("gpt-5".into()),
            status: ThreadStatus::Stopped,
            closed_at: Some(150),
            last_activity: 100,
            ..Default::default()
        };
        host.db.insert_thread(&t1).unwrap();
        host.db.insert_thread(&t2).unwrap();
        t1.last_activity = 200;
        t2.last_activity = 100;
        host.db.update_thread(&t1);
        host.db.update_thread(&t2);
        let entries = [
            Entry::User("Why did the websocket reconnect loop stall on Safari?".into()),
            Entry::Agent("The cookie wasn't sent over cross-origin WebSocket upgrades.".into()),
        ];
        host.db.save_entries("t2", &entries.iter().enumerate().collect::<Vec<_>>(), entries.len());

        // Transcript content search finds t2 with a snippet even though its title doesn't mention Safari.
        let res = search_sessions(&host, "t1", &json!({"query": "safari websocket"})).await.unwrap();
        assert!(res.contains("id t2"), "{res}");
        assert!(res.contains("match:"), "{res}");
        assert!(res.contains("closed"), "{res}");
        assert!(!res.contains("id t1"), "{res}");

        // Excluding closed hides t2.
        let active_only = search_sessions(&host, "t1", &json!({"query": "safari", "include_closed": false})).await.unwrap();
        assert_eq!(active_only, "Nothing matches.");

        // Harness filter narrows to codex.
        let by_harness = search_sessions(&host, "t1", &json!({"harness": "codex"})).await.unwrap();
        assert!(by_harness.contains("id t2") && !by_harness.contains("id t1"), "{by_harness}");

        // read_code_session paginates with `start` and shows metadata.
        let page = read_session(&host, &json!({"id": "t2", "start": 1, "lines": 1})).await.unwrap();
        assert!(page.contains("Showing lines 1–1 of 2"), "{page}");
        assert!(page.contains("Safari"), "{page}");
        assert!(!page.contains("cookie"), "{page}");
    }

    #[tokio::test]
    async fn send_message_close_and_set_model_on_another_session() {
        let (_dirs, host) = host();
        let t1 = ThreadSummary { id: "t1".into(), cwd: "/w".into(), title: "Caller".into(), harness: Harness::Claude, status: ThreadStatus::Idle, ..Default::default() };
        let t2 = ThreadSummary { id: "t2".into(), cwd: "/w".into(), title: "Peer thread".into(), harness: Harness::Claude, status: ThreadStatus::Stopped, ..Default::default() };
        host.db.insert_thread(&t1).unwrap();
        host.db.insert_thread(&t2).unwrap();

        // Self-messaging is rejected.
        let err = send_session_message(&host, "t1", &json!({"id": "t1", "message": "hi"}), crate::store::now() + 60).await.unwrap_err();
        assert!(err.contains("this session itself"), "{err}");

        // Sending to another session queues/sends with Session origin.
        let sent = send_session_message(&host, "t1", &json!({"id": "t2", "message": "Please check the build."}), crate::store::now() + 60).await.unwrap();
        assert!(sent.contains("Peer thread"), "{sent}");
        host.stop_session("t2", Duration::from_secs(1)).await;

        // Closing and unclosing another session updates closed_at.
        let closed = close_session(&host, "t1", &json!({"id": "t2"})).await.unwrap();
        assert!(closed.contains("Closed"), "{closed}");
        assert!(host.db.thread("t2").unwrap().closed_at.is_some());
        let reopened = close_session(&host, "t1", &json!({"id": "t2", "closed": false})).await.unwrap();
        assert!(reopened.contains("Reopened"), "{reopened}");
        assert!(host.db.thread("t2").unwrap().closed_at.is_none());

        // Setting effort on another session updates that session's row, not the caller's.
        let effort = set_model(&host, "t1", &json!({"id": "t2", "effort": "high"})).await.unwrap();
        assert!(effort.contains("Peer thread"), "{effort}");
        assert_eq!(host.db.thread("t2").unwrap().effort.as_deref(), Some("high"));
        assert_eq!(host.db.thread("t1").unwrap().effort, None);
    }

    #[tokio::test]
    async fn a_session_is_found_on_a_computer_that_shares_this_ones_name() {
        let (_dir, host) = host();
        host.db.upsert_peer(&StoredPeer {
            host_id: "twin".into(),
            host_name: host.host_name.clone(),
            address: "http://127.0.0.1:9".into(),
            token: "t".into(),
            return_device_id: None,
            last_reached_at: None,
            last_error: None,
        });
        host.record_peer_threads("twin", vec![ThreadSummary { id: "there".into(), ..Default::default() }]);
        host.db.insert_thread(&ThreadSummary { id: "here".into(), cwd: "/w".into(), ..Default::default() }).unwrap();
        for device in [None, Some(host.host_name.as_str())] {
            assert!(matches!(resolve_session_target(&host, "there", device), Ok(DeviceTarget::Peer(peer)) if peer.host_id == "twin"));
            assert!(matches!(resolve_session_target(&host, "here", device), Ok(DeviceTarget::Local)));
        }
        assert!(resolve_session_target(&host, "there", Some("nobody")).is_err());
    }

    #[tokio::test]
    async fn peer_bridge_forwards_reads_messages_and_moves_sessions_across_devices() {
        let (dir_a, host_a) = host();
        let (dir_b, mut host_b) = host();
        Arc::get_mut(&mut host_b).unwrap().host_name = "Studio Mac".into();
        let proj_b = dir_b.path().join("my-app");
        std::fs::create_dir_all(&proj_b).unwrap();
        host_b.db.add_project(&proj_b.to_string_lossy(), "my-app", true).unwrap();

        // Start host B's HTTP server on loopback and link A -> B.
        let app_b = crate::host::server::router(host_b.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_b = listener.local_addr().unwrap();
        let server_b = tokio::spawn(async move {
            let _ = axum::serve(listener, app_b).await;
        });
        let (_dev_id, token_b) = host_b.auth.mint_device(&host_b.db, "Peer A");
        host_a.db.upsert_peer(&StoredPeer {
            host_id: host_b.environment_id.clone(),
            host_name: "Studio Mac".into(),
            address: format!("http://{addr_b}"),
            token: token_b,
            return_device_id: None,
            last_reached_at: Some(now_ms()),
            last_error: None,
        });

        // Create a source session on host A with conversation history.
        let proj_a = dir_a.path().join("my-app");
        std::fs::create_dir_all(&proj_a).unwrap();
        let proj_a_id = host_a.db.add_project(&proj_a.to_string_lossy(), "my-app", true).unwrap();
        let src = ThreadSummary {
            id: "src-1".into(),
            project_id: Some(proj_a_id),
            cwd: proj_a.to_string_lossy().into_owned(),
            title: "Build release".into(),
            harness: Harness::Claude,
            effort: Some("high".into()),
            status: ThreadStatus::Idle,
            ..Default::default()
        };
        host_a.db.insert_thread(&src).unwrap();
        let entries = [
            Entry::User("Prepare the release notes".into()),
            Entry::Agent("Drafted the changelog for v1.0.".into()),
        ];
        host_a.db.save_entries("src-1", &entries.iter().enumerate().collect::<Vec<_>>(), entries.len());

        // Move src-1 from host A to Studio Mac (host B); folder matches by project name "my-app".
        let moved = set_session_device(&host_a, "other", &json!({"id": "src-1", "device": "Studio Mac"})).await.unwrap();
        assert!(moved.contains("Studio Mac"), "{moved}");
        assert!(host_a.db.thread("src-1").unwrap().closed_at.is_some(), "source session closed after move");

        // Host B now has the moved session with its entries and seedHistory flag set.
        let threads_b = host_b.db.threads();
        assert_eq!(threads_b.len(), 1);
        let moved_b = &threads_b[0];
        assert_eq!(moved_b.title, "Build release");
        assert_eq!(moved_b.effort.as_deref(), Some("high"));
        assert_eq!(host_b.db.thread_meta(&moved_b.id)["seedHistory"], json!(true));
        let entries_b = host_b.db.entries(&moved_b.id);
        assert_eq!(entries_b.len(), 3, "two prior entries + moved notice");

        // Host A can search and read host B's sessions over the peer bridge.
        let found = search_sessions(&host_a, "other", &json!({"device": "Studio Mac", "query": "changelog"})).await.unwrap();
        assert!(found.contains(&moved_b.id), "{found}");
        let read = read_session(&host_a, &json!({"device": "Studio Mac", "id": moved_b.id})).await.unwrap();
        assert!(read.contains("Drafted the changelog"), "{read}");

        // Host A can close host B's session over the peer bridge.
        let closed = close_session(&host_a, "other", &json!({"device": "Studio Mac", "id": moved_b.id})).await.unwrap();
        assert!(closed.contains("Closed"), "{closed}");
        assert!(host_b.db.thread(&moved_b.id).unwrap().closed_at.is_some());

        server_b.abort();
    }

    #[tokio::test]
    async fn list_models_includes_fresh_usage_and_pace_when_present() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let harnesses: Vec<crate::protocol::HarnessInfo> = serde_json::from_value(json!([
            {
                "harness": "claude", "name": "Claude Code", "enabled": true, "problem": null,
                "models": [{ "id": "claude-opus-4-6", "name": "Opus" }],
                "efforts": [], "permissions": [], "capabilities": [], "commands": []
            },
            {
                "harness": "codex", "name": "Codex", "enabled": true, "problem": null,
                "models": [{ "id": "gpt-6", "name": "GPT-6" }],
                "efforts": [], "permissions": [], "capabilities": [], "commands": []
            }
        ])).unwrap();
        *host.harnesses.lock().unwrap() = harnesses;
        host.set_settings(&[(
            "claude_models".into(),
            json!([{ "id": "claude-opus-4-6", "name": "Opus", "efforts": [] }]),
        )]).unwrap();
        let now = now_ms();
        let min = 60_000_i64;
        host.db.save_usage_window("claude", "five_hour", "5-hour", Some(45.0), Some(now + 240 * min), Some(300));
        host.db.save_usage_window("codex", "five_hour", "5-hour", Some(10.0), Some(now + 240 * min), Some(300));

        let text = model_lines(&host, "");
        assert!(text.contains("- claude:claude-opus-4-6"), "{text}");
        assert!(text.contains("Usage & pace:"), "{text}");
        assert!(text.contains("Claude Code (claude): 5-hour: 45% used"), "{text}");
        assert!(text.contains("+25 pts ahead"), "{text}");
        assert!(text.contains("Codex (codex): 5-hour: 10% used"), "{text}");
    }

    #[tokio::test]
    async fn list_models_shows_the_efforts_each_model_supports() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let harnesses: Vec<crate::protocol::HarnessInfo> = serde_json::from_value(json!([
            {
                "harness": "claude", "name": "Claude Code", "enabled": true, "problem": null,
                "models": [
                    { "id": "claude-opus-4-6", "name": "Opus" },
                    { "id": "claude-haiku-4-5", "name": "Haiku" },
                    { "id": "claude-mystery", "name": "Mystery" }
                ],
                "efforts": [], "permissions": [], "capabilities": [], "commands": []
            }
        ])).unwrap();
        *host.harnesses.lock().unwrap() = harnesses;
        host.set_settings(&[(
            "claude_models".into(),
            json!([
                { "id": "claude-opus-4-6", "name": "Opus", "efforts": ["low", "medium", "high"] },
                { "id": "claude-haiku-4-5", "name": "Haiku", "efforts": [] },
                { "id": "claude-mystery", "name": "Mystery" }
            ]),
        )]).unwrap();

        let text = model_lines(&host, "");
        assert!(text.contains("claude-opus-4-6 · Opus (Claude Code) · efforts: low, medium, high"), "{text}");
        assert!(text.contains("claude-haiku-4-5 · Haiku (Claude Code) · no effort control"), "{text}");
        let mystery = text.lines().find(|line| line.contains("claude-mystery")).unwrap();
        assert!(!mystery.contains("effort"), "undiscovered efforts print nothing: {mystery}");
    }
}
