//! Asymmetric multi-model workflows built on m4code's existing subagent and permission primitives:
//! 1. `scout_context` (plus opt-in turn-0 Auto scout on heavy Hard starts) — fast read-only context gathering.
//! 2. `capture_blueprint` + `verify_diff` — clean-room diff sign-off against Blueprint + git diff + checks.
//! 3. `offload_fix` — bounded mechanical repair loop delegated to a fast worker without bloating the parent.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::super::Host;
use super::super::rpc::{create_thread_in, turn_ends};
use super::super::session::Command;
use super::super::subagents;
use super::Level;
use crate::harness::Harness;
use crate::harness::permission::Permission;
use crate::harness::thread::Entry;
use crate::mcp::McpProfile;
use crate::protocol::{CreateThread, EntryOrigin, QueuedMessage, ThreadStatus, ThreadSummary};
use crate::store::db::now_ms;

const MAX_SCOUT_CHARS: usize = 8_000;
const MAX_DIFF_CHARS: usize = 24_000;
const MAX_BLUEPRINT_CHARS: usize = 6_000;
const MAX_FIX_RESULT_CHARS: usize = 6_000;
const TURN0_SCOUT_MIN_CHARS: usize = 120;

const SCOUT_TIMEOUT: Duration = Duration::from_secs(45);
const TURN0_SCOUT_TIMEOUT: Duration = Duration::from_secs(25);
const VERIFY_TIMEOUT: Duration = Duration::from_secs(60);
const FIX_TIMEOUT: Duration = Duration::from_secs(90);

/// Entry point for `scout_context`, `verify_diff`, and `offload_fix` MCP tools.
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
        "scout_context" => scout_context(host, &parent, args, deadline).await,
        "verify_diff" => verify_diff(host, &parent, args, deadline).await,
        "offload_fix" => offload_fix(host, &parent, args, deadline).await,
        other => Err(format!("m4code has no asymmetric workflow tool {other}.")),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerKind {
    Fast,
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

fn allowed_harnesses(host: &Host, parent: Harness) -> Vec<Harness> {
    let settings = host.settings();
    let allowed = subagents::targets(&settings, parent);
    Harness::registered()
        .filter(|h| allowed.contains(&h.key()))
        .collect()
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
    let allowed = allowed_harnesses(host, parent.harness);
    if allowed.is_empty() {
        return Err("Subagent delegation is turned off for this harness in Settings → Harnesses.".into());
    }
    let infos = host.harnesses();

    if let Some(raw_h) = explicit_harness.map(str::trim).filter(|s| !s.is_empty()) {
        let harness = Harness::registered()
            .find(|h| h.key() == raw_h)
            .ok_or_else(|| format!("Unknown harness `{raw_h}`."))?;
        if !allowed.contains(&harness) {
            let why = crate::harness::capabilities::subagent(&settings, parent.harness, harness)
                .refusal()
                .unwrap_or("That harness is off, or its subagents are off, in Settings → Harnesses.");
            return Err(why.into());
        }
        let info = infos.iter().find(|i| i.harness == harness);
        let model = match explicit_model.map(str::trim).filter(|s| !s.is_empty()) {
            Some(m) => {
                if let Some(info) = info
                    && !info.models.is_empty()
                    && !info.models.iter().any(|x| x.id == m)
                {
                    return Err(format!("{} has no model `{m}`.", harness.name()));
                }
                Some(m.to_owned())
            }
            None => pick_model_for(info, kind),
        };
        let effort = super::worker_effort(host, harness, model.as_deref(), kind_level(kind));
        return Ok(WorkerTarget { harness, model, effort });
    }

    // Automatic selection from allowed harnesses without a roster:
    // - Fast (scout / fixer): prefer a small/fast model on an allowed harness (preferring distinct model on turn-0).
    // - Strong (clean-room verifier): prefer a strong/main model, preferring a cross-harness peer with headroom when allowed.
    let mut candidates: Vec<(i32, WorkerTarget)> = Vec::new();
    for harness in &allowed {
        let info = infos.iter().find(|i| i.harness == *harness && i.enabled && i.problem.is_none());
        let models = info.map(|i| i.models.as_slice()).unwrap_or(&[]);
        let picked_model = pick_model_for(info, kind);
        let has_small = models.iter().any(|m| is_small_model(&m.id));
        let same_harness = *harness == parent.harness;
        let same_model = same_harness && picked_model.as_deref() == parent.model.as_deref();
        if require_distinct && same_model {
            continue;
        }
        let mut score: i32 = 0;
        match kind {
            WorkerKind::Fast => {
                if has_small {
                    score += 100;
                }
                if same_harness {
                    score += 20;
                }
            }
            WorkerKind::Strong => {
                if !same_harness {
                    score += 40;
                }
                if picked_model.as_deref().is_some_and(|m| !is_small_model(m)) {
                    score += 60;
                }
            }
        }
        if let Some(left) = super::harness_headroom_pct(host, *harness, picked_model.as_deref()) {
            score += (left as i32) / 5;
        }
        let effort = super::worker_effort(host, *harness, picked_model.as_deref(), kind_level(kind));
        candidates.push((
            score,
            WorkerTarget {
                harness: *harness,
                model: picked_model,
                effort,
            },
        ));
    }

    candidates.sort_by_key(|a| std::cmp::Reverse(a.0));
    candidates
        .into_iter()
        .next()
        .map(|(_, target)| target)
        .ok_or_else(|| "No eligible subagent model is available for this workflow.".into())
}

fn pick_model_for(info: Option<&crate::protocol::HarnessInfo>, kind: WorkerKind) -> Option<String> {
    let models = &info?.models;
    match kind {
        WorkerKind::Fast => models
            .iter()
            .find(|m| is_small_model(&m.id))
            .or_else(|| models.first())
            .map(|m| m.id.clone()),
        WorkerKind::Strong => models
            .iter()
            .find(|m| !is_small_model(&m.id))
            .or_else(|| models.first())
            .map(|m| m.id.clone()),
    }
}

fn kind_level(kind: WorkerKind) -> Level {
    match kind {
        WorkerKind::Fast => Level::Light,
        WorkerKind::Strong => Level::Normal,
    }
}

struct WorkerSpec {
    target: WorkerTarget,
    permission: Permission,
    profile: McpProfile,
    prompt: String,
    timeout: Duration,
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
    let started = now_ms();
    let child = create_thread_in(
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
    )
    .await
    .map_err(|e| e.message)?;

    let mut meta = host.db.thread_meta(&child.id);
    meta["mcpProfile"] = json!(spec.profile.as_str());
    meta["asymmetricKind"] = json!(spec.kind);
    host.db.set_thread_meta(&child.id, &meta);
    host.db.set_title(&child.id, &spec.title);
    host.publish_row(&child.id);

    let session = host.session(&child.id);
    session.send(Command::Send(
        QueuedMessage {
            id: uuid::Uuid::now_v7().to_string(),
            text: spec.prompt,
            attachments: vec![],
            created_at: now_ms(),
            origin: None,
        },
        false,
    ));

    let finished = wait_for_worker_reply(host, &child.id, spec.timeout).await;
    if !finished {
        if spec.interrupt_on_timeout {
            if let Some(session) = host.running_session(&child.id) {
                session.send(Command::Interrupt);
            }
            let _ = turn_ends(Duration::from_secs(3), Duration::from_millis(100), || {
                host.db.thread(&child.id).map(|t| t.status)
            })
            .await;
            return Err(format!(
                "{} timed out after {}s (worker {}).",
                spec.title,
                spec.timeout.as_secs(),
                child.id
            ));
        }
        return Ok((
            child.id.clone(),
            format!(
                "{} is still running after {}s (subagent `{}`). Leave it to finish or inspect/wait with `wait_subagent`.",
                spec.title,
                spec.timeout.as_secs(),
                child.id
            ),
        ));
    }

    let entries = host.db.entries(&child.id);
    let reply = last_agent_reply(&entries)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("{} produced no reply.", spec.title))?;
    let bounded = truncate(&reply, spec.max_chars);

    let row = json!({
        "id": uuid::Uuid::now_v7().to_string(),
        "at": now_ms(),
        "durationMs": (now_ms() - started).max(0),
        "role": spec.kind,
        "model": child.model.clone().unwrap_or_default(),
        "effort": child.effort.clone().unwrap_or_default(),
        "harness": child.harness.key(),
        "kind": spec.kind,
        "reason": spec.title,
        "failed": host.db.thread(&child.id).is_some_and(|t| matches!(t.status, ThreadStatus::Failed | ThreadStatus::Limited)),
    });
    let _ = super::merge(host, vec![row]);
    Ok((child.id, bounded))
}

async fn wait_for_worker_reply(host: &Host, id: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let mut saw_running = false;
    while Instant::now() < deadline {
        match host.db.thread(id).map(|t| t.status) {
            Some(ThreadStatus::Working | ThreadStatus::Starting | ThreadStatus::NeedsYou) => saw_running = true,
            Some(ThreadStatus::Idle | ThreadStatus::Failed | ThreadStatus::Limited | ThreadStatus::Closed) => {
                if saw_running || last_agent_reply(&host.db.entries(id)).is_some() {
                    return true;
                }
            }
            None => return false,
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    false
}

fn last_agent_reply(entries: &[Entry]) -> Option<String> {
    entries.iter().rev().find_map(|e| match e {
        Entry::Agent(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
        _ => None,
    })
}

fn truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let cut: String = text.chars().take(max_chars).collect();
    format!("{cut}\n… [truncated to {max_chars} chars]")
}

fn scout_prompt(question: &str, focus_paths: &[String], max_files: usize) -> String {
    let focus = if focus_paths.is_empty() {
        String::new()
    } else {
        format!("\nFocus paths to check first: {}", focus_paths.join(", "))
    };
    format!(
        "You are a fast read-only Context Scout. Do NOT modify files or propose a full solution.\n\
         Investigate the workspace using architecture/LSP/read capabilities and return a compact Context Pack (<= {MAX_SCOUT_CHARS} chars, at most {max_files} key files) with these sections:\n\
         - **Relevant files & line ranges**: exact paths and key symbol/line spans\n\
         - **Key interfaces & invariants**: types, call sites, contracts\n\
         - **Constraints & pitfalls**: gotchas or existing patterns to match\n\
         - **Unknowns & gaps**: open items (if any)\n\n\
         Task:\n{question}{focus}"
    )
}

async fn scout_context(
    host: &Arc<Host>,
    parent: &ThreadSummary,
    args: &Value,
    deadline: i64,
) -> Result<String, String> {
    let question = args["question"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Pass `question` describing what to locate in the codebase.")?;
    let focus_paths: Vec<String> = args["focus_paths"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    let max_files = args["max_files"].as_u64().unwrap_or(8).clamp(1, 20) as usize;
    let target = resolve_worker(
        host,
        parent,
        WorkerKind::Fast,
        args["harness"].as_str(),
        args["model"].as_str(),
        false,
    )?;
    let remaining = Duration::from_secs((deadline - crate::store::now()).clamp(5, SCOUT_TIMEOUT.as_secs() as i64) as u64);
    let (_, pack) = run_bounded_worker(
        host,
        parent,
        WorkerSpec {
            target,
            permission: Permission::ReadOnly,
            profile: McpProfile::ReadOnlyWorker,
            prompt: scout_prompt(question, &focus_paths, max_files),
            timeout: remaining,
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
    let c = super::config(host);
    if c["scout"] != true || thread.is_subagent() || level != Level::Hard {
        return None;
    }
    if prompt.trim_start().starts_with('/') || prompt.chars().count() < TURN0_SCOUT_MIN_CHARS {
        return None;
    }
    let target = resolve_worker(host, thread, WorkerKind::Fast, None, None, true).ok()?;
    Some(Turn0ScoutPlan {
        thread: thread.clone(),
        prompt: prompt.to_owned(),
        attachments,
        origin,
        target,
    })
}

pub(crate) fn spawn_turn0_scout(host: Arc<Host>, plan: Turn0ScoutPlan) {
    tokio::spawn(run_turn0_scout(host, plan));
}

pub(crate) async fn run_turn0_scout(host: Arc<Host>, plan: Turn0ScoutPlan) {
    let scout = run_bounded_worker(
        &host,
        &plan.thread,
        WorkerSpec {
            target: plan.target,
            permission: Permission::ReadOnly,
            profile: McpProfile::ReadOnlyWorker,
            prompt: scout_prompt(&plan.prompt, &[], 8),
            timeout: TURN0_SCOUT_TIMEOUT,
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

    let session = host.session(&plan.thread.id);
    session.send(Command::Send(
        QueuedMessage {
            id: uuid::Uuid::now_v7().to_string(),
            text: plan.prompt,
            attachments: plan.attachments,
            created_at: now_ms(),
            origin: plan.origin,
        },
        false,
    ));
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
    let target = resolve_worker(
        host,
        parent,
        WorkerKind::Strong,
        args["harness"].as_str(),
        args["model"].as_str(),
        false,
    )?;
    let remaining = Duration::from_secs((deadline - crate::store::now()).clamp(5, VERIFY_TIMEOUT.as_secs() as i64) as u64);
    let (_, verdict) = run_bounded_worker(
        host,
        parent,
        WorkerSpec {
            target,
            permission: Permission::ReadOnly,
            profile: McpProfile::ReadOnlyWorker,
            prompt,
            timeout: remaining,
            max_chars: MAX_FIX_RESULT_CHARS,
            title: "Diff Verifier".into(),
            kind: "verify_diff",
            interrupt_on_timeout: true,
        },
    )
    .await?;
    Ok(verdict)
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
        WorkerKind::Fast,
        args["harness"].as_str(),
        args["model"].as_str(),
        false,
    )?;
    if !settings.subagent_access(target.harness).edits {
        return Err(format!(
            "{} subagents do not have edit permission enabled in Settings → Harnesses.",
            target.harness.name()
        ));
    }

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
    let remaining = Duration::from_secs((deadline - crate::store::now()).clamp(10, FIX_TIMEOUT.as_secs() as i64) as u64);
    let (_, report) = run_bounded_worker(
        host,
        parent,
        WorkerSpec {
            target,
            permission: parent_perm,
            profile: McpProfile::Subagent,
            prompt,
            timeout: remaining,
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
}
