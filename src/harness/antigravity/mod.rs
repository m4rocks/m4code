//! Google Antigravity, which speaks ACP itself (`agy acp`). It resumes a session without replaying it, as T3 Code
//! found, so an old Antigravity conversation opens empty and carries on from where it was.

pub mod limits;
pub mod read_only;

use super::subagents::Provider;
use crate::panels::logos;

#[cfg(feature = "adapter-antigravity")]
use super::subagents::Agent;

#[cfg(feature = "adapter-antigravity")]
use super::{Adapter, Reopen};
#[cfg(feature = "adapter-antigravity")]
use self::background::{background_update, task_finished};

/// Text generation uses the unmodified harness with supported hooks denying every tool.
#[cfg(feature = "adapter-antigravity")]
fn text_generation_launch(launch: &mut super::acp::Launch, data: &std::path::Path) -> Result<serde_json::Value, String> {
    let gemini = read_only::prepare_text_generation(data)
        .map_err(|e| format!("Could not prepare Antigravity text generation: {e}"))?;
    launch.args.extend(["--gemini-dir".into(), gemini.to_string_lossy().into_owned()]);
    launch.env.push(("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into()));
    Ok(serde_json::Value::Null)
}

#[cfg(feature = "adapter-antigravity")]
pub const ADAPTER: Adapter = Adapter {
    name: "Antigravity",
    server_name: "agy",
    server: || super::subagent_server(Agent::Antigravity),
    reopen: Reopen::Resume,
    delete_model_session: false,
    compact_command: Some("compact"),
    default_models: || super::default_model_entry(super::Harness::Antigravity),
    steers: false,
    prepare: |input, plan| {
        if let Some(edits) = input.child_edits {
            plan.args = super::runner::antigravity_args(&super::child_request(Agent::Antigravity, input, edits))?;
        }
        Ok(())
    },
    configure_mcp: super::stdio_mcp,
    launch_args: |_, full_access| {
        if full_access { vec!["--dangerously-skip-permissions".into()] } else { Vec::new() }
    },
    modes: [Some("plan"), Some("auto"), Some("default")],
    mode_aliases: &[("default", super::Permission::Auto), ("accept-edits", super::Permission::Auto)],
    full_access_relaunch: true,
    native_compaction_managed: false,
    fallback_question: false,
    discover: |_| super::runner::locate(Agent::Antigravity),
    custom_path: false,
    probe_env: super::no_probe_env,
    config_root: |home| home.join(".gemini").join("config"),
    global_skills: |home| home.join(".gemini/config/skills"),
    project_skills: ".agents/skills",
    hidden_commands: &["grill-me", "browser", "goal", "schedule", "learn", "boost"],
    worktree: super::WorktreeHooks::DEFAULT,
    protocol: super::ProtocolHooks {
        background: Some(super::BackgroundHooks { from_update: background_update, finished: task_finished, live_execute_tools: true }),
        ..super::ProtocolHooks::DEFAULT
    },
    sign_in: super::SignIn {
        program: "agy",
        locate: |_| super::find("agy"),
        args: &[],
        session_hint: "Run `agy` and sign in, then retry the session.",
        run_hint: "Antigravity isn't signed in. Run `agy` and sign in, then try again.",
    },
    usage: Some(super::UsageSource {
        read: |_| limits::read(&super::runner::locate(Agent::Antigravity).ok_or("agy was not found")?, &crate::datadir::data_dir()),
        every: Some(std::time::Duration::from_secs(300)),
        after_turn: true,
        live: None,
    }),
    text_generation_launch,
    probe_session_meta: None,
    copies_skills: true,
    capabilities: super::capabilities::Capabilities::ALL,
    mcp_off: &[crate::mcp::PREFER_OWN_TOOLS],
    reports: None,
    native_sessions: None,
    tidy: || {},
};

#[cfg(feature = "adapter-antigravity")]
mod background {
    use super::super::{BackgroundTask, BackgroundUpdate, background_output_texts, background_task_label, tool_output_texts};
    use serde_json::Value;
    use std::path::PathBuf;
    const BG_TASK_PREFIX: &str = "Tool is running as a background task with task id:";
    const BG_TASK_LOG_PREFIX: &str = "Task logs are available at:";

    fn background_task_from_tool(call: &super::super::thread::ToolCall) -> Option<BackgroundTask> {
        let texts = tool_output_texts(call);
        let task_id = texts.iter().find_map(|text| {
            let rest = text.split_once(BG_TASK_PREFIX)?.1.trim_start();
            let id = rest.split_whitespace().next()?.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | '.'));
            (!id.is_empty()).then(|| id.to_string())
        })?;
        let log_path = texts.iter().find_map(|text| {
            let rest = text.split_once(BG_TASK_LOG_PREFIX)?.1.trim_start();
            let raw = rest.lines().next()?.trim();
            let path = raw.strip_prefix("file://").unwrap_or(raw);
            (!path.is_empty()).then(|| PathBuf::from(path))
        });
        let label = background_task_label(call);
        Some(BackgroundTask { id: task_id, label, log_path })
    }

    pub(super) fn background_update(call: &super::super::thread::ToolCall, update: &Value) -> BackgroundUpdate {
        if update.get("rawOutput").is_none() && update.get("content").is_none() {
            return BackgroundUpdate::default();
        }
        let started = (call.kind == "execute").then(|| background_task_from_tool(call)).flatten();
        let output = background_output_texts(call, update);
        BackgroundUpdate { started, finished: Vec::new(), output }
    }

    pub(super) fn task_finished(text: &str, task_id: &str) -> bool {
        if text.contains("No background tasks are currently running")
            || text.contains("All your subagents and background tasks have been stopped")
        {
            return true;
        }
        text.lines().any(|line| {
            let Some((_, rest)) = line.split_once(task_id) else { return false };
            let status = rest.trim_start_matches(['"', '\'', ')', ']', ':', ' ']).to_ascii_lowercase();
            ["finished", "canceled", "cancelled", "killed", "exited"].iter()
                .any(|word| status.strip_prefix(word).is_some_and(|tail| tail.is_empty() || tail.starts_with([' ', '.', ':'])))
        })
    }

}

/// How this agent runs as a custom subagent (`harness/subagents.rs`).
pub const PROVIDER: Provider = Provider {
    dashboard_url: Some("https://antigravity.google.com/remote?settingsOpen=true&settingsScreen=Models"),
    color: |t| t.antigravity,
    marks: logos::antigravity_marks,
    name: "Antigravity",
    key: "antigravity",
    task_name: "Google Antigravity",
    triggers: "Antigravity, Gemini",
    program: "agy",
    args: &["acp"],
    windows_fallback: Some("agy/bin/agy.exe"),
    server: "agy",
    missing: "agy was not found. Antigravity subagents need the Antigravity CLI installed.",
    warning: None,
    cross_harness_default: true,
    task_args: super::runner::antigravity_args,
    environment: super::runner::no_env,
    config_options: super::runner::antigravity_options,
    inbox_without_steering: false,
    steering_prompt_required: false,
    deferred_tool_target: false,
    // agy gives a command about ten seconds, then moves it to the background and ends the turn.
    resumes_after_background: true,
};

#[cfg(all(test, feature = "adapter-antigravity"))]
mod tests {
    use super::*;

    #[test]
    fn text_generation_uses_an_isolated_hook_that_denies_tools() {
        let data = tempfile::tempdir().unwrap();
        let mut launch = super::super::acp::Launch {
            program: "agy".into(), args: vec!["acp".into()], cwd: data.path().to_path_buf(), env: vec![],
        };
        (ADAPTER.text_generation_launch)(&mut launch, data.path()).unwrap();
        let gemini = data.path().join("antigravity-text-generation");
        assert_eq!(launch.args, ["acp", "--gemini-dir", gemini.to_str().unwrap()]);
        let hooks: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(gemini.join("config/hooks.json")).unwrap()).unwrap();
        let group = &hooks["m4code-read-only"]["PreToolUse"][0];
        assert_eq!(group["matcher"], "*");
        let script = group["hooks"][0]["command"].as_str().unwrap().trim_matches('"');
        let mut command = if cfg!(windows) {
            let mut command = std::process::Command::new("cmd");
            command.arg("/c").arg(script);
            command
        } else {
            std::process::Command::new(script)
        };
        let output = command.stdin(std::process::Stdio::null()).output().unwrap();
        assert!(output.status.success());
        let answer: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(answer["decision"], "deny");
        assert!(!gemini.join("config/skills").exists());
    }
}
