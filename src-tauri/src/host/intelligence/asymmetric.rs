//! Asymmetric multi-model workflow primitives (Phase 3):
//!
//! - **Context Scout (`scout_context` + Auto turn-0 boundary)**: bounded read-only scout on a fast/surplus model using
//!   the `ReadOnlyWorker` slim MCP profile (`architecture_*` + `lsp_*`) returning a size-capped Context Pack.
//! - **Architect → Executor Blueprint & Diff Sign-Off (`capture_blueprint` + `verify_diff`)**: preserves a structured
//!   Blueprint across Think → Build transitions and runs a strictly read-only Diff Sign-Off receiving only the
//!   Blueprint/goal, current git diff (including new untracked files), and check summary (never the Build transcript).
//! - **Mechanical Fixer Offloader (`offload_fix`)**: delegates deterministic compile/lint/test repair loops to a
//!   bounded Quick/Build fixer subagent honoring parent edit permissions, concurrency caps, and reserve budgets.
//!
//! Shared guardrails: routing lock held across delegation checks and child creation (`create_routed` sets `Starting`
//! and calls `intelligence::assign`), no recursive delegation from subagents, strict permission parity, and
//! non-destructive timeout handling for edit-capable fixers.

use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::{Decision, Host, config, merge, route};
use crate::harness::Harness;
use crate::harness::permission::Permission;
use crate::harness::thread::Entry;
use crate::protocol::{CreateThread, EntryOrigin, QueuedMessage, ThreadStatus, ThreadSummary};
use crate::store::db::now_ms;

const MAX_CONTEXT_PACK_CHARS: usize = 8_000;
const MAX_DIFF_CHARS: usize = 24_000;
const MAX_BLUEPRINT_CHARS: usize = 4_000;
const MAX_FIX_REPORT_CHARS: usize = 6_000;
const TURN0_SCOUT_TIMEOUT: Duration = Duration::from_secs(25);
const DEFAULT_WORKER_TIMEOUT_SECS: u64 = 90;
const TURN0_MIN_PROMPT_CHARS: usize = 80;

/// MCP entry point for `scout_context`, `verify_diff`, and `offload_fix`.
pub(in crate::host) async fn tool(
    host: &Arc<Host>,
    asking: &str,
    tool: &str,
    args: &Value,
    deadline: i64,
) -> Result<String, String> {
    let parent = host.db.thread(asking).ok_or("m4code doesn't know this session.")?;
    match tool {
        "scout_context" => scout_context(host, &parent, args, deadline).await,
        "verify_diff" => verify_diff(host, &parent, args, deadline).await,
        "offload_fix" => offload_fix(host, &parent, args, deadline).await,
        other => Err(format!("m4code has no asymmetric helper {other}.")),
    }
}

fn check_delegation(host: &Host, parent: &ThreadSummary) -> Result<(), String> {
    if parent.is_subagent() {
        return Err("Asymmetric helpers cannot be called recursively from a subagent.".into());
    }
    let c = config(host);
    if c["delegation"] != true {
        return Err("Delegation is disabled in Intelligence settings.".into());
    }
    let limit = c["concurrency"].as_u64().unwrap_or(1).clamp(1, 3) as usize;
    let active = host
        .db
        .threads()
        .iter()
        .filter(|t| {
            t.parent_id.as_deref() == Some(parent.id.as_str())
                && !t.side
                && matches!(t.status, ThreadStatus::Starting | ThreadStatus::Working | ThreadStatus::NeedsYou)
        })
        .count();
    if active >= limit {
        return Err("The concurrent helper limit is reached.".into());
    }
    Ok(())
}

fn eligible_harnesses(host: &Host, parent_harness: Harness, permission: Permission, require_edits: bool) -> Vec<String> {
    let settings = host.settings();
    let targets = crate::host::subagents::targets(&settings, parent_harness);
    host.harnesses()
        .iter()
        .filter(|h| {
            h.enabled
                && h.problem.is_none()
                && targets.contains(&h.harness.key())
                && h.permissions.contains(&permission)
                && (!require_edits || settings.subagent_access(h.harness).edits)
        })
        .map(|h| h.harness.key().to_owned())
        .collect()
}

fn pick_decision(
    host: &Host,
    parent_harness: Harness,
    roles: &[&str],
    prompt: &str,
    permission: Permission,
    require_edits: bool,
) -> Result<Decision, String> {
    let allowed = eligible_harnesses(host, parent_harness, permission, require_edits);
    if allowed.is_empty() {
        return Err("No eligible subagent harness supports the required permission.".into());
    }
    let mut last_err = String::from("No eligible model available.");
    for &role in roles {
        match route(host, role, prompt, false, Some(&allowed)) {
            Ok(d) => return Ok(d),
            Err(e) => last_err = e.message,
        }
    }
    Err(last_err)
}

fn clip(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let cut: String = text.chars().take(max_chars).collect();
    format!("{cut}\n… [capped at {max_chars} chars]")
}

fn record_asymmetric(host: &Host, kind: &str, d: &Decision, start: Instant, failed: bool) {
    let at = now_ms();
    let row = json!({
        "id": uuid::Uuid::now_v7().to_string(),
        "at": at,
        "updated": at,
        "durationMs": start.elapsed().as_millis() as u64,
        "role": d.role,
        "model": d.model,
        "harness": d.harness.key(),
        "effort": d.effort.clone().unwrap_or_default(),
        "kind": kind,
        "reason": format!("{kind} · {}", d.reason),
        "failed": failed,
    });
    let _ = merge(host, vec![row]);
}

struct WorkerSpec<'a> {
    label: &'a str,
    kind: &'a str,
    roles: &'a [&'a str],
    route_prompt: &'a str,
    permission: Permission,
    require_edits: bool,
    prompt: String,
    timeout: Duration,
    max_reply_chars: usize,
    /// Only interrupt read-only workers on timeout; edit-capable fixers keep running rather than leaving half-edits.
    interrupt_on_timeout: bool,
    /// Optional pre-chosen decision (used by turn-0 scout after planning under the caller's routing lock).
    preselected: Option<Decision>,
}

async fn run_bounded_worker(host: &Arc<Host>, parent: &ThreadSummary, spec: WorkerSpec<'_>) -> Result<String, String> {
    let WorkerSpec {
        label, kind, roles, route_prompt, permission, require_edits, prompt, timeout,
        max_reply_chars, interrupt_on_timeout, preselected,
    } = spec;
    let start = Instant::now();

    // Hold the routing lock across delegation check, model selection, and thread insertion (`Starting` + `assign`)
    // so parallel calls cannot bypass concurrency caps or double-book capacity.
    let (decision, thread) = {
        let _guard = host.routing.lock().await;
        check_delegation(host, parent)?;
        let decision = match preselected {
            Some(d) => d,
            None => pick_decision(host, parent.harness, roles, route_prompt, permission, require_edits)?,
        };
        let mut assigned = Decision {
            role: decision.role.clone(),
            harness: decision.harness,
            model: decision.model.clone(),
            effort: decision.effort.clone(),
            instructions: decision.instructions.clone(),
            reason: format!("{label} · {}", decision.reason),
            cost: decision.cost,
        };
        let thread = crate::host::rpc::create_routed(
            host,
            CreateThread {
                cwd: parent.cwd.clone(),
                harness: Some(assigned.harness),
                model: Some(assigned.model.clone()),
                effort: assigned.effort.clone(),
                permission: Some(permission),
                prompt: Some(prompt),
                parent_id: Some(parent.id.clone()),
                origin: Some(EntryOrigin::Session { id: parent.id.clone(), title: parent.title.clone() }),
                ..Default::default()
            },
            true,
            Some(Decision {
                role: assigned.role.clone(),
                harness: assigned.harness,
                model: assigned.model.clone(),
                effort: assigned.effort.clone(),
                instructions: std::mem::take(&mut assigned.instructions),
                reason: assigned.reason.clone(),
                cost: assigned.cost,
            }),
        )
        .await
        .map_err(|e| e.message)?;
        (assigned, thread)
    };

    let title = format!("{label} ({})", decision.harness.name());
    host.db.set_title(&thread.id, &title);
    let mut meta = host.db.thread_meta(&thread.id);
    meta["asymmetricKind"] = json!(kind);
    host.db.set_thread_meta(&thread.id, &meta);
    host.publish_row(&thread.id);

    host.session(&parent.id).send(crate::host::session::Command::SubagentNotice {
        text: format!("{label} ({}:{}).", decision.harness.name(), decision.model),
        thread_id: thread.id.clone(),
    });

    let id = thread.id.clone();
    let finished = crate::host::rpc::turn_ends(timeout, Duration::from_millis(150), || {
        let status = host.db.thread(&id).map(|t| t.status);
        match status {
            Some(ThreadStatus::Idle) if host.db.entries(&id).iter().any(|e| matches!(e, Entry::Agent(_))) => status,
            Some(ThreadStatus::Idle) => Some(ThreadStatus::Working),
            other => other,
        }
    })
    .await;

    if !finished {
        if interrupt_on_timeout {
            if let Some(actor) = host.running_session(&thread.id) {
                actor.send(crate::host::session::Command::Interrupt);
            }
            record_asymmetric(host, kind, &decision, start, true);
            return Err(format!("{label} timed out after {}s.", timeout.as_secs()));
        }
        return Ok(format!(
            "{label} (subagent {}) is still running after {}s. Use `wait_subagent` or `list_subagents` to inspect its progress instead of restarting edits.",
            thread.id,
            timeout.as_secs()
        ));
    }

    let entries = host.db.entries(&thread.id);
    let reply = entries.iter().rev().find_map(|e| match e {
        Entry::Agent(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
        _ => None,
    });
    match reply {
        Some(text) => {
            record_asymmetric(host, kind, &decision, start, false);
            Ok(clip(&text, max_reply_chars))
        }
        None => {
            record_asymmetric(host, kind, &decision, start, true);
            Err(format!("{label} finished without returning a report."))
        }
    }
}

fn worker_timeout(deadline: i64) -> Result<Duration, String> {
    let left = u64::try_from(deadline.saturating_sub(crate::store::now()).saturating_sub(3)).unwrap_or(0);
    if left == 0 {
        return Err("No time remaining before the tool deadline.".into());
    }
    Ok(Duration::from_secs(left.min(DEFAULT_WORKER_TIMEOUT_SECS)))
}

fn scout_prompt(question: &str, focus_paths: &[String], max_files: usize) -> String {
    let focus = if focus_paths.is_empty() {
        String::new()
    } else {
        format!("\nFocus paths to inspect first: {}", focus_paths.join(", "))
    };
    format!(
        "Read-only Context Scout. Use architecture_map/architecture_lookup and lsp_* tools first, then targeted file reads. \
Do NOT edit files, run tests, or delegate. Return a compact Context Pack (at most {max_files} files) with these sections:\n\
1. Relevant files & line ranges (`path:start-end`)\n\
2. Key symbol definitions & call sites\n\
3. Invariants / constraints discovered\n\
4. Gaps / unknowns\n\n\
Question: {question}{focus}"
    )
}

async fn scout_context(host: &Arc<Host>, parent: &ThreadSummary, args: &Value, deadline: i64) -> Result<String, String> {
    let question = args["question"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Pass a non-empty `question` to scout.")?;
    let max_files = args["max_files"].as_u64().unwrap_or(8).clamp(1, 20) as usize;
    let focus: Vec<String> = args["focus_paths"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.trim().to_owned())).filter(|s| !s.is_empty()).take(10).collect())
        .unwrap_or_default();

    let timeout = worker_timeout(deadline)?;
    run_bounded_worker(host, parent, WorkerSpec {
        label: "Scouted context",
        kind: "scout",
        roles: &["Quick", "Build", "Review"],
        route_prompt: question,
        permission: Permission::ReadOnly,
        require_edits: false,
        prompt: scout_prompt(question, &focus, max_files),
        timeout,
        max_reply_chars: MAX_CONTEXT_PACK_CHARS,
        interrupt_on_timeout: true,
        preselected: None,
    })
    .await
}

/// Plan a turn-0 Context Scout while the caller holds `host.routing.lock()`. Returns `Some(decision)` only when
/// `scout` and `delegation` are enabled, concurrency permits, the prompt is non-trivial, and a strictly distinct
/// `Quick` read-only model is eligible.
pub(in crate::host) fn plan_turn0_scout(host: &Host, parent: &ThreadSummary, prompt: &str) -> Option<Decision> {
    let c = config(host);
    if c["enabled"] != true || c["delegation"] != true || c["scout"] != true {
        return None;
    }
    let trimmed = prompt.trim();
    if trimmed.starts_with('/') || trimmed.chars().count() < TURN0_MIN_PROMPT_CHARS {
        return None;
    }
    check_delegation(host, parent).ok()?;
    let decision = pick_decision(host, parent.harness, &["Quick"], trimmed, Permission::ReadOnly, false).ok()?;
    (decision.harness != parent.harness || Some(decision.model.as_str()) != parent.model.as_deref()).then_some(decision)
}

/// Run a planned turn-0 scout, save the resulting Context Pack onto `parent`'s hidden `autoScoutPack` meta field
/// (leaving the user's visible message untouched), and dispatch the original prompt to `parent`.
pub(in crate::host) async fn run_turn0_scout(
    host: Arc<Host>,
    parent: ThreadSummary,
    decision: Decision,
    prompt: String,
    attachments: Vec<String>,
    origin: Option<EntryOrigin>,
) {
    let scout_text = scout_prompt(prompt.trim(), &[], 8);
    if let Ok(pack) = run_bounded_worker(&host, &parent, WorkerSpec {
        label: "Scouted context",
        kind: "scout",
        roles: &["Quick"],
        route_prompt: prompt.trim(),
        permission: Permission::ReadOnly,
        require_edits: false,
        prompt: scout_text,
        timeout: TURN0_SCOUT_TIMEOUT,
        max_reply_chars: MAX_CONTEXT_PACK_CHARS,
        interrupt_on_timeout: true,
        preselected: Some(decision),
    })
    .await
    {
        let mut meta = host.db.thread_meta(&parent.id);
        meta["autoScoutPack"] = json!(pack);
        host.db.set_thread_meta(&parent.id, &meta);
    }
    let message = QueuedMessage { id: uuid::Uuid::now_v7().to_string(), text: prompt, attachments, created_at: now_ms(), origin };
    host.session(&parent.id).send(crate::host::session::Command::Send(message, false));
}

/// Capture a structured Blueprint on a Think → Build phase transition so Build stays spec-locked and `verify_diff`
/// can audit the resulting diff against the agreed design without reading the Build transcript.
pub(in crate::host) fn capture_blueprint(host: &Host, id: &str, trigger_prompt: &str) {
    let entries = host.db.entries(id);
    let first_goal = entries
        .iter()
        .find_map(|e| match e {
            Entry::User(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
            _ => None,
        })
        .unwrap_or_default();
    let latest_plan = entries.iter().rev().find_map(|e| match e {
        Entry::Agent(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
        _ => None,
    });
    let Some(plan) = latest_plan else { return };
    let blueprint = clip(
        &format!("Goal: {first_goal}\nBuild request: {}\n\nAgreed design:\n{plan}", trigger_prompt.trim()),
        MAX_BLUEPRINT_CHARS,
    );
    let mut meta = host.db.thread_meta(id);
    meta["autoBlueprint"] = json!(blueprint);
    host.db.set_thread_meta(id, &meta);
}

fn read_workspace_diff(cwd: &Path) -> Result<String, String> {
    let run_git = |args: &[&str]| -> Result<std::process::Output, String> {
        let mut cmd = std::process::Command::new("git");
        cmd.args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        crate::platform::no_window(&mut cmd);
        cmd.output().map_err(|e| format!("Could not run git {}: {e}", args.join(" ")))
    };

    let head = run_git(&["diff", "HEAD", "--no-color"])?;
    let mut out = if head.status.success() {
        String::from_utf8_lossy(&head.stdout).into_owned()
    } else {
        String::from_utf8_lossy(&run_git(&["diff", "--no-color"])?.stdout).into_owned()
    };

    // Include untracked (newly added) files so `verify_diff` audits new modules alongside edits.
    if let Ok(status) = run_git(&["status", "--porcelain", "-z", "--untracked-files=all"])
        && status.status.success()
    {
        for entry in String::from_utf8_lossy(&status.stdout).split('\0') {
            if let Some(rel) = entry.strip_prefix("?? ") {
                if out.len() >= MAX_DIFF_CHARS {
                    break;
                }
                let path = cwd.join(rel);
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

async fn verify_diff(host: &Arc<Host>, parent: &ThreadSummary, args: &Value, deadline: i64) -> Result<String, String> {
    let cwd = Path::new(&parent.cwd).to_path_buf();
    let diff = tokio::task::spawn_blocking(move || read_workspace_diff(&cwd))
        .await
        .map_err(|e| format!("git diff failed: {e}"))??;
    if diff.trim().is_empty() {
        return Ok("No git diff found in workspace; nothing to verify.".into());
    }
    let meta = host.db.thread_meta(&parent.id);
    let blueprint = args["goal"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| meta["autoBlueprint"].as_str().map(str::to_owned))
        .unwrap_or_else(|| format!("Session goal: {}", parent.title));
    let checks = args["check_summary"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("(none provided)");

    let clipped_diff = clip(&diff, MAX_DIFF_CHARS);
    // Minimal context guarantee: Think/Review receives ONLY Blueprint + git diff + check summary (never Build transcript).
    let prompt = format!(
        "Read-only Diff Sign-Off. Audit this git diff against the blueprint and check summary. Do NOT edit files or delegate. \
Reply with either `APPROVED` (plus a 1-line summary) or a numbered list of concrete blocking issues with `file:line`.\n\n\
## Blueprint\n{blueprint}\n\n\
## Check summary\n{checks}\n\n\
## Git diff\n```diff\n{clipped_diff}\n```"
    );
    let timeout = worker_timeout(deadline)?;
    run_bounded_worker(host, parent, WorkerSpec {
        label: "Diff sign-off",
        kind: "verify_diff",
        roles: &["Think", "Review"],
        route_prompt: &blueprint,
        permission: Permission::ReadOnly,
        require_edits: false,
        prompt,
        timeout,
        max_reply_chars: MAX_FIX_REPORT_CHARS,
        interrupt_on_timeout: true,
        preselected: None,
    })
    .await
}

async fn offload_fix(host: &Arc<Host>, parent: &ThreadSummary, args: &Value, deadline: i64) -> Result<String, String> {
    let settings = host.settings();
    // Match `subagents::spawn`: never escalate a missing parent permission beyond configured default / ReadOnly.
    let parent_perm = parent.permission.or(settings.new_session.permission_mode).unwrap_or(Permission::ReadOnly);
    if parent_perm == Permission::ReadOnly {
        return Err("offload_fix cannot modify files when the parent session is ReadOnly.".into());
    }
    let command = args["command"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Pass the failing `command`.")?;
    let diagnostics = args["diagnostics"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Pass the distilled `diagnostics`.")?;
    let files: Vec<String> = args["files"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.trim().to_owned())).filter(|s| !s.is_empty()).take(20).collect())
        .unwrap_or_default();
    if files.is_empty() {
        return Err("Pass at least one affected file path in `files`.".into());
    }
    let constraints = args["constraints"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Keep the existing design intact; only fix the reported diagnostics.");

    let clipped_diag = clip(diagnostics, 8_000);
    let prompt = format!(
        "Mechanical Fixer. Fix the deterministic diagnostics below without changing the broader design, then verify with `{command}` (use `run_check` if available). \
Do not spawn subagents. Report concise edits made and the final check status.\n\n\
Command: `{command}`\n\
Affected files: {}\n\
Constraints: {constraints}\n\n\
## Diagnostics\n{clipped_diag}",
        files.join(", ")
    );
    let timeout = worker_timeout(deadline)?;
    run_bounded_worker(host, parent, WorkerSpec {
        label: "Mechanical fixer",
        kind: "offload_fix",
        roles: &["Quick", "Build"],
        route_prompt: diagnostics,
        permission: parent_perm,
        require_edits: true,
        prompt,
        timeout,
        max_reply_chars: MAX_FIX_REPORT_CHARS,
        interrupt_on_timeout: false,
        preselected: None,
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_host(intelligence: Value, infos: Vec<Value>) -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        host.db.set_setting("environment", "client", &json!({"intelligence": intelligence}));
        *host.harnesses.lock().unwrap() = serde_json::from_value(Value::Array(infos)).unwrap();
        (dir, host)
    }

    fn info(harness: &str, models: &[&str], permissions: &[&str]) -> Value {
        json!({
            "harness": harness, "name": harness, "enabled": true, "problem": null,
            "models": models.iter().map(|id| json!({"id": id, "name": id, "efforts": []})).collect::<Vec<_>>(),
            "efforts": [], "permissions": permissions, "capabilities": [], "commands": [],
        })
    }

    #[tokio::test]
    async fn guardrails_block_recursive_subagents_and_read_only_fixers() {
        let (_dir, host) = test_host(
            json!({"enabled": true, "delegation": true, "roster": [{"harness": "claude", "model": "haiku", "effort": "", "roles": ["Quick"]}]}),
            vec![info("claude", &["haiku"], &["read-only", "auto", "full-access"])],
        );
        let mut child = crate::host::new_thread("/tmp", None, Harness::Claude);
        child.parent_id = Some("parent-1".into());
        host.db.insert_thread(&child).unwrap();
        let err = tool(&host, &child.id, "scout_context", &json!({"question": "where is routing"}), crate::store::now() + 60)
            .await
            .unwrap_err();
        assert!(err.contains("recursively"), "{err}");

        let mut ro_parent = crate::host::new_thread("/tmp", None, Harness::Claude);
        ro_parent.permission = Some(Permission::ReadOnly);
        host.db.insert_thread(&ro_parent).unwrap();
        let err2 = tool(
            &host,
            &ro_parent.id,
            "offload_fix",
            &json!({"command": "cargo check", "diagnostics": "error", "files": ["src/lib.rs"]}),
            crate::store::now() + 60,
        )
        .await
        .unwrap_err();
        assert!(err2.contains("ReadOnly"), "{err2}");

        // A missing parent permission defaults conservatively to ReadOnly, never Auto.
        let unset_parent = crate::host::new_thread("/tmp", None, Harness::Claude);
        host.db.insert_thread(&unset_parent).unwrap();
        let err3 = tool(
            &host,
            &unset_parent.id,
            "offload_fix",
            &json!({"command": "cargo check", "diagnostics": "error", "files": ["src/lib.rs"]}),
            crate::store::now() + 60,
        )
        .await
        .unwrap_err();
        assert!(err3.contains("ReadOnly"), "{err3}");
    }

    #[test]
    fn blueprint_captures_goal_and_latest_think_plan() {
        let (_dir, host) = test_host(json!({}), vec![]);
        let thread = crate::host::new_thread("/tmp", None, Harness::Claude);
        host.db.insert_thread(&thread).unwrap();
        let entries = [
            Entry::User("Design a rate limiter".into()),
            Entry::Agent("Use a token bucket in src/limit.rs with burst=10.".into()),
        ];
        let pairs: Vec<(usize, &Entry)> = entries.iter().enumerate().collect();
        host.db.save_entries(&thread.id, &pairs, entries.len());
        capture_blueprint(&host, &thread.id, "implement it");
        let bp = host.db.thread_meta(&thread.id)["autoBlueprint"].as_str().unwrap().to_owned();
        assert!(bp.contains("Design a rate limiter") && bp.contains("src/limit.rs"), "{bp}");
    }

    #[test]
    fn turn0_scout_skips_cleanly_when_only_same_model_exists() {
        let (_dir, host) = test_host(
            json!({"enabled": true, "delegation": true, "scout": true, "roster": [{"harness": "claude", "model": "opus", "effort": "", "roles": ["Think", "Quick"]}]}),
            vec![info("claude", &["opus"], &["read-only", "auto"])],
        );
        let mut parent = crate::host::new_thread("/tmp", None, Harness::Claude);
        parent.model = Some("opus".into());
        host.db.insert_thread(&parent).unwrap();
        let long_prompt = "Investigate how the routing engine interacts with the session cache across all modules and propose a safe refactor.";
        assert!(plan_turn0_scout(&host, &parent, long_prompt).is_none());
    }
}
