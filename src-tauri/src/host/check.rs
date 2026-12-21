//! Cross-harness structured verification runner (`run_check` MCP tool).
//!
//! Runs a build, typecheck, lint, or test command in the session workspace, parses known tool output
//! deterministically in Rust into a compact failure-only summary, and writes the full raw log under m4code's data
//! folder so the agent can read more on demand.
//!
//! Security invariant: `run_check` is explicitly excluded from `mcp::is_own_tool` and `mcp::allowed_tools` auto-approval
//! and strictly enforces the session's `Permission` (`ReadOnly` refused, `Ask` prompts the user, `FullAccess` runs).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::Host;
use super::session::{Asker, Command};
use crate::harness::acp::{ElicitationField, ElicitationKind, ElicitationOption};
use crate::harness::permission::Permission;
use crate::protocol::PendingRequest;

const DEFAULT_TIMEOUT_SECS: u64 = 120;
const MAX_TIMEOUT_SECS: u64 = 300;
const MAX_DISTILLED_CHARS: usize = 6_000;
const MAX_RAW_BYTES: usize = 2 * 1024 * 1024;
const MAX_LOG_FILES: usize = 80;

pub async fn run_check(host: &Arc<Host>, asking: &str, args: &Value, deadline: i64) -> Result<String, String> {
    let command = args["command"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Pass a non-empty `command` to run.")?;
    let thread = host.db.thread(asking).ok_or("m4code doesn't know this session.")?;
    let settings = host.settings();
    // Match `subagents::spawn`: a missing permission never escalates past the configured default or ReadOnly.
    let permission = thread.permission.or(settings.new_session.permission_mode).unwrap_or(Permission::ReadOnly);
    match permission {
        Permission::ReadOnly => {
            return Err("run_check cannot execute commands in ReadOnly mode.".into());
        }
        Permission::Auto => {
            approve_command(host, asking, command, &thread.cwd, deadline).await?;
        }
        Permission::FullAccess => {}
    }

    let root = super::workers::files::guarded(host, &thread.cwd).map_err(|e| e.message)?;
    let cwd = match args["cwd"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        Some(sub) => {
            let candidate = Path::new(sub);
            let joined = if candidate.is_absolute() { candidate.to_path_buf() } else { root.join(candidate) };
            let canonical = dunce::canonicalize(&joined).map_err(|_| format!("Folder not found: {sub}"))?;
            if !canonical.starts_with(&root) || !canonical.is_dir() {
                return Err(format!("`cwd` must be a folder inside the session workspace: {sub}"));
            }
            canonical
        }
        None => root,
    };

    let requested_secs = args["timeout_seconds"].as_u64().unwrap_or(DEFAULT_TIMEOUT_SECS).clamp(5, MAX_TIMEOUT_SECS);
    let remaining_secs = u64::try_from(deadline.saturating_sub(crate::store::now()).saturating_sub(2)).unwrap_or(0);
    if remaining_secs == 0 {
        return Err("No time remaining before the tool deadline.".into());
    }
    let timeout = Duration::from_secs(requested_secs.min(remaining_secs));

    let started = Instant::now();
    let (exit_code, raw, timed_out) = execute_shell(command, &cwd, timeout).await?;
    let elapsed_ms = started.elapsed().as_millis();

    let log_path = write_log(&host.data, command, &cwd, &raw);
    let runner = args["runner"].as_str().map(str::trim).filter(|s| !s.is_empty());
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

async fn approve_command(host: &Arc<Host>, asking: &str, command: &str, cwd: &str, deadline: i64) -> Result<(), String> {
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
    let wait_secs = u64::try_from(deadline.saturating_sub(crate::store::now()).saturating_sub(2)).unwrap_or(0);
    if wait_secs == 0 {
        return Err("Timed out before command approval could be answered.".into());
    }
    match tokio::time::timeout(Duration::from_secs(wait_secs), answer).await {
        Ok(Ok(answers)) if answers.get("answer").and_then(Value::as_str) == Some("allow") => Ok(()),
        Ok(Ok(_)) => Err("The user declined run_check for this command.".into()),
        Ok(Err(_)) => Err("The approval prompt closed before an answer arrived.".into()),
        Err(_) => {
            session.send(Command::Defer(id));
            Err("Timed out waiting for command approval.".into())
        }
    }
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(mut reader: R, limit: usize) -> Vec<u8> {
    use tokio::io::AsyncReadExt;
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < limit {
                    let take = n.min(limit - out.len());
                    out.extend_from_slice(&buf[..take]);
                }
            }
        }
    }
    out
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

async fn execute_shell(command: &str, cwd: &Path, timeout: Duration) -> Result<(i32, String, bool), String> {
    let mut cmd = if cfg!(windows) {
        let mut c = std::process::Command::new("powershell");
        c.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        c
    } else {
        let mut c = std::process::Command::new("sh");
        c.args(["-c", command]);
        c
    };
    cmd.current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::platform::no_window(&mut cmd);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut cmd = tokio::process::Command::from(cmd);
    cmd.kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| format!("Could not start command: {e}"))?;
    let pid = child.id();
    let out_task = child.stdout.take().map(|r| tokio::spawn(read_capped(r, MAX_RAW_BYTES)));
    let err_task = child.stderr.take().map(|r| tokio::spawn(read_capped(r, MAX_RAW_BYTES)));

    let (exit_code, timed_out) = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) => (status.code().unwrap_or(-1), false),
        Ok(Err(e)) => return Err(format!("Command failed to run: {e}")),
        Err(_) => {
            kill_tree_by_pid(pid);
            let _ = child.kill().await;
            let _ = child.wait().await;
            (-1, true)
        }
    };

    let stdout = match out_task {
        Some(h) => tokio::time::timeout(Duration::from_secs(2), h).await.ok().and_then(Result::ok).unwrap_or_default(),
        None => Vec::new(),
    };
    let stderr = match err_task {
        Some(h) => tokio::time::timeout(Duration::from_secs(2), h).await.ok().and_then(Result::ok).unwrap_or_default(),
        None => Vec::new(),
    };
    let mut combined = String::from_utf8_lossy(&stdout).into_owned();
    if !stderr.is_empty() {
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(&String::from_utf8_lossy(&stderr));
    }
    if timed_out {
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(&format!("Command timed out after {}s.", timeout.as_secs()));
    }
    Ok((exit_code, combined, timed_out))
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
    if files.len() <= MAX_LOG_FILES {
        return;
    }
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
                    for ch in chars.by_ref() {
                        if ch == '\x07' {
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

fn detect_runner<'a>(command: &str, explicit: Option<&'a str>) -> &'a str {
    if let Some(r) = explicit {
        return match r.to_ascii_lowercase().as_str() {
            "cargo" | "rust" => "cargo",
            "vitest" | "vp" => "vitest",
            "tsc" | "typescript" => "tsc",
            "pytest" => "pytest",
            "go" => "go",
            "jest" => "jest",
            "lint" | "oxlint" | "eslint" => "lint",
            _ => "generic",
        };
    }
    let lower = command.to_ascii_lowercase();
    if lower.contains("cargo ") {
        "cargo"
    } else if lower.contains("vitest") || lower.contains("vp test") || lower.contains("vp run test") {
        "vitest"
    } else if lower.contains("tsc") || lower.contains("typecheck") {
        "tsc"
    } else if lower.contains("pytest") {
        "pytest"
    } else if lower.contains("go test") {
        "go"
    } else if lower.contains("jest") {
        "jest"
    } else if lower.contains("oxlint") || lower.contains("eslint") {
        "lint"
    } else {
        "generic"
    }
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
    let status = if timed_out {
        "TIMED OUT"
    } else if exit_code == 0 {
        "PASSED"
    } else {
        "FAILED"
    };
    let header = format!("{status} (exit {exit_code}, {elapsed_ms}ms, parser={kind}): `{command}`");

    let body = match kind {
        "cargo" => distill_cargo(&clean, exit_code == 0),
        "vitest" | "jest" => distill_js_tests(&clean, exit_code == 0),
        "tsc" => distill_tsc(&clean, exit_code == 0),
        "pytest" => distill_pytest(&clean, exit_code == 0),
        "go" => distill_go(&clean, exit_code == 0),
        "lint" => distill_lint(&clean, exit_code == 0),
        _ => distill_generic(&clean, exit_code == 0),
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

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if line.starts_with("error[") || line.starts_with("error:") {
            let mut block = vec![line.to_owned()];
            let mut j = i + 1;
            while j < lines.len() && j < i + 7 {
                let next = lines[j];
                if next.starts_with("error[") || next.starts_with("error:") || next.starts_with("warning") {
                    break;
                }
                if !next.trim().is_empty() {
                    block.push(next.to_owned());
                }
                j += 1;
            }
            let joined = block.join("\n");
            if seen.insert(joined.clone()) {
                out.push(joined);
            }
            i = j;
            continue;
        }
        if line.trim_start().starts_with("---- ") && line.trim_end().ends_with(" stdout ----") {
            let mut block = vec![line.trim().to_owned()];
            let mut j = i + 1;
            while j < lines.len() && j < i + 12 {
                let next = lines[j];
                if next.trim_start().starts_with("---- ") || next.trim() == "failures:" || next.starts_with("test result:") {
                    break;
                }
                if !next.trim().is_empty() {
                    block.push(next.to_owned());
                }
                j += 1;
            }
            out.push(block.join("\n"));
            i = j;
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
    for line in text.lines() {
        if line.contains("error TS") && seen.insert(line.trim().to_owned()) {
            errs.push(line.trim().to_owned());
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
    if out.is_empty() { distill_generic(text, false) } else { out.join("\n") }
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
    if out.is_empty() { distill_generic(text, false) } else { out.join("\n") }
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

    #[cfg(unix)]
    #[tokio::test]
    async fn a_timed_out_command_takes_what_it_started_with_it() {
        let dir = tempfile::tempdir().unwrap();
        // The grandchild would write the file well after the command itself was ended.
        let (_, _, timed_out) = execute_shell("(sleep 2; touch survived) & wait", dir.path(), Duration::from_millis(300)).await.unwrap();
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

    #[test]
    fn tsc_vitest_pytest_and_go_parsers_distill_cleanly() {
        let tsc = "src/a.ts(1,2): error TS2322: Type 'number' is not assignable to type 'string'.\nsrc/a.ts(1,2): error TS2322: Type 'number' is not assignable to type 'string'.\n";
        let tout = distill("tsc --noEmit", None, tsc, 2, 100, None, false);
        assert!(tout.contains("1 unique TypeScript errors"), "{tout}");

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

    #[tokio::test]
    async fn read_only_session_cannot_run_check() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        let mut thread = super::super::new_thread(dir.path().to_str().unwrap(), None, crate::harness::Harness::Claude);
        thread.permission = Some(Permission::ReadOnly);
        host.db.insert_thread(&thread).unwrap();
        let err = run_check(&host, &thread.id, &json!({"command": "echo hi"}), crate::store::now() + 60).await.unwrap_err();
        assert!(err.contains("ReadOnly"), "{err}");
    }

    #[tokio::test]
    async fn full_access_session_runs_check_and_saves_log() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        let repo_str = repo.to_string_lossy().into_owned();
        let project_id = host.db.add_project(&repo_str, "repo", true).unwrap();
        let mut thread = super::super::new_thread(&repo_str, Some(project_id), crate::harness::Harness::Claude);
        thread.permission = Some(Permission::FullAccess);
        host.db.insert_thread(&thread).unwrap();
        let out = run_check(&host, &thread.id, &json!({"command": "echo ok"}), crate::store::now() + 60).await.unwrap();
        assert!(out.contains("PASSED (exit 0"), "{out}");
        assert!(out.contains("Full log:"), "{out}");
    }

    #[tokio::test]
    async fn consecutive_check_failures_tip_advisor_and_reset_on_pass() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        *host.harnesses.lock().unwrap() = serde_json::from_value(json!([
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
        let repo_str = repo.to_string_lossy().into_owned();
        let project_id = host.db.add_project(&repo_str, "repo", true).unwrap();
        let mut thread = super::super::new_thread(&repo_str, Some(project_id), crate::harness::Harness::Claude);
        thread.permission = Some(Permission::FullAccess);
        host.db.insert_thread(&thread).unwrap();

        let fail_cmd = if cfg!(windows) { "exit 1" } else { "false" };
        let f1 = run_check(&host, &thread.id, &json!({"command": fail_cmd}), crate::store::now() + 60).await.unwrap();
        assert!(!f1.contains("ask_advisor"), "{f1}");
        let f2 = run_check(&host, &thread.id, &json!({"command": fail_cmd}), crate::store::now() + 60).await.unwrap();
        assert!(!f2.contains("consecutive check failures"), "{f2}");
        let f3 = run_check(&host, &thread.id, &json!({"command": fail_cmd}), crate::store::now() + 60).await.unwrap();
        assert!(f3.contains("Three consecutive check failures") && f3.contains("ask_advisor"), "{f3}");
        let f4 = run_check(&host, &thread.id, &json!({"command": fail_cmd}), crate::store::now() + 60).await.unwrap();
        assert!(f4.contains("Four consecutive check failures") && f4.contains("Pause and call `ask_advisor`"), "{f4}");

        let ok = run_check(&host, &thread.id, &json!({"command": "echo ok"}), crate::store::now() + 60).await.unwrap();
        assert!(ok.contains("PASSED"), "{ok}");
        assert_eq!(host.db.thread_meta(&thread.id)["consecutiveCheckFailures"], json!(0));
    }
}
