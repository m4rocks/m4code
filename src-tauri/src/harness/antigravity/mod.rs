//! Google Antigravity, which speaks ACP itself (`agy acp`). It resumes a session without replaying it, as T3 Code
//! found, so an old Antigravity conversation opens empty and carries on from where it was.

pub mod limits;
pub mod read_only;

use super::subagents::Provider;

use super::subagents::Agent;

use super::{Adapter, Reopen};
use self::background::{background_update, task_finished};

/// Text generation uses the unmodified harness with supported hooks denying every tool.
fn text_generation_launch(launch: &mut super::acp::Launch, data: &std::path::Path) -> Result<serde_json::Value, String> {
    let gemini = read_only::prepare_text_generation(data)
        .map_err(|e| format!("Could not prepare Antigravity text generation: {e}"))?;
    launch.args.extend(["--gemini-dir".into(), gemini.to_string_lossy().into_owned()]);
    launch.env.push(("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into()));
    Ok(serde_json::Value::Null)
}

const ANTIGRAVITY_TERMS: super::capabilities::Terms = super::capabilities::Terms::Allowed {
    url: "https://antigravity.google/terms",
    sentence: "Running the unmodified Antigravity harness through its supported interfaces (ACP, subagent, headless CLI, MCP, skills, and hooks) is permitted.",
};

const ANTIGRAVITY_CAPABILITIES: super::capabilities::Capabilities = {
    use super::capabilities::{Capabilities, Fact};
    Capabilities {
        models: Fact::supported(ANTIGRAVITY_TERMS, "antigravity::models_catalog"),
        modes: Fact::supported(ANTIGRAVITY_TERMS, "permission::each_harness_runs_the_three_permissions_in_these_modes"),
        effort: Fact::unsupported("Antigravity does not expose a per-turn thinking effort control.", ANTIGRAVITY_TERMS),
        mcp: Fact::supported(ANTIGRAVITY_TERMS, "antigravity::configure_mcp"),
        images: Fact::supported(ANTIGRAVITY_TERMS, "session::image_attachments"),
        steering: Fact::supported(ANTIGRAVITY_TERMS, "session::decide_steer"),
        compaction: Fact::supported(ANTIGRAVITY_TERMS, "session::compact"),
        usage: Fact::supported(ANTIGRAVITY_TERMS, "antigravity::limits::reads_usage"),
        windowing: Fact::supported(ANTIGRAVITY_TERMS, "session::context_usage"),
        rewind: Fact::supported(ANTIGRAVITY_TERMS, "rpc::rewind"),
        fork: Fact::supported(ANTIGRAVITY_TERMS, "rpc::fork"),
        subagents: Fact::supported(ANTIGRAVITY_TERMS, "capabilities::antigravity_allows_conversation_actions_and_cross_harness_work"),
        text_generation: Fact::supported(ANTIGRAVITY_TERMS, "antigravity::text_generation_launch"),
        plans: Fact::supported(ANTIGRAVITY_TERMS, "thread::plan_updates"),
    }
};

pub const ADAPTER: Adapter = Adapter {
    installer: super::Installer::Antigravity,
    name: "Antigravity",
    server_name: "agy",
    server: || super::subagent_server(Agent::Antigravity),
    reopen: Reopen::Resume,
    probe_each_model: true,
    live_effort_safe: true,
    delete_model_session: false,
    prepare: |input, plan| {
        if let Some(edits) = input.child_edits {
            plan.args = super::runner::antigravity_args(&super::child_request(Agent::Antigravity, input, edits))?;
        }
        Ok(())
    },
    configure_mcp: super::stdio_mcp,
    launch_args: super::no_launch_args,
    // agy has no mode that skips its prompts (it rejects `yolo`), so Full Access runs in `default` and the host
    // approves its tool prompts, as T3 Code does; a switch then takes effect at once, without relaunching agy.
    modes: super::Modes {
        read_only: super::Mode::Native("plan"),
        auto: super::Mode::Native("auto"),
        full_access: super::Mode::HostApproved("default"),
        aliases: &[("accept-edits", super::Permission::Auto)],
    },
    discover: |_| super::runner::locate(Agent::Antigravity),
    custom_path: false,
    probe_env: super::no_probe_env,
    config_root: |home| home.join(".gemini").join("config"),
    global_skills: |home| home.join(".gemini/config/skills"),
    project_skills: ".agents/skills",
    hidden_commands: &["grill-me", "browser", "goal", "schedule", "learn", "boost"],
    reset_commands: &["clear"],
    worktree: super::WorktreeHooks::DEFAULT,
    protocol: super::ProtocolHooks {
        background: Some(super::BackgroundHooks { from_update: background_update, finished: task_finished }),
        live_execute_tools: true,
        session_meta: system_prompt_append,
        live_steering: |init| {
            if steers_with_prompt(init) {
                super::LiveSteering::Prompt
            } else {
                super::LiveSteering::FollowUp
            }
        },
        ..super::ProtocolHooks::DEFAULT
    },
    sign_in: super::SignIn {
        program: "agy",
        locate: |_| super::find("agy"),
        args: &["login"],
        logout_args: &["logout"],
        session_hint: "Run `agy login` and sign in, then retry the session.",
        run_hint: "Antigravity isn't signed in. Run `agy login` and sign in, then try again.",
    },
    usage: Some(super::UsageSource {
        read: |_| limits::read(&super::runner::locate(Agent::Antigravity).ok_or("agy was not found")?, &crate::datadir::data_dir()),
        every: Some(std::time::Duration::from_secs(120)),
        after_turn: true,
        live: None,
    }),
    text_generation_launch,
    probe_session_meta: None,
    copies_skills: true,
    capabilities: ANTIGRAVITY_CAPABILITIES,
    steering: super::SteeringMode::Active,
    steering_interrupts_tools: false,
    steering_accepts_attachments: true,
    steering_reason: None,
    mcp_off: &[crate::mcp::PREFER_OWN_TOOLS],
    reports: None,
    native_sessions: None,
    tidy: || {},
};

/// The release from which agy treats a concurrent `session/prompt` during a running turn as a mid-turn steer.
const PROMPT_STEERING_RELEASE: [u64; 3] = [1, 5, 0];

/// The release from which agy loads a client's MCP server up front when `_meta` names it eager.
const EAGER_MCP_SERVERS_RELEASE: [u64; 3] = [1, 5, 26];

fn steers_with_prompt(initialized: &serde_json::Value) -> bool {
    version_of(initialized).is_some_and(|version| version >= PROMPT_STEERING_RELEASE)
}

/// agy writes an MCP server's instructions to `instructions.md` and only points its prompt at the file, which the model
/// rarely opens, so m4code's instructions (links, generative UI, its tools) go into the system prompt itself. agy says
/// at `initialize` that it takes them (`agentCapabilities._meta.antigravity.systemPrompt.append`, 1.5 and later); an
/// agy that does not say so is sent none. From 1.5.26 it also loads m4code's MCP server eagerly, so the model sees
/// m4code's tools themselves rather than reaching them through `call_mcp_tool`. Both as T3 Code does.
fn system_prompt_append(initialized: &serde_json::Value, instructions: &str) -> Option<serde_json::Value> {
    let mut antigravity = serde_json::Map::new();
    if initialized["agentCapabilities"]["_meta"]["antigravity"]["systemPrompt"]["append"] == true {
        antigravity.insert("systemPrompt".into(), serde_json::json!({ "append": instructions }));
    }
    if version_of(initialized).is_some_and(|version| version >= EAGER_MCP_SERVERS_RELEASE) {
        antigravity.insert("eagerMcpServers".into(), serde_json::json!(["m4code"]));
    }
    (!antigravity.is_empty()).then(|| serde_json::json!({ "antigravity": antigravity }))
}

/// `1.5.29` from `agentInfo.version`, ignoring anything after the third number (`1.5.29-beta`).
fn version_of(initialized: &serde_json::Value) -> Option<[u64; 3]> {
    let text = initialized["agentInfo"]["version"].as_str()?;
    let mut parts = text.trim().trim_start_matches('v').split(['.', '-', '+']).map(str::parse::<u64>);
    Some([parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?])
}

pub(crate) fn spawned_subagent_id(text: &str) -> Option<String> {
    let rest = text.split_once("Created the following subagent:")?.1;
    let start = rest.find('{')?;
    let end = rest[start..].find('}')? + start + 1;
    let parsed: serde_json::Value = serde_json::from_str(&rest[start..end]).ok()?;
    parsed["conversationId"]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(String::from)
}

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
    task_name: "Google Antigravity",
    triggers: "Antigravity, Gemini",
    program: "agy",
    args: &["acp"],
    windows_fallback: Some("agy/bin/agy.exe"),
    server: "agy",
    missing: "agy was not found. Antigravity subagents need the Antigravity CLI installed.",
    cross_harness_default: true,
    task_args: super::runner::antigravity_args,
    environment: super::runner::no_env,
    config_options: super::runner::antigravity_options,
    steering: super::SteeringMode::QueueOnly,
    deferred_tool_target: false,
    // agy gives a command about ten seconds, then moves it to the background and ends the turn.
    resumes_after_background: true,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instructions_go_into_the_system_prompt_only_when_agy_offers_it() {
        let offered = serde_json::json!({ "agentInfo": { "version": "1.5.29" }, "agentCapabilities": { "_meta": { "antigravity": { "systemPrompt": { "append": true } } } } });
        let meta = (ADAPTER.protocol.session_meta)(&offered, "Links: link everything.").unwrap();
        assert_eq!(meta["antigravity"]["systemPrompt"]["append"], "Links: link everything.");

        let silent = serde_json::json!({ "agentInfo": { "version": "1.4.0" }, "agentCapabilities": {} });
        assert!((ADAPTER.protocol.session_meta)(&silent, "Links: link everything.").is_none());
    }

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

    #[test]
    fn extracts_conversation_id_from_invoke_subagent_launch_output() {
        let output = r#"Created the following subagent:
{
  "conversationId":  "eb732883-43cb-4c36-84a6-dc79dcaba14f",
  "logAbsoluteUri":  "file:///tmp/transcript.jsonl"
}
The subagent will send you a message when it has completed its task."#;
        assert_eq!(
            spawned_subagent_id(output).as_deref(),
            Some("eb732883-43cb-4c36-84a6-dc79dcaba14f")
        );
        assert_eq!(spawned_subagent_id("Final answer from subagent"), None);
    }

    #[test]
    fn prompt_steering_requires_agy_1_5_or_newer() {
        assert!(steers_with_prompt(&serde_json::json!({ "agentInfo": { "version": "1.5.0" } })));
        assert!(steers_with_prompt(&serde_json::json!({ "agentInfo": { "version": "1.5.29" } })));
        assert!(!steers_with_prompt(&serde_json::json!({ "agentInfo": { "version": "1.4.9" } })));
        assert!(!steers_with_prompt(&serde_json::json!({})));
    }
}
