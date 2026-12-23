//! Cross-harness structured verification runner (`run_check` MCP tool).
//!
//! Runs a build, typecheck, lint, or test command in the session workspace, parses known tool output
//! deterministically in Rust into a compact failure-only summary, and writes the full raw log under m4code's data
//! folder so the agent can read more on demand.
//!
//! Security invariant: `run_check` is explicitly excluded from `mcp::is_own_tool` and `mcp::allowed_tools` auto-approval
//! and strictly enforces the session's `Permission` (`ReadOnly` refused, `Ask` prompts the user, `FullAccess` runs).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::FutureExt;
use serde_json::{Value, json};
use tokio::sync::Notify;

use super::Host;
use super::bridge::{opt_str, seconds_left};
use super::session::{Asker, Command};
use crate::harness::acp::{ElicitationField, ElicitationKind, ElicitationOption};
use crate::harness::permission::Permission;
use crate::protocol::PendingRequest;

const DEFAULT_TIMEOUT_SECS: u64 = 120;
const MAX_TIMEOUT_SECS: u64 = 300;
const MAX_DISTILLED_CHARS: usize = 6_000;
const MAX_RAW_BYTES: usize = 2 * 1024 * 1024;
const MAX_LOG_FILES: usize = 80;

const CANCELLED: &str = "The check was cancelled, and its command stopped.";

/// The checks running now, each with the session it runs for and what stops it.
#[derive(Default)]
pub struct Checks(std::sync::Mutex<HashMap<String, (String, Arc<Notify>)>>);

impl Checks {
    pub(super) fn begin(&self, session: &str, id: &str) -> Arc<Notify> {
        let stop = Arc::new(Notify::new());
        self.0.lock().unwrap().insert(id.to_string(), (session.to_string(), stop.clone()));
        stop
    }

    pub(super) fn end(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }

    /// Stop `session`'s check `id`, or every check it runs. One nobody waits on yet stops as soon as it looks.
    pub(super) fn cancel(&self, session: &str, id: Option<&str>) {
        for (check, (from, stop)) in self.0.lock().unwrap().iter() {
            if from == session && id.is_none_or(|id| id == check) {
                stop.notify_one();
            }
        }
    }
}

/// `stop` ends the check wherever it is: waiting for approval, or with its command running.
pub async fn run_check(host: &Arc<Host>, asking: &str, args: &Value, deadline: i64, stop: &Notify) -> Result<String, String> {
    let command = opt_str(args, "command").ok_or("Pass a non-empty `command` to run.")?;
    let thread = host.db.thread(asking).ok_or("m4code doesn't know this session.")?;
    let settings = host.settings();
    // Match `subagents::spawn`: a missing permission never escalates past the configured default or ReadOnly.
    let permission = thread.permission.or(settings.new_session.permission_mode).unwrap_or(Permission::ReadOnly);
    if permission == Permission::ReadOnly {
        return Err("run_check cannot execute commands in ReadOnly mode.".into());
    }

    let folder = || resolve_folder(host, &thread.cwd, opt_str(args, "cwd"));
    let cwd = folder()?;
    // Asked once the folder is known: the user allows the command in the folder it runs in, and in no other.
    if permission == Permission::Auto {
        approve_command(host, asking, command, &cwd.to_string_lossy(), deadline, stop).await?;
        if folder()? != cwd {
            return Err("The folder changed while the command waited for approval. Run it again.".into());
        }
    }

    let requested_secs = args["timeout_seconds"].as_u64().unwrap_or(DEFAULT_TIMEOUT_SECS).clamp(5, MAX_TIMEOUT_SECS);
    let remaining_secs = seconds_left(deadline);
    if remaining_secs == 0 {
        return Err("No time remaining before the tool deadline.".into());
    }
    let timeout = Duration::from_secs(requested_secs.min(remaining_secs));

    let started = Instant::now();
    let (exit_code, raw, timed_out) = execute_shell(command, &cwd, timeout, stop).await?;
    let elapsed_ms = started.elapsed().as_millis();

    let log_path = write_log(&host.data, command, &cwd, &raw);
    let runner = opt_str(args, "runner");
    let mut summary = distill(command, runner, &raw, exit_code, elapsed_ms, log_path.as_deref(), timed_out);

    // Track consecutive check failures for Auto's mechanical-fixer boundary hint.
    if exit_code == 0 && !timed_out {
        host.db.update_thread_meta(asking, |meta| {
            if meta.get("consecutiveCheckFailures").is_some() {
                meta["consecutiveCheckFailures"] = json!(0);
            }
        });
    } else {
        let streak = host.db.update_thread_meta(asking, |meta| {
            let streak = meta["consecutiveCheckFailures"].as_u64().unwrap_or(0) + 1;
            meta["consecutiveCheckFailures"] = json!(streak);
            streak
        });
        let sessions_on = !thread.is_subagent()
            && !settings.m4code_tools_off.contains(&crate::mcp::Feature::Sessions);
        let can_fix = sessions_on
            && permission != Permission::ReadOnly
            && super::intelligence::asymmetric::can_fix(host, &thread);
        let can_advise = sessions_on && super::intelligence::asymmetric::can_advise(host, &thread);
        if streak == 3 {
            match (can_fix, can_advise) {
                (true, true) => summary.push_str("\n\nTip: Three consecutive check failures in this session. Call `ask_advisor` for a focused second opinion if the root cause is unclear, or `offload_fix` to delegate a mechanical repair loop to a fast worker without bloating this context."),
                (true, false) => summary.push_str("\n\nTip: Three consecutive check failures in this session. Consider calling `offload_fix` to delegate the mechanical repair loop to a fast worker without bloating this context."),
                (false, true) => summary.push_str("\n\nTip: Three consecutive check failures in this session. Call `ask_advisor` with the failing output and what you tried for a focused second opinion before retrying."),
                (false, false) => {}
            }
        } else if streak == 4 && can_advise {
            summary.push_str("\n\nTip: Four consecutive check failures in this session. Pause and call `ask_advisor` with the exact failure and what you tried so a strong read-only advisor can help diagnose the root cause instead of repeating failed fixes.");
        }
    }

    Ok(summary)
}

/// The folder a check runs in: the session's own, or `sub` when it lies inside that one.
fn resolve_folder(host: &Host, session: &str, sub: Option<&str>) -> Result<PathBuf, String> {
    let root = super::workers::files::guarded(host, session).map_err(|e| e.message)?;
    let Some(sub) = sub else { return Ok(root) };
    let candidate = Path::new(sub);
    let joined = if candidate.is_absolute() { candidate.to_path_buf() } else { root.join(candidate) };
    let canonical = dunce::canonicalize(&joined).map_err(|_| format!("Folder not found: {sub}"))?;
    if !canonical.starts_with(&root) || !canonical.is_dir() {
        return Err(format!("`cwd` must be a folder inside the session workspace: {sub}"));
    }
    Ok(canonical)
}

async fn approve_command(host: &Arc<Host>, asking: &str, command: &str, cwd: &str, deadline: i64, stop: &Notify) -> Result<(), String> {
    let session = host
        .running_session(asking)
        .ok_or("This session is not running, so command approval cannot be requested.")?;
    let id = uuid::Uuid::now_v7().to_string();
    let preview: String = command.chars().take(240).collect();
    let title = format!("Allow run_check in {cwd}?\n`{preview}`");
    let shown = PendingRequest::Question {
        id: id.clone(),
        title: title.clone(),
        fields: vec![ElicitationField {
            title,
            field: "answer".into(),
            kind: ElicitationKind::Choice,
            options: vec![
                ElicitationOption { value: "allow".into(), label: "Allow once".into(), description: Some("Run this check command once and distill its output.".into()) },
                ElicitationOption { value: "decline".into(), label: "Decline".into(), description: Some("Do not run this command.".into()) },
            ],
            note: None,
        }],
    };
    let (reply, answer) = tokio::sync::oneshot::channel();
    if !session.send(Command::Ask { shown, asker: Asker::Tool(reply) }) {
        return Err("This session stopped before command approval could be requested.".into());
    }
    let wait_secs = seconds_left(deadline);
    if wait_secs == 0 {
        return Err("Timed out before command approval could be answered.".into());
    }
    let answered = tokio::select! {
        answered = tokio::time::timeout(Duration::from_secs(wait_secs), answer) => answered,
        _ = stop.notified() => {
            // Nobody is left to run it, so the question goes too.
            session.send(Command::Answer { request_id: id, answers: None });
            return Err(CANCELLED.into());
        }
    };
    match answered {
        Ok(Ok(answers)) if answers.get("answer").and_then(Value::as_str) == Some("allow") => Ok(()),
        Ok(Ok(_)) => Err("The user declined run_check for this command.".into()),
        Ok(Err(_)) => Err("The approval prompt closed before an answer arrived.".into()),
        Err(_) => {
            session.send(Command::Defer(id));
            Err("Timed out waiting for command approval.".into())
        }
    }
}

type Captured = Arc<std::sync::Mutex<Vec<u8>>>;

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(mut reader: R, captured: Captured) {
    use tokio::io::AsyncReadExt;
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut out = captured.lock().unwrap();
                let take = n.min(MAX_RAW_BYTES - out.len());
                out.extend_from_slice(&buf[..take]);
            }
        }
    }
}

/// Reads a pipe into a buffer that can be taken before the pipe closes.
fn capture<R: tokio::io::AsyncRead + Unpin + Send + 'static>(reader: R) -> (tokio::task::JoinHandle<()>, Captured) {
    let captured = Captured::default();
    (tokio::spawn(read_capped(reader, captured.clone())), captured)
}

fn kill_tree_by_pid(pid: Option<u32>) {
    #[cfg(windows)]
    if let Some(pid) = pid {
        let mut kill = std::process::Command::new("taskkill");
        kill.args(["/F", "/T", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        crate::platform::no_window(&mut kill);
        let _ = kill.status();
    }
    // The command leads a process group of its own (`execute_shell`), so this reaches what it started as well.
    #[cfg(unix)]
    if let Some(pid) = pid {
        // SAFETY: a plain system call; the child has not been waited for, so its id is still its own.
        unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
    }
}

async fn execute_shell(command: &str, cwd: &Path, timeout: Duration, stop: &Notify) -> Result<(i32, String, bool), String> {
    let (shell, flags): (_, &[&str]) =
        if cfg!(windows) { ("powershell", &["-NoProfile", "-NonInteractive", "-Command"]) } else { ("sh", &["-c"]) };
    let mut cmd = std::process::Command::new(shell);
    cmd.args(flags).arg(command).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::platform::no_window(&mut cmd);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let cmd = crate::platform::on_login_path(cmd).await?;
    let mut cmd = tokio::process::Command::from(cmd);
    cmd.kill_on_drop(true);
    if stop.notified().now_or_never().is_some() {
        return Err(CANCELLED.into());
    }
    let mut child = cmd.spawn().map_err(|e| format!("Could not start command: {e}"))?;
    let pid = child.id();
    let out_task = child.stdout.take().map(capture);
    let err_task = child.stderr.take().map(capture);

    // `None` when it was cancelled.
    let ended = tokio::select! {
        ended = tokio::time::timeout(timeout, child.wait()) => Some(ended),
        _ = stop.notified() => None,
    };
    let (exit_code, timed_out) = match ended {
        Some(Ok(Ok(status))) => (status.code().unwrap_or(-1), false),
        Some(Ok(Err(e))) => return Err(format!("Command failed to run: {e}")),
        Some(Err(_)) | None => {
            kill_tree_by_pid(pid);
            let _ = child.kill().await;
            let _ = child.wait().await;
            if ended.is_none() {
                return Err(CANCELLED.into());
            }
            (-1, true)
        }
    };

    let mut combined = String::new();
    for (mut task, captured) in [out_task, err_task].into_iter().flatten() {
        // What it started in the background can hold a pipe open past its own end; what came before then still counts.
        if tokio::time::timeout(Duration::from_secs(2), &mut task).await.is_err() {
            task.abort();
        }
        let output = std::mem::take(&mut *captured.lock().unwrap());
        append_block(&mut combined, &String::from_utf8_lossy(&output));
    }
    if timed_out {
        append_block(&mut combined, &format!("Command timed out after {}s.", timeout.as_secs()));
    }
    Ok((exit_code, combined, timed_out))
}

/// Add `more` to `text`, on a line of its own.
fn append_block(text: &mut String, more: &str) {
    if !more.is_empty() && !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(more);
}

fn write_log(data_dir: &Path, command: &str, cwd: &Path, raw: &str) -> Option<PathBuf> {
    let dir = data_dir.join("check-logs");
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join(format!("{}.log", uuid::Uuid::now_v7()));
    let header = format!("$ {command}\ncwd: {}\n---\n", cwd.display());
    std::fs::write(&path, format!("{header}{raw}")).ok()?;
    prune_old_logs(&dir);
    Some(path)
}

fn prune_old_logs(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_file()).collect();
    files.sort();
    let excess = files.len().saturating_sub(MAX_LOG_FILES);
    for old in files.into_iter().take(excess) {
        let _ = std::fs::remove_file(old);
    }
}

/// Strip ANSI CSI / OSC escape sequences so parsers see clean text.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    // It ends at a BEL, or at ESC \\ (ST).
                    while let Some(ch) = chars.next() {
                        if ch == '\x07' || (ch == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if c != '\r' {
            out.push(c);
        }
    }
    out
}

/// Each parser, the `runner` names that ask for it and the words in a command that give it away, checked in order.
const RUNNERS: &[(&str, &[&str], &[&str])] = &[
    ("cargo", &["cargo", "rust"], &["cargo "]),
    ("vitest", &["vitest", "vp"], &["vitest", "vp test", "vp run test"]),
    ("tsc", &["tsc", "typescript"], &["tsc", "typecheck"]),
    ("pytest", &["pytest"], &["pytest"]),
    ("go", &["go"], &["go test"]),
    ("jest", &["jest"], &["jest"]),
    ("lint", &["lint", "oxlint", "eslint"], &["oxlint", "eslint"]),
];

fn detect_runner(command: &str, explicit: Option<&str>) -> &'static str {
    let command = command.to_ascii_lowercase();
    let found = match explicit.map(str::to_ascii_lowercase) {
        Some(named) => RUNNERS.iter().find(|(_, names, _)| names.contains(&named.as_str())),
        None => RUNNERS.iter().find(|(_, _, words)| words.iter().any(|word| command.contains(word))),
    };
    found.map_or("generic", |(kind, ..)| kind)
}

/// Deterministically distill raw verification output into a compact, failure-focused report.
pub fn distill(
    command: &str,
    runner: Option<&str>,
    raw: &str,
    exit_code: i32,
    elapsed_ms: u128,
    log_path: Option<&Path>,
    timed_out: bool,
) -> String {
    let clean = strip_ansi(raw);
    let kind = detect_runner(command, runner);
    let passed = exit_code == 0;
    let status = if timed_out {
        "TIMED OUT"
    } else if passed {
        "PASSED"
    } else {
        "FAILED"
    };
    let header = format!("{status} (exit {exit_code}, {elapsed_ms}ms, parser={kind}): `{command}`");

    let body = match kind {
        "cargo" => distill_cargo(&clean, passed),
        "vitest" | "jest" => distill_js_tests(&clean, passed),
        "tsc" => distill_tsc(&clean, passed),
        "pytest" => distill_pytest(&clean, passed),
        "go" => distill_go(&clean, passed),
        "lint" => distill_lint(&clean, passed),
        _ => distill_generic(&clean, passed),
    };

    let mut out = if body.is_empty() { header } else { format!("{header}\n{body}") };
    if out.chars().count() > MAX_DISTILLED_CHARS {
        let cut: String = out.chars().take(MAX_DISTILLED_CHARS).collect();
        out = format!("{cut}\n… [distilled output capped at {MAX_DISTILLED_CHARS} chars]");
    }
    if let Some(path) = log_path {
        out.push_str(&format!("\nFull log: {}", path.to_string_lossy().replace('\\', "/")));
    }
    out
}

fn distill_cargo(text: &str, passed: bool) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let mut summary: Vec<String> = lines
        .iter()
        .filter(|l| l.starts_with("test result:") || l.trim_start().starts_with("Finished "))
        .map(|s| s.trim().to_owned())
        .collect();
    if passed {
        let warnings = lines.iter().filter(|l| l.starts_with("warning:") || l.starts_with("warning[")).count();
        if warnings > 0 {
            summary.push(format!("{warnings} compiler warnings"));
        }
        return summary.join("\n");
    }

    let is_error = |line: &str| line.starts_with("error[") || line.starts_with("error:");
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if is_error(line) {
            let (block, end) = take_block(&lines, i, line, 7, |next| is_error(next) || next.starts_with("warning"));
            if seen.insert(block.clone()) {
                out.push(block);
            }
            i = end;
            continue;
        }
        if line.trim_start().starts_with("---- ") && line.trim_end().ends_with(" stdout ----") {
            let (block, end) = take_block(&lines, i, line.trim(), 12, |next| {
                next.trim_start().starts_with("---- ") || next.trim() == "failures:" || next.starts_with("test result:")
            });
            out.push(block);
            i = end;
            continue;
        }
        i += 1;
    }
    if out.is_empty() {
        return distill_generic(text, false);
    }
    out.extend(summary);
    out.join("\n")
}

/// The block that line `start` opens, as `head`: at most `most` lines, up to one that `ends` it, blank ones left out.
/// With it, where it ended.
fn take_block(lines: &[&str], start: usize, head: &str, most: usize, ends: impl Fn(&str) -> bool) -> (String, usize) {
    let limit = lines.len().min(start + most);
    let end = (start + 1..limit).find(|&at| ends(lines[at])).unwrap_or(limit);
    let rest = lines[start + 1..end].iter().copied().filter(|line| !line.trim().is_empty());
    (std::iter::once(head).chain(rest).collect::<Vec<_>>().join("\n"), end)
}

/// The failures a parser found, or what the generic one makes of the output when it found none.
fn or_generic(failures: Vec<String>, text: &str) -> String {
    if failures.is_empty() { distill_generic(text, false) } else { failures.join("\n") }
}

fn distill_js_tests(text: &str, passed: bool) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let counts: Vec<String> = lines
        .iter()
        .filter(|l| {
            let t = l.trim();
            t.starts_with("Test Files") || t.starts_with("Tests ") || t.starts_with("Tests:") || t.starts_with("Test Suites:")
        })
        .map(|s| s.trim().to_owned())
        .collect();
    if passed {
        return counts.join("\n");
    }
    let mut failures = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let t = line.trim();
        if t.starts_with("FAIL ") || t.starts_with("× ") || t.starts_with("✕ ") || t.starts_with("● ") {
            let mut block = vec![t.to_owned()];
            for next in lines.iter().skip(idx + 1).take(6) {
                let nt = next.trim();
                if nt.is_empty() || nt.starts_with("FAIL ") || nt.starts_with("✓ ") || nt.starts_with("Test Files") {
                    break;
                }
                block.push(format!("  {nt}"));
            }
            failures.push(block.join("\n"));
        }
    }
    if failures.is_empty() {
        return distill_generic(text, false);
    }
    failures.extend(counts);
    failures.join("\n")
}

fn distill_tsc(text: &str, passed: bool) -> String {
    if passed {
        return "0 TypeScript errors.".into();
    }
    let mut seen = HashSet::new();
    let mut errs = Vec::new();
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        if !line.contains("error TS") {
            continue;
        }
        let mut error = line.trim().to_owned();
        // The indented lines under an error say which part of a type did not fit, the last of them most exactly.
        let mut why = Vec::new();
        while let Some(more) = lines.next_if(|next| next.starts_with("  ") && !next.trim().is_empty() && !next.contains("error TS")) {
            why.push(more.trim_end());
        }
        let skipped = why.len().saturating_sub(4);
        for more in why.into_iter().skip(skipped) {
            error.push('\n');
            error.push_str(more);
        }
        if seen.insert(error.clone()) {
            errs.push(error);
        }
    }
    if errs.is_empty() {
        distill_generic(text, false)
    } else {
        format!("{} unique TypeScript errors:\n{}", errs.len(), errs.into_iter().take(40).collect::<Vec<_>>().join("\n"))
    }
}

fn distill_pytest(text: &str, passed: bool) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let summary: Vec<String> = lines
        .iter()
        .filter(|l| l.contains(" passed") || l.contains(" failed") || l.starts_with("FAILED "))
        .map(|s| s.trim().to_owned())
        .collect();
    if passed {
        return summary.into_iter().last().unwrap_or_default();
    }
    let mut out: Vec<String> = lines
        .iter()
        .filter(|l| {
            let t = l.trim();
            t.starts_with("FAILED ") || t.starts_with("E   ") || t.starts_with("ERROR ")
        })
        .take(50)
        .map(|s| s.trim_end().to_owned())
        .collect();
    if out.is_empty() {
        return distill_generic(text, false);
    }
    if let Some(last) = summary.last() {
        out.push(last.clone());
    }
    out.join("\n")
}

fn distill_go(text: &str, passed: bool) -> String {
    let lines: Vec<&str> = text.lines().collect();
    if passed {
        let pkgs = lines.iter().filter(|l| l.starts_with("ok  ")).count();
        return format!("{pkgs} Go test packages passed.");
    }
    let out: Vec<String> = lines
        .iter()
        .filter(|l| {
            let t = l.trim();
            t.starts_with("--- FAIL:") || t.starts_with("FAIL") || t.contains("_test.go:")
        })
        .take(50)
        .map(|s| s.trim_end().to_owned())
        .collect();
    or_generic(out, text)
}

fn distill_lint(text: &str, passed: bool) -> String {
    if passed {
        return text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("0 lint issues.").trim().to_owned();
    }
    let mut seen = HashSet::new();
    let out: Vec<String> = text
        .lines()
        .filter(|l| {
            let t = l.trim().to_ascii_lowercase();
            t.contains("error") || t.contains("warning") || t.contains("× ") || t.contains("╭─[")
        })
        .map(|s| s.trim_end().to_owned())
        .filter(|s| seen.insert(s.clone()))
        .take(50)
        .collect();
    or_generic(out, text)
}

fn distill_generic(text: &str, passed: bool) -> String {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.is_empty() {
        return String::new();
    }
    if passed {
        return lines.iter().rev().take(6).rev().copied().collect::<Vec<_>>().join("\n");
    }
    let matched: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|l| {
            let t = l.to_ascii_lowercase();
            t.contains("error") || t.contains("fail") || t.contains("panic") || t.contains("exception")
        })
        .take(35)
        .collect();
    if !matched.is_empty() {
        return matched.join("\n");
    }
    lines.iter().rev().take(25).rev().copied().collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_ended_by_an_escape_does_not_swallow_the_rest() {
        assert_eq!(strip_ansi("a\n\x1b]8;;file:///x\x1b\\FAIL\x1b]8;;\x1b\\\nb\x1b]0;t\x07c"), "a\nFAIL\nbc");
    }


    #[cfg(unix)]
    #[tokio::test]
    async fn a_timed_out_command_takes_what_it_started_with_it() {
        let dir = tempfile::tempdir().unwrap();
        // The grandchild would write the file well after the command itself was ended.
        let (_, _, timed_out) = execute_shell("(sleep 2; touch survived) & wait", dir.path(), Duration::from_millis(300), &Notify::new()).await.unwrap();
        assert!(timed_out);
        tokio::time::sleep(Duration::from_millis(2_500)).await;
        assert!(!dir.path().join("survived").exists());
    }

    #[test]
    fn strip_ansi_removes_color_codes() {
        assert_eq!(strip_ansi("\x1b[31merror\x1b[0m: bad\r\n"), "error: bad\n");
    }

    #[test]
    fn cargo_parser_keeps_only_failures_and_deduplicates_errors() {
        let raw = "\
running 120 tests
test a ... ok
test b ... ok
test broken ... FAILED

failures:

---- broken stdout ----
thread 'broken' panicked at src/lib.rs:10:5:
assertion `left == right` failed
  left: 1
 right: 2

test result: FAILED. 119 passed; 1 failed; 0 ignored
";
        let out = distill("cargo test", None, raw, 101, 420, Some(Path::new("/tmp/a.log")), false);
        assert!(out.contains("FAILED (exit 101"), "{out}");
        assert!(out.contains("---- broken stdout ----"), "{out}");
        assert!(out.contains("119 passed; 1 failed"), "{out}");
        assert!(!out.contains("test a ... ok"), "passing lines must be stripped: {out}");
        assert!(out.contains("Full log: /tmp/a.log"), "{out}");

        let dup = "error[E0308]: mismatched types\n --> src/a.rs:1:1\nerror[E0308]: mismatched types\n --> src/a.rs:1:1\n";
        let out2 = distill("cargo check", None, dup, 101, 50, None, false);
        assert_eq!(out2.matches("error[E0308]").count(), 1, "{out2}");
    }

    /// A helper left running holds the pipe open; what the command said before it ended is still in the log.
    #[cfg(unix)]
    #[tokio::test]
    async fn output_survives_a_helper_that_outlives_the_command() {
        let (code, raw, timed_out) = execute_shell("echo said; (sleep 20) &", Path::new("/"), Duration::from_secs(10), &Notify::new()).await.unwrap();
        assert_eq!((code, raw.trim(), timed_out), (0, "said", false));
    }

    #[test]
    fn tsc_vitest_pytest_and_go_parsers_distill_cleanly() {
        let tsc = "src/a.ts(1,2): error TS2322: Type 'number' is not assignable to type 'string'.\nsrc/a.ts(1,2): error TS2322: Type 'number' is not assignable to type 'string'.\n";
        let tout = distill("tsc --noEmit", None, tsc, 2, 100, None, false);
        assert!(tout.contains("1 unique TypeScript errors"), "{tout}");
        let nested = "a.ts(1,2): error TS2322: Type 'A' is not assignable to type 'B'.\n  Types of property 'port' are incompatible.\n    Type 'string' is not assignable to type 'number'.\na.ts(9,1): error TS1005: ';' expected.\n";
        let nout = distill("tsc --noEmit", None, nested, 2, 100, None, false);
        assert!(nout.contains("2 unique") && nout.contains("Type 'string' is not assignable to type 'number'."), "{nout}");

        let vitest = " ✓ src/ok.test.ts (20 tests)\n FAIL src/bad.test.ts > fails\n   AssertionError: expected 1 to be 2\n Test Files  1 failed | 1 passed (2)\n Tests  1 failed | 20 passed (21)\n";
        let vout = distill("vp test", None, vitest, 1, 200, None, false);
        assert!(vout.contains("FAIL src/bad.test.ts"), "{vout}");
        assert!(!vout.contains("src/ok.test.ts"), "{vout}");

        let pytest = "test_ok.py ....\nFAILED test_bad.py::test_x - AssertionError\nE   assert 1 == 2\n1 failed, 4 passed in 0.2s\n";
        let pout = distill("pytest", None, pytest, 1, 80, None, false);
        assert!(pout.contains("FAILED test_bad.py::test_x"), "{pout}");
        assert!(!pout.contains("test_ok.py"), "{pout}");

        let go = "ok  \tpkg/a\t0.1s\n--- FAIL: TestX (0.00s)\n    x_test.go:12: want 1\nFAIL\tpkg/b\t0.1s\n";
        let gout = distill("go test ./...", None, go, 1, 90, None, false);
        assert!(gout.contains("--- FAIL: TestX"), "{gout}");
        assert!(!gout.contains("pkg/a"), "{gout}");
    }

    /// A session in a project folder, which the host may work in.
    fn session(permission: Permission) -> (tempfile::TempDir, Arc<Host>, crate::protocol::ThreadSummary) {
        let (dir, host) = crate::host::test_host();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo = repo.to_string_lossy();
        let project = host.db.add_project(&repo, "repo", true).unwrap();
        let mut thread = crate::host::new_thread(&repo, Some(project), crate::harness::Harness::Claude);
        thread.permission = Some(permission);
        host.db.insert_thread(&thread).unwrap();
        (dir, host, thread)
    }

    #[tokio::test]
    async fn read_only_session_cannot_run_check() {
        let (_dir, host, thread) = session(Permission::ReadOnly);
        let err = run_check(&host, &thread.id, &json!({"command": "echo hi"}), crate::store::now() + 60, &Notify::new()).await.unwrap_err();
        assert!(err.contains("ReadOnly"), "{err}");
    }

    #[tokio::test]
    async fn full_access_session_runs_check_and_saves_log() {
        let (_dir, host, thread) = session(Permission::FullAccess);
        let out = run_check(&host, &thread.id, &json!({"command": "echo ok"}), crate::store::now() + 60, &Notify::new()).await.unwrap();
        assert!(out.contains("PASSED (exit 0"), "{out}");
        assert!(out.contains("Full log:"), "{out}");
    }

    #[tokio::test]
    async fn a_check_cancelled_before_it_begins_starts_nothing() {
        let stop = Notify::new();
        stop.notify_one();
        // A folder that is not there fails any attempt to start.
        let ended = execute_shell("echo hi", Path::new("not-a-folder"), Duration::from_secs(5), &stop).await;
        assert_eq!(ended.unwrap_err(), CANCELLED);
    }

    #[tokio::test]
    async fn a_cancelled_check_takes_what_its_command_started_with_it() {
        let dir = tempfile::tempdir().unwrap();
        let command = if cfg!(windows) {
            "'x' > started; powershell -NoProfile -Command \"Start-Sleep 3; 'x' > survived\""
        } else {
            "touch started; (sleep 3; touch survived) & wait"
        };
        let checks = Checks::default();
        let stop = checks.begin("t", "id");
        let run = execute_shell(command, dir.path(), Duration::from_secs(60), &stop);
        let cancel = async {
            while !dir.path().join("started").exists() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            checks.cancel("t", Some("id"));
        };
        let (ended, ()) = tokio::join!(run, cancel);
        assert_eq!(ended.unwrap_err(), CANCELLED);
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(!dir.path().join("survived").exists());
    }

    #[tokio::test]
    async fn consecutive_check_failures_tip_advisor_and_reset_on_pass() {
        let (_dir, host, thread) = session(Permission::FullAccess);
        *host.harnesses.lock().unwrap() = vec![crate::host::listed_harness("claude", "Claude Code", &[("claude-opus-4-6", "Opus")])];

        let fail_cmd = if cfg!(windows) { "exit 1" } else { "false" };
        let f1 = run_check(&host, &thread.id, &json!({"command": fail_cmd}), crate::store::now() + 60, &Notify::new()).await.unwrap();
        assert!(!f1.contains("ask_advisor"), "{f1}");
        let f2 = run_check(&host, &thread.id, &json!({"command": fail_cmd}), crate::store::now() + 60, &Notify::new()).await.unwrap();
        assert!(!f2.contains("consecutive check failures"), "{f2}");
        let f3 = run_check(&host, &thread.id, &json!({"command": fail_cmd}), crate::store::now() + 60, &Notify::new()).await.unwrap();
        assert!(f3.contains("Three consecutive check failures") && f3.contains("ask_advisor"), "{f3}");
        let f4 = run_check(&host, &thread.id, &json!({"command": fail_cmd}), crate::store::now() + 60, &Notify::new()).await.unwrap();
        assert!(f4.contains("Four consecutive check failures") && f4.contains("Pause and call `ask_advisor`"), "{f4}");

        let ok = run_check(&host, &thread.id, &json!({"command": "echo ok"}), crate::store::now() + 60, &Notify::new()).await.unwrap();
        assert!(ok.contains("PASSED"), "{ok}");
        assert_eq!(host.db.thread_meta(&thread.id)["consecutiveCheckFailures"], json!(0));
    }
}
