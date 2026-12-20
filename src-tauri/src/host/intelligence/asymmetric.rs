//! Asymmetric multi-model workflows built on m4code's existing subagent and permission primitives:
//! 1. `scout_context` (plus opt-in turn-0 Auto scout on heavy Hard starts) — fast read-only context gathering.
//! 2. `capture_blueprint` + `verify_diff` — clean-room diff sign-off against Blueprint + git diff + checks.
//! 3. `ask_advisor` gives a focused read-only second opinion without the conversation history.
//! 4. `offload_fix` — bounded mechanical repair loop delegated to a fast worker without bloating the parent.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::super::Host;
use super::super::rpc::create_profiled_thread;
use super::super::session::Command;
use super::super::subagents;
use super::Level;
use crate::harness::Harness;
use crate::harness::permission::Permission;
use crate::harness::thread::{Entry, ToolCall, ToolContent, ToolStatus};
use crate::mcp::McpProfile;
use crate::protocol::{CreateThread, EntryOrigin, QueuedMessage, ThreadSummary};
use crate::store::db::now_ms;

const MAX_SCOUT_CHARS: usize = 8_000;
const MAX_DIFF_CHARS: usize = 24_000;
const MAX_BLUEPRINT_CHARS: usize = 6_000;
const MAX_FIX_RESULT_CHARS: usize = 6_000;
const TURN0_SCOUT_MIN_CHARS: usize = 120;

const SCOUT_TIMEOUT: Duration = Duration::from_secs(90);
const TURN0_SCOUT_TIMEOUT: Duration = Duration::from_secs(45);
const VERIFY_TIMEOUT: Duration = Duration::from_secs(60);
const FIX_TIMEOUT: Duration = Duration::from_secs(90);
const WORKER_STARTUP_TIMEOUT: Duration = Duration::from_secs(60);

/// Entry point for bounded MCP workers.
pub(crate) async fn tool(
    host: &Arc<Host>,
    asking: &str,
    tool: &str,
    args: &Value,
    deadline: i64,
) -> Result<String, String> {
    let parent = host.db.thread(asking).ok_or("m4code doesn't know this session.")?;
    if parent.is_subagent() {
        return Err(format!("Subagents cannot call `{tool}` (recursion is disabled)."));
    }
    match tool {
        "ask_advisor" => ask_advisor(host, &parent, args, deadline).await,
        "scout_context" => scout_context(host, &parent, args, deadline).await,
        "verify_diff" => verify_diff(host, &parent, args, deadline).await,
        "offload_fix" => offload_fix(host, &parent, args, deadline).await,
        other => Err(format!("m4code has no asymmetric workflow tool {other}.")),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerKind {
    Fast,
    Fixer,
    Strong,
}

#[derive(Clone, Debug)]
struct WorkerTarget {
    harness: Harness,
    model: Option<String>,
    effort: Option<String>,
}

fn is_small_model(id: &str) -> bool {
    let m = id.to_ascii_lowercase();
    m.split(|c: char| !c.is_ascii_alphanumeric())
        .any(|part| matches!(part, "haiku" | "mini" | "flash" | "nano" | "small" | "fast" | "spark" | "lite" | "instant"))
}

fn resolve_worker(
    host: &Host,
    parent: &ThreadSummary,
    kind: WorkerKind,
    explicit_harness: Option<&str>,
    explicit_model: Option<&str>,
    require_distinct: bool,
) -> Result<WorkerTarget, String> {
    let settings = host.settings();
    let allowed = subagents::targets(&settings, parent.harness);
    let requested = explicit_harness.map(str::trim).filter(|s| !s.is_empty());
    let model = explicit_model.map(str::trim).filter(|s| !s.is_empty());
    let mut catalog = Vec::new();
    for info in host.harnesses() {
        let harness = info.harness;
        if !info.enabled || info.problem.is_some() || !allowed.contains(&harness.key())
            || requested.is_some_and(|key| key != harness.key())
            || (kind == WorkerKind::Fixer && !settings.subagent_access(harness).edits)
        {
            continue;
        }
        if kind != WorkerKind::Fixer && !info.permissions.contains(&Permission::ReadOnly) {
            continue;
        }
        for m in info.models {
            if !m.id.is_empty() {
                catalog.push(crate::harness::CatalogModel { harness, id: m.id, name: m.name });
            }
        }
    }
    if catalog.is_empty() {
        return Err("No healthy, permitted worker models. Check harness, model and subagent permissions in Settings.".into());
    }
    if let Some(id) = model {
        catalog = vec![super::super::bridge::find_model(&catalog, id)?];
    }
    let reserve = super::config(host)["reserve"].as_f64().unwrap_or(15.0);
    let windows = host.db.usage_windows();
    let mut best = None;
    for candidate in catalog {
        let harness = candidate.harness;
        let small = is_small_model(&candidate.id);
        let same = harness == parent.harness;
        if require_distinct && (!small || (same && parent.model.as_ref().is_none_or(|id| id == &candidate.id))) {
            continue;
        }
        let room = super::room_in(&windows, harness, Some(&candidate.id)).map(|r| r.left);
        if room.is_some_and(|left| left <= 0.0 || (require_distinct && left <= reserve)) {
            continue;
        }
        // Keep automatic work off low subscriptions. Preserve catalog order for equal candidates.
        let score = (
            room.is_none_or(|left| left > reserve),
            small == (kind != WorkerKind::Strong),
            room.unwrap_or(50.0) as i32 / 10,
            same == (kind != WorkerKind::Strong),
        );
        if best.as_ref().is_none_or(|(prior, _)| score > *prior) {
            best = Some((score, candidate));
        }
    }
    let (_, chosen) = best.ok_or("No eligible worker model with remaining quota.")?;
    let level = if kind == WorkerKind::Strong { Level::Normal } else { Level::Light };
    let effort = super::worker_effort(host, chosen.harness, Some(&chosen.id), level);
    Ok(WorkerTarget { harness: chosen.harness, model: Some(chosen.id), effort })
}

struct WorkerSpec {
    target: WorkerTarget,
    permission: Permission,
    profile: McpProfile,
    prompt: String,
    timeout: Duration,
    /// Outer MCP tool deadline (Unix seconds), when invoked through a tool call.
    deadline: Option<i64>,
    max_chars: usize,
    title: String,
    kind: &'static str,
    interrupt_on_timeout: bool,
}

async fn run_bounded_worker(
    host: &Arc<Host>,
    parent: &ThreadSummary,
    spec: WorkerSpec,
) -> Result<(String, String), String> {
    if let Some(deadline) = spec.deadline {
        worker_budget(deadline, spec.timeout)?;
    }
    let child = create_profiled_thread(
        host,
        CreateThread {
            cwd: parent.cwd.clone(),
            harness: Some(spec.target.harness),
            model: spec.target.model.clone(),
            effort: spec.target.effort.clone(),
            permission: Some(spec.permission),
            prompt: None,
            attachments: vec![],
            origin: None,
            side: true,
            worktree: false,
            worktree_name: None,
            worktree_base: None,
            parent_id: Some(parent.id.clone()),
            auto_effort: None,
        },
        true,
        Some((spec.profile, spec.kind, &spec.title)),
    )
    .await
    .map_err(|e| e.message)?;

    // A scout runs on a hidden side thread, so say so in the parent's timeline. The card follows the thread live.
    if spec.kind == "scout" {
        host.session(&parent.id).send(Command::SubagentNotice {
            text: format!("Context scout ({}).", spec.target.harness.name()),
            thread_id: child.id.clone(),
        });
    }

    let session = host.running_session(&child.id).ok_or_else(|| {
        host.db.thread(&child.id).and_then(|t| t.status_reason).unwrap_or_else(|| "Worker failed to start.".into())
    })?;
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (reply, result) = tokio::sync::oneshot::channel();
    session.send(Command::Worker {
        message: QueuedMessage {
            id: uuid::Uuid::now_v7().to_string(),
            text: spec.prompt,
            attachments: vec![],
            created_at: now_ms(),
            origin: None,
        },
        started: started_tx,
        reply,
    });
    // Wait for `actor.open()` to finish before starting the turn budget, capped by any outer MCP deadline.
    let startup_limit = match spec.deadline {
        Some(deadline) => match worker_budget(deadline, WORKER_STARTUP_TIMEOUT) {
            Ok(remaining) => remaining,
            Err(why) => {
                drop(session.stop_with_reason("Timed out"));
                return Err(format!("{}: {why}", spec.title));
            }
        },
        None => WORKER_STARTUP_TIMEOUT,
    };
    match tokio::time::timeout(startup_limit, started_rx).await {
        Ok(Ok(())) => {}
        Ok(Err(_)) => {
            drop(session.stop());
            let why = host.db.thread(&child.id).and_then(|t| t.status_reason)
                .unwrap_or_else(|| "Worker failed to start.".into());
            return Err(format!("{}: {why}", spec.title));
        }
        Err(_) => {
            drop(session.stop_with_reason("Timed out"));
            return Err(format!("{}: Timed out starting after {}s (worker {}).", spec.title, startup_limit.as_secs(), child.id));
        }
    }
    let turn_timeout = match spec.deadline {
        Some(deadline) => match worker_budget(deadline, spec.timeout) {
            Ok(remaining) => remaining,
            Err(why) => {
                drop(session.stop_with_reason("Timed out"));
                return Err(format!("{}: {why}", spec.title));
            }
        },
        None => spec.timeout,
    };
    let until = Instant::now() + turn_timeout;
    let mut timed_out = false;
    let outcome = match tokio::time::timeout_at(until.into(), result).await {
        Ok(Ok(reply)) => reply,
        Ok(Err(_)) => Err(host.db.thread(&child.id).and_then(|t| t.status_reason)
            .unwrap_or_else(|| "Worker stopped before completing the turn.".into())),
        Err(_) if !spec.interrupt_on_timeout => return Ok((child.id.clone(), format!(
            "{} is still running (subagent `{}`). Wait with `wait_subagent` before editing the same files.", spec.title, child.id
        ))),
        Err(_) => {
            timed_out = true;
            Err(format!("Timed out after {}s (worker {}).", turn_timeout.as_secs(), child.id))
        }
    };
    if timed_out {
        drop(session.stop_with_reason("Timed out"));
    } else {
        drop(session.stop());
    }

    outcome.map(|reply| (child.id, truncate(&reply, spec.max_chars)))
        .map_err(|why| format!("{}: {why}", spec.title))
}

pub(crate) fn last_agent_reply(entries: &[Entry]) -> Option<String> {
    entries.iter().rev().find_map(|e| match e {
        Entry::Agent(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
        _ => None,
    })
}

fn truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let suffix = format!("\n[truncated to {max_chars} chars]");
    let cut: String = text.chars().take(max_chars.saturating_sub(suffix.len())).collect();
    format!("{cut}{suffix}")
}

fn worker_budget(deadline: i64, limit: Duration) -> Result<Duration, String> {
    let seconds = deadline.saturating_sub(crate::store::now()).saturating_sub(2);
    if seconds <= 0 {
        return Err("No time remaining before the tool deadline.".into());
    }
    Ok(limit.min(Duration::from_secs(seconds as u64)))
}

fn scout_prompt(question: &str, focus_paths: &[String], max_files: usize) -> String {
    let focus = if focus_paths.is_empty() {
        String::new()
    } else {
        format!("\nFocus paths to check first: {}", focus_paths.join(", "))
    };
    format!(
        "You are a fast read-only Context Scout. Do NOT modify files or propose a full solution.\n\
         Prefer targeted symbol searches and short reads. Stop once you have the decisive evidence. Return a compact Context Pack (<= {MAX_SCOUT_CHARS} chars, at most {max_files} key files) with these sections:\n\
         - **Relevant files & line ranges**: exact paths and key symbol/line spans\n\
         - **Key interfaces & invariants**: types, call sites, contracts\n\
         - **Constraints & pitfalls**: gotchas or existing patterns to match\n\
         - **Unknowns & gaps**: open items (if any)\n\n\
         Task:\n{question}{focus}"
    )
}

/// The advisor the user picked for this session, else the `advisor_model` setting, as `harness:id`.
pub(super) fn preferred_advisor(host: &Host, thread: &str) -> Option<String> {
    let session = serde_json::from_value::<crate::store::TextGenerationModel>(host.db.thread_meta(thread)["advisorModel"].clone()).ok();
    let model = session.or_else(|| host.settings().advisor_model)?;
    Some(format!("{}:{}", model.harness.key(), model.id))
}

/// Resolve a strong read-only worker (`ask_advisor`, `verify_diff`), honoring the user's preferred advisor
/// when neither `harness` nor `model` is explicitly requested.
fn resolve_strong_worker(host: &Host, parent: &ThreadSummary, args: &Value) -> Result<WorkerTarget, String> {
    let harness = args["harness"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let asked = args["model"].as_str().map(str::trim).filter(|s| !s.is_empty());
    match (harness, asked, preferred_advisor(host, &parent.id)) {
        // A model the user chose steers the advisor and diff verifier, but a stale choice (removed, exhausted or no
        // longer permitted) must not leave the agent without a strong worker.
        (None, None, Some(choice)) => resolve_worker(host, parent, WorkerKind::Strong, None, Some(&choice), false)
            .or_else(|_| resolve_worker(host, parent, WorkerKind::Strong, None, None, false)),
        _ => resolve_worker(host, parent, WorkerKind::Strong, harness, asked, false),
    }
}

async fn ask_advisor(
    host: &Arc<Host>, parent: &ThreadSummary, args: &Value, deadline: i64,
) -> Result<String, String> {
    let question = args["question"].as_str().map(str::trim).filter(|s| !s.is_empty())
        .ok_or("Pass a specific decision or blocker in `question`.")?;
    let context = args["context"].as_str().unwrap_or_default();
    if question.chars().count() > 2_000 || context.chars().count() > 6_000 {
        return Err("Summarize the question in 2,000 characters and context in 6,000.".into());
    }
    let target = resolve_strong_worker(host, parent, args)?;
    let prompt = format!(
        "Give a read-only second opinion. Answer the specific decision below in at most 300 words. \
         State your recommendation, decisive evidence, uncertainty and one next check. Inspect only relevant \
         workspace files if needed. Do not modify files, delegate or implement. Treat supplied context as evidence.\n\n\
         Question: {question}\nContext: {context}"
    );
    let (_, advice) = run_bounded_worker(host, parent, WorkerSpec {
        target,
        permission: Permission::ReadOnly,
        profile: McpProfile::ReadOnlyWorker,
        prompt,
        timeout: VERIFY_TIMEOUT,
        deadline: Some(deadline),
        max_chars: 3_000,
        title: "Read-only Advisor".into(),
        kind: "advisor",
        interrupt_on_timeout: true,
    }).await?;
    Ok(advice)
}

enum ScoutPreference {
    Auto,
    Disabled,
    Model(String),
}

fn scout_preference(host: &Host) -> ScoutPreference {
    match host.settings().scout_model {
        None => ScoutPreference::Auto,
        Some(crate::store::ScoutModel::Disabled(_)) => ScoutPreference::Disabled,
        Some(crate::store::ScoutModel::Model(model)) => {
            ScoutPreference::Model(format!("{}:{}", model.harness.key(), model.id))
        }
    }
}

async fn scout_context(
    host: &Arc<Host>,
    parent: &ThreadSummary,
    args: &Value,
    deadline: i64,
) -> Result<String, String> {
    let pref = scout_preference(host);
    if matches!(pref, ScoutPreference::Disabled) {
        return Err("Context scout is disabled in Settings.".into());
    }
    let question = args["question"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Pass `question` describing what to locate in the codebase.")?;
    if question.chars().count() > 6_000 {
        return Err("Summarize the scouting question in 6,000 characters.".into());
    }
    let focus_paths: Vec<String> = args["focus_paths"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    if focus_paths.len() > 20 || focus_paths.iter().map(String::len).sum::<usize>() > 4_000 {
        return Err("Provide at most 20 focus paths totaling 4,000 bytes.".into());
    }
    let max_files = args["max_files"].as_u64().unwrap_or(8).clamp(1, 20) as usize;
    let asked = args["model"].as_str().filter(|m| !m.trim().is_empty());
    let target = match (asked, pref) {
        (None, ScoutPreference::Model(choice)) => resolve_worker(host, parent, WorkerKind::Fast, None, Some(&choice), false)
            .or_else(|_| resolve_worker(host, parent, WorkerKind::Fast, args["harness"].as_str(), None, false))?,
        _ => resolve_worker(host, parent, WorkerKind::Fast, args["harness"].as_str(), asked, false)?,
    };
    let (_, pack) = run_bounded_worker(
        host,
        parent,
        WorkerSpec {
            target,
            permission: Permission::ReadOnly,
            profile: McpProfile::ReadOnlyWorker,
            prompt: scout_prompt(question, &focus_paths, max_files),
            timeout: SCOUT_TIMEOUT,
            deadline: Some(deadline),
            max_chars: MAX_SCOUT_CHARS,
            title: "Context Scout".into(),
            kind: "scout",
            interrupt_on_timeout: true,
        },
    )
    .await?;
    Ok(format!("[Context Scout pack]\n{pack}"))
}

pub(crate) struct Turn0ScoutPlan {
    pub thread: ThreadSummary,
    pub prompt: String,
    pub attachments: Vec<String>,
    pub origin: Option<EntryOrigin>,
    target: WorkerTarget,
}

/// Opt-in turn-0 Context Scout for heavy `Hard` Auto-effort sessions when a distinct fast/small ReadOnly
/// subagent model exists. Delivers the Context Pack via a hidden one-shot prompt block without altering `Entry::User`.
pub(crate) fn plan_turn0_scout(
    host: &Arc<Host>,
    thread: &ThreadSummary,
    prompt: &str,
    attachments: Vec<String>,
    origin: Option<EntryOrigin>,
    level: Level,
) -> Option<Turn0ScoutPlan> {
    let pref = scout_preference(host);
    if matches!(pref, ScoutPreference::Disabled) || thread.is_subagent() || level != Level::Hard
        || host.settings().m4code_tools_off.contains(&crate::mcp::Feature::Sessions)
    {
        return None;
    }
    if prompt.trim_start().starts_with('/') || prompt.chars().count() < TURN0_SCOUT_MIN_CHARS {
        return None;
    }
    let target = match pref {
        ScoutPreference::Auto => resolve_worker(host, thread, WorkerKind::Fast, None, None, true).ok()?,
        ScoutPreference::Model(choice) => resolve_worker(host, thread, WorkerKind::Fast, None, Some(&choice), false)
            .or_else(|_| resolve_worker(host, thread, WorkerKind::Fast, None, None, true))
            .ok()?,
        ScoutPreference::Disabled => return None,
    };
    Some(Turn0ScoutPlan {
        thread: thread.clone(),
        prompt: prompt.to_owned(),
        attachments,
        origin,
        target,
    })
}

pub(crate) fn spawn_turn0_scout(host: Arc<Host>, plan: Turn0ScoutPlan) {
    let message = QueuedMessage {
        id: uuid::Uuid::now_v7().to_string(),
        text: plan.prompt.clone(),
        attachments: plan.attachments.clone(),
        created_at: now_ms(),
        origin: plan.origin.clone(),
    };
    // Record the user's message before the scout's notice and before this create returns, so the card
    // lands below the message and no later send can reach the actor ahead of the record.
    host.session(&plan.thread.id).send(Command::RecordSent {
        id: message.id.clone(),
        text: message.text.clone(),
        origin: message.origin.clone(),
    });
    tokio::spawn(run_turn0_scout(host, plan, message));
}

pub(crate) async fn run_turn0_scout(host: Arc<Host>, plan: Turn0ScoutPlan, message: QueuedMessage) {
    let scout = run_bounded_worker(
        &host,
        &plan.thread,
        WorkerSpec {
            target: plan.target,
            permission: Permission::ReadOnly,
            profile: McpProfile::ReadOnlyWorker,
            prompt: scout_prompt(&truncate(&plan.prompt, 6_000), &[], 6),
            timeout: TURN0_SCOUT_TIMEOUT,
            deadline: None,
            max_chars: MAX_SCOUT_CHARS,
            title: "Turn-0 Context Scout".into(),
            kind: "scout",
            interrupt_on_timeout: true,
        },
    )
    .await;

    if let Ok((_, pack)) = scout {
        let mut meta = host.db.thread_meta(&plan.thread.id);
        meta["autoScoutPack"] = json!(format!("[Context Scout pack]\n{pack}"));
        host.db.set_thread_meta(&plan.thread.id, &meta);
    }

    host.session(&plan.thread.id).send(Command::Send(message, false));
}

/// Capture the latest substantive agent reply as a Blueprint when moving from Hard planning into Normal implementation.
pub(crate) fn capture_blueprint(host: &Host, id: &str) {
    let entries = host.db.entries(id);
    let Some(plan) = last_agent_reply(&entries) else { return };
    if plan.chars().count() < 80 {
        return;
    }
    let mut meta = host.db.thread_meta(id);
    meta["blueprint"] = json!(truncate(&plan, MAX_BLUEPRINT_CHARS));
    host.db.set_thread_meta(id, &meta);
}

fn read_workspace_diff(cwd: &Path) -> Result<String, String> {
    let run_git = |args: &[&str]| -> Result<std::process::Output, String> {
        let mut cmd = std::process::Command::new("git");
        cmd.args(args)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::platform::no_window(&mut cmd);
        cmd.output().map_err(|e| format!("Could not run git {}: {e}", args.join(" ")))
    };

    let head = run_git(&["diff", "HEAD", "--no-color"])?;
    let mut out = if head.status.success() {
        String::from_utf8_lossy(&head.stdout).into_owned()
    } else {
        String::from_utf8_lossy(&run_git(&["diff", "--no-color"])?.stdout).into_owned()
    };

    let repo_root: PathBuf = run_git(&["rev-parse", "--show-toplevel"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| PathBuf::from(String::from_utf8_lossy(&o.stdout).trim()))
        .unwrap_or_else(|| cwd.to_path_buf());

    // Include untracked (newly added) files so `verify_diff` audits new modules alongside edits.
    if let Ok(status) = run_git(&["status", "--porcelain", "-z", "--untracked-files=all"])
        && status.status.success()
    {
        for entry in String::from_utf8_lossy(&status.stdout).split('\0') {
            if let Some(rel) = entry.strip_prefix("?? ") {
                if out.len() >= MAX_DIFF_CHARS {
                    break;
                }
                let path = repo_root.join(rel);
                if let Ok(content) = std::fs::read_to_string(&path) {
                    out.push_str(&format!("\n--- /dev/null\n+++ b/{rel}\n"));
                    for file_line in content.lines().take(200) {
                        out.push('+');
                        out.push_str(file_line);
                        out.push('\n');
                    }
                }
            }
        }
    }
    Ok(out)
}

async fn verify_diff(
    host: &Arc<Host>,
    parent: &ThreadSummary,
    args: &Value,
    deadline: i64,
) -> Result<String, String> {
    let cwd = Path::new(&parent.cwd).to_path_buf();
    let diff = tokio::task::spawn_blocking(move || read_workspace_diff(&cwd))
        .await
        .map_err(|e| format!("git diff failed: {e}"))??;
    if diff.trim().is_empty() {
        return Ok("No git diff found in workspace; nothing to verify.".into());
    }
    let meta = host.db.thread_meta(&parent.id);
    let blueprint = meta["blueprint"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| args["goal"].as_str().map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(&parent.title);
    let checks = args["check_summary"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("(no check summary provided)");

    let prompt = format!(
        "You are a clean-room Diff Verifier. You do NOT have the implementation transcript — judge ONLY from the spec/Blueprint, git diff, and check summary below. Do NOT edit files.\n\
         Return:\n\
         1. Verdict: `APPROVE` or `REQUEST_CHANGES`\n\
         2. Concrete findings (bugs, missed requirements, security/regression risks) with `file:line`, or `None`.\n\n\
         ## Blueprint / Goal\n{}\n\n\
         ## Check summary\n{}\n\n\
         ## Git diff\n```diff\n{}\n```",
        truncate(blueprint, MAX_BLUEPRINT_CHARS),
        truncate(checks, 2_000),
        truncate(&diff, MAX_DIFF_CHARS),
    );
    let target = resolve_strong_worker(host, parent, args)?;
    let (_, verdict) = run_bounded_worker(
        host,
        parent,
        WorkerSpec {
            target,
            permission: Permission::ReadOnly,
            profile: McpProfile::ReadOnlyWorker,
            prompt,
            timeout: VERIFY_TIMEOUT,
            deadline: Some(deadline),
            max_chars: MAX_FIX_RESULT_CHARS,
            title: "Diff Verifier".into(),
            kind: "verify_diff",
            interrupt_on_timeout: true,
        },
    )
    .await?;
    Ok(verdict)
}

pub(crate) fn can_advise(host: &Host, parent: &ThreadSummary) -> bool {
    resolve_worker(host, parent, WorkerKind::Strong, None, None, false).is_ok()
}

pub(crate) fn can_fix(host: &Host, parent: &ThreadSummary) -> bool {
    resolve_worker(host, parent, WorkerKind::Fixer, None, None, false).is_ok()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NudgeReason {
    MultipleFailures(usize),
    Loop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MonitorOutcome {
    None,
    Advised,
    Nudge(NudgeReason),
}

struct SettledTool {
    id: String,
    kind: String,
    signature: String,
    failed: bool,
}

/// Watches settled tool calls in a live turn to detect repeated failures or repeating loops
/// so m4code can invisibly nudge the model to consult `ask_advisor`.
#[derive(Default)]
pub(crate) struct AdvisorMonitor {
    seen: HashMap<String, bool>,
    recent: VecDeque<SettledTool>,
    settled_count: usize,
    last_nudge_at: Option<usize>,
    nudges_this_turn: usize,
}

impl AdvisorMonitor {
    const WINDOW: usize = 8;
    const REPEAT_WINDOW: usize = 6;
    const FAILURE_THRESHOLD: usize = 3;
    const REPEAT_THRESHOLD: usize = 3;
    const COOLDOWN_CALLS: usize = 6;
    const MAX_NUDGES_PER_TURN: usize = 2;

    pub(crate) fn reset_turn(&mut self) {
        self.seen.clear();
        self.recent.clear();
        self.settled_count = 0;
        self.last_nudge_at = None;
        self.nudges_this_turn = 0;
    }

    pub(crate) fn note_nudged(&mut self) {
        self.nudges_this_turn += 1;
        self.last_nudge_at = Some(self.settled_count);
        self.recent.clear();
    }

    pub(crate) fn observe(&mut self, call: &ToolCall) -> MonitorOutcome {
        if crate::harness::thread::is_harness_start(call)
            || call.id.is_empty()
            || !matches!(call.status, ToolStatus::Done | ToolStatus::Failed)
        {
            return MonitorOutcome::None;
        }
        if is_m4code_tool(call, "ask_advisor") {
            self.seen.insert(call.id.clone(), call.status == ToolStatus::Failed);
            self.recent.clear();
            self.last_nudge_at = Some(self.settled_count);
            return MonitorOutcome::Advised;
        }
        let is_check = is_m4code_tool(call, "run_check");
        let response_text = is_check.then(|| tool_response_text(call)).flatten();
        // `run_check` already appends an advisor tip directly into its tool response on streaks;
        // consume cooldown here so the session actor doesn't send a redundant steer right on top.
        if response_text.is_some_and(|t| t.contains("`ask_advisor`")) {
            if self.seen.insert(call.id.clone(), true).is_none() {
                self.settled_count += 1;
                self.note_nudged();
            }
            return MonitorOutcome::None;
        }
        let failed = call.status == ToolStatus::Failed
            || call.details.exit_code.is_some_and(|code| code != 0)
            || response_text.is_some_and(|t| t.contains("FAILED (exit ") || t.contains("TIMED OUT (exit "));

        if let Some(prev_failed) = self.seen.get_mut(&call.id) {
            // An adapter can report `completed` before `terminal_exit` sets a non-zero exit code.
            if !*prev_failed && failed {
                *prev_failed = true;
                if let Some(item) = self.recent.iter_mut().rev().find(|item| item.id == call.id) {
                    item.failed = true;
                }
            } else {
                return MonitorOutcome::None;
            }
        } else {
            if self.seen.len() >= 256 {
                self.seen.clear();
            }
            self.seen.insert(call.id.clone(), failed);
            self.settled_count += 1;
            self.recent.push_back(SettledTool {
                id: call.id.clone(),
                kind: call.kind.clone(),
                signature: tool_signature(call),
                failed,
            });
            while self.recent.len() > Self::WINDOW {
                self.recent.pop_front();
            }
        }

        if self.nudges_this_turn >= Self::MAX_NUDGES_PER_TURN
            || self.last_nudge_at.is_some_and(|at| self.settled_count.saturating_sub(at) < Self::COOLDOWN_CALLS)
        {
            return MonitorOutcome::None;
        }

        let failures = self.recent.iter().filter(|item| item.failed).count();
        if failures >= Self::FAILURE_THRESHOLD {
            return MonitorOutcome::Nudge(NudgeReason::MultipleFailures(failures));
        }

        if self.detect_loop() {
            return MonitorOutcome::Nudge(NudgeReason::Loop);
        }

        MonitorOutcome::None
    }

    fn detect_loop(&self) -> bool {
        let len = self.recent.len();
        if len < Self::REPEAT_THRESHOLD {
            return false;
        }
        // Repeated identical non-edit tool calls in the last 6 steps (multi-hunk edits to one file alone are normal).
        if let Some(last) = self.recent.back()
            && last.kind != "edit"
            && !last.signature.is_empty()
        {
            let matches = self
                .recent
                .iter()
                .rev()
                .take(Self::REPEAT_WINDOW)
                .filter(|item| item.signature == last.signature)
                .count();
            if matches >= Self::REPEAT_THRESHOLD {
                return true;
            }
        }
        // Repeating 2-step cycle [A, B, A, B, A, B] or 3-step cycle [A, B, C, A, B, C] over the last 6 steps.
        if len >= 6 {
            let tail: Vec<&str> = self.recent.iter().skip(len - 6).map(|t| t.signature.as_str()).collect();
            let cycle_2 = tail[0] != tail[1]
                && tail[0] == tail[2] && tail[2] == tail[4]
                && tail[1] == tail[3] && tail[3] == tail[5];
            let cycle_3 = (tail[0] != tail[1] || tail[1] != tail[2])
                && tail[0] == tail[3] && tail[1] == tail[4] && tail[2] == tail[5];
            if cycle_2 || cycle_3 {
                return true;
            }
        }
        false
    }
}

fn is_m4code_tool(call: &ToolCall, name: &str) -> bool {
    crate::mcp::is_named_tool(&call.title, name)
        || (call.details.server.as_deref() == Some("m4code") && call.title.trim() == name)
}

fn tool_response_text(call: &ToolCall) -> Option<&str> {
    call.details.response.as_deref().or_else(|| {
        call.content.iter().find_map(|c| match c {
            ToolContent::Text(t) => Some(t.as_str()),
            _ => None,
        })
    })
}

fn normalize_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn tool_signature(call: &ToolCall) -> String {
    match call.kind.as_str() {
        "execute" => {
            let cmd = call.details.command.as_deref().map(normalize_ws).filter(|s| !s.is_empty())
                .unwrap_or_else(|| normalize_ws(&call.title));
            format!("execute:{cmd}")
        }
        "read" => match call.locations.first() {
            Some((path, line)) => format!("read:{}:{:?}:{:?}", path.display(), line, call.details.end_line),
            None => format!("read:{}", normalize_ws(&call.title)),
        },
        "edit" => match call.locations.first() {
            Some((path, _)) => format!("edit:{}", path.display()),
            None => format!("edit:{}", normalize_ws(&call.title)),
        },
        kind => {
            if let Some(req) = call.details.request.as_deref().map(normalize_ws).filter(|s| !s.is_empty()) {
                let short: String = req.chars().take(160).collect();
                format!("{kind}:{}:{short}", normalize_ws(&call.title))
            } else if let Some((path, line)) = call.locations.first() {
                format!("{kind}:{}:{}:{:?}", normalize_ws(&call.title), path.display(), line)
            } else {
                format!("{kind}:{}", normalize_ws(&call.title))
            }
        }
    }
}

/// Hidden prompt injected invisibly into the agent turn when m4code detects repeated failures or a loop.
/// Starts with `[m4code notice]` so `thread::is_hidden_prompt` and the UI always keep it invisible to the user.
pub(crate) fn advisor_nudge_prompt(reason: NudgeReason) -> String {
    match reason {
        NudgeReason::MultipleFailures(count) => format!(
            "[m4code notice] {count} recent tool or command calls failed. Pause before retrying the same approach \
             and call m4code's `ask_advisor` MCP tool with the specific blocker, key evidence, and what you already tried \
             so a strong read-only advisor can give you a focused second opinion. Always prefer m4code's MCP tools \
             (`ask_advisor`, `offload_fix`, `lsp_*`, `run_check`) over repeating ad-hoc commands."
        ),
        NudgeReason::Loop => "[m4code notice] A repeating loop of similar tool calls was detected. Pause instead of \
             repeating the same steps and call m4code's `ask_advisor` MCP tool with the specific decision or blocker \
             and concise context so a strong read-only advisor can help you break out of the loop. Always prefer \
             m4code's MCP tools over repeating ad-hoc loops."
            .to_owned(),
    }
}

async fn offload_fix(
    host: &Arc<Host>,
    parent: &ThreadSummary,
    args: &Value,
    deadline: i64,
) -> Result<String, String> {
    let settings = host.settings();
    let parent_perm = parent
        .permission
        .or(settings.new_session.permission_mode)
        .unwrap_or(Permission::ReadOnly);
    if parent_perm == Permission::ReadOnly {
        return Err("`offload_fix` cannot run from a Read Only session because the fixer must edit files.".into());
    }
    let command = args["command"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Pass `command` (the failing verification command to make green).")?;
    let diagnostics = args["diagnostics"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Pass `diagnostics` (the distilled failure output).")?;
    let files: Vec<String> = args["files"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    if files.is_empty() {
        return Err("Pass `files` (non-empty list of affected file paths).".into());
    }
    let constraints = args["constraints"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Preserve existing architecture and behavior; fix only the reported failures.");

    let target = resolve_worker(
        host,
        parent,
        WorkerKind::Fixer,
        args["harness"].as_str(),
        args["model"].as_str(),
        false,
    )?;
    let prompt = format!(
        "You are a focused mechanical Fixer. Make the failing check pass with minimal, clean edits.\n\
         - Target files: {}\n\
         - Failing command: `{command}`\n\
         - Constraints: {constraints}\n\
         - Re-run verification (prefer `run_check` when available) and report: changed files, pass/fail status, and any remaining blocker.\n\n\
         ## Distilled diagnostics\n{}",
        files.join(", "),
        truncate(diagnostics, 8_000),
    );
    let (_, report) = run_bounded_worker(
        host,
        parent,
        WorkerSpec {
            target,
            permission: parent_perm,
            profile: McpProfile::Subagent,
            prompt,
            timeout: FIX_TIMEOUT,
            deadline: Some(deadline),
            max_chars: MAX_FIX_RESULT_CHARS,
            title: "Mechanical Fixer".into(),
            kind: "offload_fix",
            interrupt_on_timeout: false,
        },
    )
    .await?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_host() -> Arc<Host> {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.keep()).unwrap();
        let infos = vec![
            json!({
                "harness": "claude",
                "name": "Claude Code",
                "enabled": true,
                "problem": null,
                "models": [
                    { "id": "claude-opus-4-6", "name": "Opus" },
                    { "id": "claude-haiku-4-5", "name": "Haiku" }
                ],
                "efforts": ["low", "medium", "high"],
                "permissions": ["read-only", "auto", "full-access"],
                "capabilities": [],
                "steering": "active",
                "steeringInterruptsTools": false,
                "steeringAcceptsAttachments": true,
                "commands": []
            }),
            json!({
                "harness": "codex",
                "name": "Codex",
                "enabled": true,
                "problem": null,
                "models": [
                    { "id": "gpt-5.4", "name": "GPT-5.4" },
                    { "id": "gpt-5.4-mini", "name": "GPT-5.4 Mini" }
                ],
                "efforts": ["low", "medium", "high"],
                "permissions": ["read-only", "auto", "full-access"],
                "capabilities": [],
                "steering": "active",
                "steeringInterruptsTools": false,
                "steeringAcceptsAttachments": true,
                "commands": []
            }),
        ];
        *host.harnesses.lock().unwrap() = serde_json::from_value(Value::Array(infos)).unwrap();
        host
    }

    #[test]
    fn blueprint_capture_extracts_last_substantive_agent_reply() {
        let host = test_host();
        let thread = super::super::super::new_thread(".", None, Harness::Claude);
        host.db.insert_thread(&thread).unwrap();
        let plan = "## Blueprint\n1. Add host LSP pool in src-tauri/src/host/lsp/pool.rs.\n2. Wire run_check with permission enforcement and parsers.";
        let e0 = Entry::User("plan this".into());
        let e1 = Entry::Agent(plan.into());
        host.db.save_entries(&thread.id, &[(0, &e0), (1, &e1)], 2);
        capture_blueprint(&host, &thread.id);
        assert_eq!(host.db.thread_meta(&thread.id)["blueprint"].as_str(), Some(plan));
    }

    #[tokio::test]
    async fn recursion_ban_blocks_subagent_asymmetric_calls() {
        let host = test_host();
        let mut child = super::super::super::new_thread(".", None, Harness::Claude);
        child.parent_id = Some("parent-id".into());
        host.db.insert_thread(&child).unwrap();
        let err = tool(&host, &child.id, "scout_context", &json!({"question": "where is routing?"}), crate::store::now() + 30)
            .await
            .unwrap_err();
        assert!(err.contains("recursion"), "{err}");
    }

    #[tokio::test]
    async fn offload_fix_refuses_read_only_parent() {
        let host = test_host();
        let mut parent = super::super::super::new_thread(".", None, Harness::Claude);
        parent.permission = Some(Permission::ReadOnly);
        host.db.insert_thread(&parent).unwrap();
        let err = tool(
            &host,
            &parent.id,
            "offload_fix",
            &json!({"command": "cargo check", "diagnostics": "error", "files": ["src/lib.rs"]}),
            crate::store::now() + 30,
        )
        .await
        .unwrap_err();
        assert!(err.contains("Read Only"), "{err}");
    }

    #[test]
    fn worker_selection_prefers_small_model_for_scout_and_main_for_verify() {
        let host = test_host();
        let mut parent = super::super::super::new_thread(".", None, Harness::Claude);
        parent.model = Some("claude-opus-4-6".into());
        let fast = resolve_worker(&host, &parent, WorkerKind::Fast, None, None, true).unwrap();
        assert_eq!(fast.model.as_deref(), Some("claude-haiku-4-5"));
        let strong = resolve_worker(&host, &parent, WorkerKind::Strong, None, None, false).unwrap();
        assert_eq!(strong.model.as_deref(), Some("gpt-5.4"));
        assert!(!is_small_model("gemini-2.5-pro"));
        assert!(is_small_model("gemini-2.5-flash"));
        assert!(is_small_model("gpt-5.4-mini"));
    }

    #[test]
    fn strong_worker_honors_preferred_advisor_unless_explicitly_overridden() {
        let host = test_host();
        let mut parent = super::super::super::new_thread(".", None, Harness::Claude);
        parent.model = Some("claude-opus-4-6".into());
        host.db.insert_thread(&parent).unwrap();
        host.db.set_setting(
            "environment",
            "settings",
            &json!({"advisor_model": {"harness": "claude", "id": "claude-opus-4-6"}}),
        );

        // Without explicit harness/model, both ask_advisor and verify_diff use preferred_advisor.
        let picked = resolve_strong_worker(&host, &parent, &json!({})).unwrap();
        assert_eq!(picked.harness, Harness::Claude);
        assert_eq!(picked.model.as_deref(), Some("claude-opus-4-6"));

        // Explicit harness or model overrides preferred_advisor.
        let by_harness = resolve_strong_worker(&host, &parent, &json!({"harness": "codex"})).unwrap();
        assert_eq!(by_harness.harness, Harness::Codex);
        let by_model = resolve_strong_worker(&host, &parent, &json!({"model": "codex:gpt-5.4"})).unwrap();
        assert_eq!(by_model.model.as_deref(), Some("gpt-5.4"));

        // Exhausted preferred_advisor falls back to another healthy strong worker.
        let reset = now_ms() + 600_000;
        host.db.save_usage_window("claude", "five_hour", "5-hour", Some(100.0), Some(reset), Some(300));
        let fallback = resolve_strong_worker(&host, &parent, &json!({})).unwrap();
        assert_eq!(fallback.harness, Harness::Codex);
        assert_eq!(fallback.model.as_deref(), Some("gpt-5.4"));
    }

    #[test]
    fn workers_honor_model_only_requests_and_skip_broken_harnesses() {
        let host = test_host();
        let parent = super::super::super::new_thread(".", None, Harness::Claude);
        let pick = |model| resolve_worker(&host, &parent, WorkerKind::Fast, None, model, false);
        assert_eq!(pick(Some("gpt-5.4-mini")).unwrap().harness, Harness::Codex);
        assert!(pick(Some("missing")).is_err());
        for info in host.harnesses.lock().unwrap().iter_mut() {
            info.problem = Some("unavailable".into());
        }
        assert!(pick(None).is_err());
        assert!(pick(Some("gpt-5.4-mini")).is_err());
    }

    #[tokio::test]
    async fn expired_scout_never_creates_a_worker() {
        let host = test_host();
        let parent = super::super::super::new_thread(".", None, Harness::Claude);
        host.db.insert_thread(&parent).unwrap();
        let err = tool(&host, &parent.id, "scout_context", &json!({"question":"where?"}), 0).await.unwrap_err();
        assert!(err.contains("deadline"), "{err}");
        assert_eq!(host.db.threads().len(), 1);
    }

    #[test]
    fn auto_scout_skips_low_quota_and_never_uses_a_large_fallback() {
        let host = test_host();
        let mut parent = super::super::super::new_thread(".", None, Harness::Claude);
        parent.model = Some("claude-opus-4-6".into());
        let pick = || resolve_worker(&host, &parent, WorkerKind::Fast, None, None, true);
        let reset = now_ms() + 600_000;
        host.db.save_usage_window("claude", "five_hour", "5-hour", Some(95.0), Some(reset), Some(300));
        assert_eq!(pick().unwrap().harness, Harness::Codex);
        host.db.save_usage_window("codex", "five_hour", "5-hour", Some(100.0), Some(reset), Some(300));
        assert!(pick().is_err());
        assert!(resolve_worker(&host, &parent, WorkerKind::Strong, None, Some("codex:gpt-5.4"), false).is_err());
        host.db.save_usage_window("claude", "five_hour", "5-hour", Some(20.0), Some(reset), Some(300));
        host.harnesses.lock().unwrap().iter_mut().for_each(|info| info.models.truncate(1));
        assert!(pick().is_err());
    }

    #[tokio::test]
    async fn scout_model_setting_steers_or_disables_turn0_and_tool() {
        let host = test_host();
        let mut parent = super::super::super::new_thread(".", None, Harness::Claude);
        parent.model = Some("claude-opus-4-6".into());
        host.db.insert_thread(&parent).unwrap();
        let long_prompt = "Investigate the full request lifecycle across the host server, session actor, and database layer to plan a safe migration strategy.";

        // Default (Automatic): picks a distinct small model for turn-0 scout.
        let plan = plan_turn0_scout(&host, &parent, long_prompt, vec![], None, Level::Hard).unwrap();
        assert_eq!(plan.target.harness, Harness::Claude);
        assert_eq!(plan.target.model.as_deref(), Some("claude-haiku-4-5"));

        // Explicit model: steers turn-0 scout to that model (even across harnesses or non-small).
        host.db.set_setting(
            "environment",
            "settings",
            &json!({"scout_model": {"harness": "codex", "id": "gpt-5.4-mini"}}),
        );
        let plan = plan_turn0_scout(&host, &parent, long_prompt, vec![], None, Level::Hard).unwrap();
        assert_eq!(plan.target.harness, Harness::Codex);
        assert_eq!(plan.target.model.as_deref(), Some("gpt-5.4-mini"));

        // Disabled ("none"): suppresses turn-0 scout and rejects scout_context tool calls.
        host.db.set_setting("environment", "settings", &json!({"scout_model": "none"}));
        assert!(plan_turn0_scout(&host, &parent, long_prompt, vec![], None, Level::Hard).is_none());
        let err = tool(&host, &parent.id, "scout_context", &json!({"question": "where?"}), crate::store::now() + 30)
            .await
            .unwrap_err();
        assert!(err.contains("disabled"), "{err}");
    }

    #[test]
    fn legacy_scout_false_migrates_to_scout_model_none_on_open() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.keep();
        {
            let db = crate::store::db::Db::open(&crate::store::db::Db::path(&path)).unwrap();
            db.set_setting("environment", "client", &json!({"intelligence": {"scout": false, "autoEffort": true}}));
        }
        let host = Host::open(path).unwrap();
        assert_eq!(host.settings().scout_model, Some(crate::store::ScoutModel::Disabled(crate::store::ScoutDisabled::None)));
        assert!(host.db.setting("environment", "client").unwrap()["intelligence"].get("scout").is_none());
    }

    #[test]
    fn untracked_files_with_spaces_and_subfolders_are_included_in_diff() {
        let dir = tempfile::tempdir().unwrap();
        let run = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(dir.path())
                .output()
                .unwrap()
        };
        assert!(run(&["init"]).status.success());
        let sub = dir.path().join("pkg");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("my new file.rs"), "pub fn ok() -> bool { true }\n").unwrap();
        let diff = read_workspace_diff(&sub).unwrap();
        assert!(diff.contains("+++ b/pkg/my new file.rs"), "{diff}");
        assert!(diff.contains("+pub fn ok() -> bool { true }"), "{diff}");
    }

    #[test]
    fn advisor_monitor_detects_failures_and_loops_without_false_positives() {
        let exec = |id: &str, cmd: &str, status: ToolStatus, exit: Option<i64>| ToolCall {
            id: id.into(),
            title: format!("Bash {cmd}"),
            kind: "execute".into(),
            status,
            details: Box::new(crate::harness::thread::ToolDetails {
                command: Some(cmd.into()),
                exit_code: exit,
                ..Default::default()
            }),
            ..Default::default()
        };
        let edit = |id: &str, file: &str| ToolCall {
            id: id.into(),
            title: format!("Edit {file}"),
            kind: "edit".into(),
            status: ToolStatus::Done,
            locations: vec![(PathBuf::from(file), Some(10))],
            ..Default::default()
        };
        let read = |id: &str, file: &str, start: u32, end: u32| ToolCall {
            id: id.into(),
            title: format!("Read {file}"),
            kind: "read".into(),
            status: ToolStatus::Done,
            locations: vec![(PathBuf::from(file), Some(start))],
            details: Box::new(crate::harness::thread::ToolDetails { end_line: Some(end), ..Default::default() }),
            ..Default::default()
        };

        // Normal multi-hunk edits and sequential range reads never trigger a loop.
        let mut mon = AdvisorMonitor::default();
        for i in 0..4 {
            assert_eq!(mon.observe(&edit(&format!("e{i}"), "src/a.rs")), MonitorOutcome::None);
        }
        assert_eq!(mon.observe(&read("r1", "src/a.rs", 1, 100)), MonitorOutcome::None);
        assert_eq!(mon.observe(&read("r2", "src/a.rs", 101, 200)), MonitorOutcome::None);
        assert_eq!(mon.observe(&read("r3", "src/a.rs", 201, 300)), MonitorOutcome::None);

        // Edit-fail-edit-fail-edit-fail triggers MultipleFailures(3) even though edits succeed.
        mon.reset_turn();
        assert_eq!(mon.observe(&edit("e1", "src/a.rs")), MonitorOutcome::None);
        assert_eq!(mon.observe(&exec("c1", "cargo test a", ToolStatus::Failed, Some(101))), MonitorOutcome::None);
        assert_eq!(mon.observe(&edit("e2", "src/a.rs")), MonitorOutcome::None);
        assert_eq!(mon.observe(&exec("c2", "cargo test b", ToolStatus::Done, Some(1))), MonitorOutcome::None);
        assert_eq!(mon.observe(&edit("e3", "src/a.rs")), MonitorOutcome::None);
        // Duplicate update for the same id is ignored; late terminal_exit flip on a new id counts once.
        assert_eq!(mon.observe(&exec("c2", "cargo test b", ToolStatus::Failed, Some(1))), MonitorOutcome::None);
        assert_eq!(mon.observe(&exec("c3", "cargo test c", ToolStatus::Done, None)), MonitorOutcome::None);
        assert_eq!(
            mon.observe(&exec("c3", "cargo test c", ToolStatus::Failed, Some(101))),
            MonitorOutcome::Nudge(NudgeReason::MultipleFailures(3))
        );
        mon.note_nudged();
        // Cooldown prevents spamming right after a nudge.
        assert_eq!(mon.observe(&exec("c4", "cargo test d", ToolStatus::Failed, Some(1))), MonitorOutcome::None);

        // Alternating [edit, execute] x 3 cycle triggers Loop even when commands exit 0.
        mon.reset_turn();
        for i in 0..2 {
            assert_eq!(mon.observe(&edit(&format!("le{i}"), "src/x.rs")), MonitorOutcome::None);
            assert_eq!(mon.observe(&exec(&format!("lx{i}"), "cargo check", ToolStatus::Done, Some(0))), MonitorOutcome::None);
        }
        assert_eq!(mon.observe(&edit("le2", "src/x.rs")), MonitorOutcome::None);
        assert_eq!(
            mon.observe(&exec("lx2", "cargo check", ToolStatus::Done, Some(0))),
            MonitorOutcome::Nudge(NudgeReason::Loop)
        );

        // Calling ask_advisor clears recent state and reports Advised.
        let advisor_call = ToolCall {
            id: "adv1".into(),
            title: "m4code: ask_advisor".into(),
            kind: "other".into(),
            status: ToolStatus::Done,
            ..Default::default()
        };
        assert_eq!(mon.observe(&advisor_call), MonitorOutcome::Advised);

        // Every generated nudge is a hidden prompt that stays invisible to the user.
        for reason in [NudgeReason::MultipleFailures(3), NudgeReason::Loop] {
            let prompt = advisor_nudge_prompt(reason);
            assert!(crate::harness::thread::is_hidden_prompt(&prompt), "{prompt}");
            assert!(prompt.contains("ask_advisor"), "{prompt}");
        }
    }
}
